import {
  type BudgetConfig,
  DEFAULT_BUDGET_CONFIG,
  validateBudgetConfig,
} from "./budget.js";
import { deepClone } from "./clone.js";
import {
  type CompactionRecord,
  type Lesson,
  type LivingPlan,
  type MaskBatch,
  PIN_KINDS,
  PIN_PLACEMENTS,
  type Pin,
  type PinKind,
  type PinPlacement,
  type Proposal,
  type ProposalKind,
  type ProposalPayload,
  type RestoredSpan,
  type Task,
  type TaskCloseOutcome,
  type TaskStub,
} from "./entities.js";
import { TASK_CLOSE_OUTCOMES } from "./entry-validation.js";
import { EventSequenceError, InvariantViolationError } from "./errors.js";
import type {
  AppliedProposalArtifact,
  BaseCanonicalEvent,
  BudgetUpdatedEvent,
  CanonicalEvent,
  CompactionRecordedEvent,
  ConsolidationCommittedEvent,
  HandoffIngestedEvent,
  LessonAddedEvent,
  MaskBatchAppliedEvent,
  PinCreatedEvent,
  PinSupersededEvent,
  PinUnpinnedEvent,
  PlanUpdatedEvent,
  PolicyUpdatedEvent,
  ProposalCreatedEvent,
  ProposalResolvedEvent,
  RequestPreparedTelemetryEvent,
  SessionOpenedEvent,
  SpanRestoredEvent,
  TaskClosedEvent,
  TaskStartedEvent,
  TurnRecordedEvent,
  TurnsWithdrawnEvent,
} from "./events.js";
import type {
  EventId,
  LessonId,
  PinId,
  ProposalId,
  SessionId,
  StubId,
  TaskId,
  TurnId,
} from "./ids.js";
import {
  assertLessonCap,
  assertNonEmptyString,
  validateAtomicTurnGroup,
} from "./invariants.js";
import { CAIRN_TOOL_NAMES } from "./model-text.js";
import {
  APPROVAL_MODES,
  type ApprovalMode,
  type AtomicTurnGroup,
  CAIRN_SCHEMA_VERSION,
  COLD_CACHE_MODES,
  CONTROLLER_MODES,
  type ColdCacheMode,
  type ControllerMode,
  EPISTEMIC_AUTHORITIES,
  type EpistemicAuthority,
  isOneOf,
  type UsageTelemetry,
} from "./types.js";

export interface RecordedTurn {
  readonly taskId: TaskId;
  readonly seq: number;
  readonly turnGroup: AtomicTurnGroup;
  readonly usageTelemetry?: UsageTelemetry;
  /**
   * Set by `TurnsWithdrawn`: the turn left its task's `turnIds` and is no longer
   * compiled, masked, compacted, archived or restored. It stays here so its id is never
   * recorded again; `inspect().cumulativeUsage` still sums its usage.
   */
  readonly withdrawn?: true;
  /**
   * Set on a tool exchange recorded while Zone 4 entries made since the last prepared
   * request and the last recorded turn were waiting (`unsentZone4EntrySeq`): the entries
   * of the active task created at or after this seq, whose first later-recorded turn this
   * is, sort right after it (the round that was open when they were made; review
   * 2026-12-24 R3-01). Absent on every other turn, and on turns of an older snapshot.
   */
  readonly zone4AnchorFromSeq?: number;
}

export interface CanonicalSessionState {
  readonly opened: boolean;
  readonly sessionId: SessionId | null;
  readonly approvalMode: ApprovalMode;
  readonly coldCacheMode: ColdCacheMode;
  readonly controllerMode: ControllerMode;
  readonly budget: BudgetConfig;
  readonly lastSeq: number;
  readonly lastEventId: EventId | null;
  readonly activeTaskId: TaskId | null;
  readonly livingPlan: LivingPlan | null;
  readonly planHistory: readonly LivingPlan[];
  readonly tasks: ReadonlyMap<TaskId, Task>;
  readonly taskOrder: readonly TaskId[];
  readonly turns: ReadonlyMap<TurnId, RecordedTurn>;
  readonly pins: ReadonlyMap<PinId, Pin>;
  readonly lessons: ReadonlyMap<LessonId, Lesson>;
  readonly stubs: ReadonlyMap<StubId, TaskStub>;
  readonly proposals: ReadonlyMap<ProposalId, Proposal>;
  readonly maskBatches: readonly MaskBatch[];
  readonly compactions: readonly CompactionRecord[];
  readonly restoredSpans: readonly RestoredSpan[];
  readonly lastRequestAt: number | null;
  readonly lastPrefixFingerprint: string | null;
  readonly lastModelId: string | null;
  /**
   * Seq of the first Zone 4 entry (in-place pin, restored span or proposal) of the active
   * task made since the last `RequestPreparedTelemetry` and the last recorded turn, so no
   * request has carried it yet; `null` or absent when there is none. The next recorded
   * turn takes it as `zone4AnchorFromSeq` when it is a tool exchange; a prepared request,
   * a recorded turn, or a task boundary clears it (review 2026-12-24 R3-01).
   */
  readonly unsentZone4EntrySeq?: number | null;
}

export function createInitialState(): CanonicalSessionState {
  return {
    opened: false,
    sessionId: null,
    approvalMode: "strict",
    coldCacheMode: "advisory",
    controllerMode: "human",
    budget: { ...DEFAULT_BUDGET_CONFIG },
    lastSeq: 0,
    lastEventId: null,
    activeTaskId: null,
    livingPlan: null,
    planHistory: [],
    tasks: new Map(),
    taskOrder: [],
    turns: new Map(),
    pins: new Map(),
    lessons: new Map(),
    stubs: new Map(),
    proposals: new Map(),
    maskBatches: [],
    compactions: [],
    restoredSpans: [],
    lastRequestAt: null,
    lastPrefixFingerprint: null,
    lastModelId: null,
    unsentZone4EntrySeq: null,
  };
}

/**
 * How a fold step copies a collection before changing it. `fold` copies every time, so
 * each step returns new collections and leaves its input untouched. `foldAll` copies a
 * collection the first time it changes and then changes that working copy in place, so a
 * full replay costs O(events) instead of O(events²); the caller's state is never written.
 */
interface FoldWriter {
  /** A map the step may change: a copy of `source`, or `source` itself if it is a working copy. */
  map<K, V>(source: ReadonlyMap<K, V>): Map<K, V>;
  /** `source` with `items` appended: a new array, or `source` itself if it is a working copy. */
  append<T>(source: readonly T[], ...items: readonly T[]): readonly T[];
}

const COPYING_WRITER: FoldWriter = {
  map: (source) => new Map(source),
  append: (source, ...items) => [...source, ...items],
};

/** A writer whose copies belong to one `foldAll` call and are changed in place after that. */
function createWorkingCopyWriter(): FoldWriter {
  const workingCopies = new WeakSet<object>();
  return {
    map<K, V>(source: ReadonlyMap<K, V>): Map<K, V> {
      if (workingCopies.has(source)) {
        return source as Map<K, V>;
      }
      const copy = new Map(source);
      workingCopies.add(copy);
      return copy;
    },
    append<T>(source: readonly T[], ...items: readonly T[]): readonly T[] {
      if (workingCopies.has(source)) {
        (source as T[]).push(...items);
        return source;
      }
      const copy = [...source, ...items];
      workingCopies.add(copy);
      return copy;
    },
  };
}

// Replay mapping. The entry points reject these values, but a log written by an earlier
// version (or by a host that bypassed them) may hold one. Fold maps each to its default
// instead of throwing, so the log stays loadable and every folded state snapshots validly.

/** An unknown approval mode (opencode-cairn <= 0.8.1 stored some) folds as `"strict"`. */
function foldedApprovalMode(mode: unknown): ApprovalMode {
  return isOneOf(APPROVAL_MODES, mode) ? mode : "strict";
}

/** An unknown cold-cache mode folds as `"advisory"`. */
function foldedColdCacheMode(mode: unknown): ColdCacheMode {
  return isOneOf(COLD_CACHE_MODES, mode) ? mode : "advisory";
}

/** An unknown pin kind (pin, proposal payload or approval edit) folds as `"verbatim"`. */
function foldedPinKind(kind: unknown): PinKind {
  return isOneOf(PIN_KINDS, kind) ? kind : "verbatim";
}

/**
 * An unknown placement folds to the entry points' default: in-place when the pin belongs
 * to the active task, otherwise consolidated.
 */
function foldedPlacement(
  state: CanonicalSessionState,
  placement: unknown,
  createdTaskId: TaskId,
): PinPlacement {
  if (isOneOf(PIN_PLACEMENTS, placement)) {
    return placement;
  }
  return state.activeTaskId !== null && createdTaskId === state.activeTaskId
    ? "in-place"
    : "consolidated";
}

/** An unknown close outcome folds as `"completed"`. */
function foldedCloseOutcome(outcome: unknown): TaskCloseOutcome {
  return isOneOf(TASK_CLOSE_OUTCOMES, outcome) ? outcome : "completed";
}

/** A pin proposal payload with an unknown `pinKind` folds with `"verbatim"`. */
function foldedProposalPayload(payload: ProposalPayload): ProposalPayload {
  if (payload.kind !== "pin" || isOneOf(PIN_KINDS, payload.pinKind)) {
    return payload;
  }
  return { ...payload, pinKind: foldedPinKind(payload.pinKind) };
}

function validateProposalPayload(payload: ProposalPayload): void {
  if (payload.kind === "pin" || payload.kind === "lesson") {
    assertNonEmptyString(payload.content, `Proposal ${payload.kind} content`);
  } else {
    assertNonEmptyString(payload.content, "Proposal plan content");
    assertNonEmptyString(payload.reason, "Proposal plan reason");
  }
}

function assertValidInPlacePlacement(
  state: CanonicalSessionState,
  placement: Pin["placement"],
  createdTaskId: TaskId,
  context: string,
): void {
  if (
    placement === "in-place" &&
    (state.activeTaskId === null || createdTaskId !== state.activeTaskId)
  ) {
    throw new InvariantViolationError(
      `${context}: in-place pin must belong to the active task "${String(state.activeTaskId)}" (got "${createdTaskId}").`,
    );
  }
}

/**
 * The Living Plan revision that follows `previous` (revision 1 when `previous` is null),
 * stamped with the event's timestamp and seq. Callers validate content and reason first.
 */
function buildNextLivingPlan(
  previous: LivingPlan | null,
  spec: Pick<
    LivingPlan,
    "content" | "reason" | "sourceTaskId" | "sourceTurnId"
  >,
  at: Pick<BaseCanonicalEvent, "timestamp" | "seq">,
): LivingPlan {
  return {
    revision: (previous?.revision ?? 0) + 1,
    content: spec.content,
    reason: spec.reason,
    sourceTaskId: spec.sourceTaskId,
    ...(spec.sourceTurnId !== undefined
      ? { sourceTurnId: spec.sourceTurnId }
      : {}),
    epistemicStatus: "authoritative",
    updatedAt: at.timestamp,
    updatedSeq: at.seq,
  };
}

/**
 * A new active, authoritative Pin. `authority` is set only for a `model_autonomous` actor;
 * the caller supplies `provenance` already cloned and appends any lineage field
 * (`supersedes`, `mergedFrom`) after the returned keys.
 */
function newActivePin(
  spec: Pick<
    Pin,
    "pinId" | "kind" | "placement" | "content" | "provenance" | "createdTaskId"
  > & { readonly actor?: EpistemicAuthority },
  at: Pick<BaseCanonicalEvent, "timestamp" | "seq">,
): Pin {
  return {
    pinId: spec.pinId,
    kind: spec.kind,
    status: "active",
    placement: spec.placement,
    content: spec.content,
    epistemicStatus: "authoritative",
    ...(spec.actor === "model_autonomous"
      ? { authority: "model_autonomous" as const }
      : {}),
    provenance: spec.provenance,
    createdTaskId: spec.createdTaskId,
    createdAt: at.timestamp,
    createdSeq: at.seq,
  };
}

/** A new open (`"proposed"`, derived) Proposal; payload and provenance are deep-cloned. */
function newProposal(
  spec: Pick<
    Proposal,
    "proposalId" | "payload" | "provenance" | "createdTaskId"
  >,
  at: Pick<BaseCanonicalEvent, "timestamp" | "seq">,
): Proposal {
  return {
    proposalId: spec.proposalId,
    kind: spec.payload.kind,
    status: "proposed",
    epistemicStatus: "derived",
    payload: deepClone(spec.payload),
    provenance: deepClone(spec.provenance),
    createdTaskId: spec.createdTaskId,
    createdAt: at.timestamp,
    createdSeq: at.seq,
  };
}

function applyLessonAddition(
  state: CanonicalSessionState,
  w: FoldWriter,
  params: Pick<
    LessonAddedEvent,
    | "lessonId"
    | "content"
    | "tokenCount"
    | "sourceTaskId"
    | "provenance"
    | "replacesLessonIds"
    | "timestamp"
    | "seq"
  >,
): ReadonlyMap<LessonId, Lesson> {
  assertNonEmptyString(params.content, "Lesson content");
  if (state.lessons.has(params.lessonId)) {
    throw new InvariantViolationError(
      `Duplicate LessonId "${params.lessonId}".`,
    );
  }

  const activeLessons = [...state.lessons.values()].filter(
    (l) => l.status === "active",
  );
  assertLessonCap(
    activeLessons,
    params.tokenCount,
    state.budget.lessonsCap,
    params.replacesLessonIds,
  );

  const nextLessons = w.map(state.lessons);
  if (params.replacesLessonIds !== undefined) {
    for (const oldId of params.replacesLessonIds) {
      const existing = nextLessons.get(oldId);
      if (existing !== undefined) {
        nextLessons.set(oldId, {
          ...existing,
          status: "replaced",
          replacedBy: params.lessonId,
        });
      }
    }
  }

  const newLesson: Lesson = {
    lessonId: params.lessonId,
    content: params.content,
    tokenCount: params.tokenCount,
    status: "active",
    epistemicStatus: "authoritative",
    sourceTaskId: params.sourceTaskId,
    ...(params.provenance !== undefined
      ? { provenance: deepClone(params.provenance) }
      : {}),
    createdAt: params.timestamp,
    createdSeq: params.seq,
  };
  nextLessons.set(params.lessonId, newLesson);
  return nextLessons;
}

function parseControllerMode(mode: unknown): ControllerMode {
  if (isOneOf(CONTROLLER_MODES, mode)) {
    return mode;
  }
  throw new InvariantViolationError(
    `Invalid controllerMode "${String(mode)}" (expected "human", "reversible", or "autonomous").`,
  );
}

function resolveActor(actor: unknown): EpistemicAuthority {
  if (actor === undefined) return "human";
  if (isOneOf(EPISTEMIC_AUTHORITIES, actor)) {
    return actor;
  }
  throw new InvariantViolationError(
    `Invalid actor "${String(actor)}" (expected "human" or "model_autonomous").`,
  );
}

/** Rejects a `model_autonomous` actor unless `permitted`; human actors always pass. */
function assertActorPermitted(
  actor: EpistemicAuthority,
  permitted: boolean,
  message: string,
): void {
  if (actor === "model_autonomous" && !permitted) {
    throw new InvariantViolationError(message);
  }
}

/** Rejects a `model_autonomous` actor acting on a pin it did not author (omitted authority = human). */
function assertModelOwnsPin(
  actor: EpistemicAuthority,
  pin: Pin,
  message: string,
): void {
  if (
    actor === "model_autonomous" &&
    (pin.authority ?? "human") !== "model_autonomous"
  ) {
    throw new InvariantViolationError(message);
  }
}

function foldPinSuperseded(
  state: CanonicalSessionState,
  event: PinSupersededEvent,
  w: FoldWriter,
): CanonicalSessionState {
  const actor = resolveActor(event.actor);
  assertActorPermitted(
    actor,
    state.controllerMode === "autonomous",
    `Autonomous pin supersede is disabled in controllerMode "${state.controllerMode}" (requires "autonomous").`,
  );
  const oldPin = state.pins.get(event.oldPinId);
  if (oldPin === undefined) {
    throw new InvariantViolationError(
      `Cannot supersede unknown pin "${event.oldPinId}".`,
    );
  }
  if (oldPin.status !== "active") {
    throw new InvariantViolationError(
      `Cannot supersede pin "${event.oldPinId}" with status "${oldPin.status}".`,
    );
  }
  assertModelOwnsPin(
    actor,
    oldPin,
    `Autonomous actor cannot supersede human-authored pin "${event.oldPinId}". Use ${CAIRN_TOOL_NAMES.proposePin} to suggest an update.`,
  );
  if (state.pins.has(event.newPinId)) {
    throw new InvariantViolationError(`Duplicate PinId "${event.newPinId}".`);
  }
  assertNonEmptyString(event.newContent, "Superseded pin content");
  assertValidInPlacePlacement(
    state,
    oldPin.placement,
    event.createdTaskId,
    `PinSuperseded("${event.newPinId}")`,
  );

  const nextPins = w.map(state.pins);
  nextPins.set(event.oldPinId, {
    ...oldPin,
    status: "superseded",
    supersededBy: event.newPinId,
  });

  // Preserve placement: Zone 3 supersede updates Zone 3 immediately (zero contradiction);
  // in-place Zone 4 supersede stays in-place (zero Zone 3 cache miss).
  const newPin: Pin = {
    ...newActivePin(
      {
        pinId: event.newPinId,
        kind: foldedPinKind(event.newPinKind),
        placement: oldPin.placement,
        content: event.newContent,
        actor,
        provenance: deepClone(event.provenance),
        createdTaskId: event.createdTaskId,
      },
      event,
    ),
    supersedes: event.oldPinId,
  };
  nextPins.set(event.newPinId, newPin);

  return {
    ...state,
    pins: nextPins,
  };
}

/** An approved proposal with its payload and applied artifact narrowed to one kind. */
interface ApprovedProposal<TKind extends ProposalKind> {
  readonly event: ProposalResolvedEvent;
  readonly proposal: Proposal;
  readonly payload: Extract<ProposalPayload, { readonly kind: TKind }>;
  readonly artifact: Extract<AppliedProposalArtifact, { readonly kind: TKind }>;
  /** `state.proposals` with this proposal already marked resolved. */
  readonly nextProposals: ReadonlyMap<ProposalId, Proposal>;
}

function applyApprovedPin(
  state: CanonicalSessionState,
  w: FoldWriter,
  {
    event,
    proposal,
    payload,
    artifact,
    nextProposals,
  }: ApprovedProposal<"pin">,
): CanonicalSessionState {
  if (state.pins.has(artifact.pinId)) {
    throw new InvariantViolationError(`Duplicate PinId "${artifact.pinId}".`);
  }
  const content = artifact.editedContent ?? payload.content;
  assertNonEmptyString(content, "Approved pin content");
  const placement = foldedPlacement(
    state,
    artifact.placement,
    proposal.createdTaskId,
  );
  // An in-place pin belongs to the active task (so closing it promotes the pin), also
  // when it comes from an earlier task's proposal approved late. Earlier versions only
  // wrote in-place approvals whose proposal was the active task's, so replay is unchanged.
  const createdTaskId =
    placement === "in-place" && state.activeTaskId !== null
      ? state.activeTaskId
      : proposal.createdTaskId;
  assertValidInPlacePlacement(
    state,
    placement,
    createdTaskId,
    `ProposalResolved("${event.proposalId}")`,
  );
  const nextPins = w.map(state.pins);
  nextPins.set(
    artifact.pinId,
    newActivePin(
      {
        pinId: artifact.pinId,
        kind: foldedPinKind(artifact.editedPinKind ?? payload.pinKind),
        placement,
        content,
        provenance: {
          ...deepClone(proposal.provenance),
          proposalId: proposal.proposalId,
        },
        createdTaskId,
      },
      event,
    ),
  );
  return {
    ...state,
    proposals: nextProposals,
    pins: nextPins,
  };
}

function applyApprovedLesson(
  state: CanonicalSessionState,
  w: FoldWriter,
  {
    event,
    proposal,
    payload,
    artifact,
    nextProposals,
  }: ApprovedProposal<"lesson">,
): CanonicalSessionState {
  const content = artifact.editedContent ?? payload.content;
  const replacesLessonIds =
    artifact.replacesLessonIds ?? payload.replacesLessonIds;
  const nextLessons = applyLessonAddition(state, w, {
    lessonId: artifact.lessonId,
    content,
    tokenCount: artifact.tokenCount,
    sourceTaskId: proposal.provenance.sourceTaskId,
    provenance: {
      proposalId: proposal.proposalId,
      ...(proposal.provenance.sourceTurnId !== undefined
        ? { sourceTurnId: proposal.provenance.sourceTurnId }
        : {}),
    },
    ...(replacesLessonIds !== undefined ? { replacesLessonIds } : {}),
    timestamp: event.timestamp,
    seq: event.seq,
  });
  return {
    ...state,
    proposals: nextProposals,
    lessons: nextLessons,
  };
}

function applyApprovedPlan(
  state: CanonicalSessionState,
  w: FoldWriter,
  {
    event,
    proposal,
    payload,
    artifact,
    nextProposals,
  }: ApprovedProposal<"plan">,
): CanonicalSessionState {
  const content = artifact.editedContent ?? payload.content;
  const reason = artifact.editedReason ?? payload.reason;
  assertNonEmptyString(content, "Approved Living Plan content");
  assertNonEmptyString(reason, "Approved Living Plan reason");
  const nextPlan = buildNextLivingPlan(
    state.livingPlan,
    {
      content,
      reason,
      sourceTaskId: proposal.provenance.sourceTaskId,
      ...(proposal.provenance.sourceTurnId !== undefined
        ? { sourceTurnId: proposal.provenance.sourceTurnId }
        : {}),
    },
    event,
  );
  return {
    ...state,
    proposals: nextProposals,
    livingPlan: nextPlan,
    planHistory: w.append(state.planHistory, nextPlan),
  };
}

function foldProposalResolved(
  state: CanonicalSessionState,
  event: ProposalResolvedEvent,
  w: FoldWriter,
): CanonicalSessionState {
  const proposal = state.proposals.get(event.proposalId);
  if (proposal === undefined) {
    throw new InvariantViolationError(
      `Cannot resolve unknown proposal "${event.proposalId}".`,
    );
  }
  if (proposal.status !== "proposed") {
    throw new InvariantViolationError(
      `Proposal "${event.proposalId}" is already resolved (${proposal.status}).`,
    );
  }

  const nextProposals = w.map(state.proposals);
  nextProposals.set(event.proposalId, {
    ...proposal,
    status: event.decision,
    resolvedAt: event.timestamp,
    resolvedSeq: event.seq,
  });

  if (event.decision === "rejected") {
    return {
      ...state,
      proposals: nextProposals,
    };
  }

  const artifact = event.appliedArtifact;
  if (artifact === undefined) {
    throw new InvariantViolationError(
      `Approved ProposalResolved for "${event.proposalId}" must include appliedArtifact.`,
    );
  }
  if (artifact.kind !== proposal.kind) {
    throw new InvariantViolationError(
      `ProposalResolved artifact kind "${artifact.kind}" does not match proposal kind "${proposal.kind}".`,
    );
  }

  if (artifact.kind === "pin" && proposal.payload.kind === "pin") {
    return applyApprovedPin(state, w, {
      event,
      proposal,
      payload: proposal.payload,
      artifact,
      nextProposals,
    });
  }
  if (artifact.kind === "lesson" && proposal.payload.kind === "lesson") {
    return applyApprovedLesson(state, w, {
      event,
      proposal,
      payload: proposal.payload,
      artifact,
      nextProposals,
    });
  }
  if (artifact.kind === "plan" && proposal.payload.kind === "plan") {
    return applyApprovedPlan(state, w, {
      event,
      proposal,
      payload: proposal.payload,
      artifact,
      nextProposals,
    });
  }

  throw new InvariantViolationError(
    `Mismatched proposal payload and artifact for "${event.proposalId}".`,
  );
}

function foldTaskClosed(
  state: CanonicalSessionState,
  event: TaskClosedEvent,
  w: FoldWriter,
): CanonicalSessionState {
  const actor = resolveActor(event.actor);
  assertActorPermitted(
    actor,
    state.controllerMode !== "human",
    'Autonomous task closing is disabled in controllerMode "human" (requires "reversible" or "autonomous").',
  );
  if (state.activeTaskId !== event.taskId) {
    throw new InvariantViolationError(
      `Cannot close task "${event.taskId}": active task is "${String(state.activeTaskId)}".`,
    );
  }
  const activeTask = state.tasks.get(event.taskId);
  if (activeTask === undefined) {
    throw new InvariantViolationError(`Unknown task "${event.taskId}".`);
  }
  if (state.stubs.has(event.stubId)) {
    throw new InvariantViolationError(`Duplicate StubId "${event.stubId}".`);
  }
  assertNonEmptyString(event.stubLine, "Task stubLine");
  const outcome = foldedCloseOutcome(event.outcome);

  const nextTasks = w.map(state.tasks);
  nextTasks.set(event.taskId, {
    ...activeTask,
    status: outcome,
    closedAt: event.timestamp,
    closedSeq: event.seq,
    stubId: event.stubId,
  });

  // Promote active in-place pins created during the closing task into Zone 3 (consolidated)
  const nextPins = w.map(state.pins);
  for (const [pinId, pin] of nextPins) {
    if (
      pin.status === "active" &&
      pin.placement === "in-place" &&
      pin.createdTaskId === event.taskId
    ) {
      nextPins.set(pinId, {
        ...pin,
        placement: "consolidated",
      });
    }
  }

  const nextStubs = w.map(state.stubs);
  nextStubs.set(event.stubId, {
    stubId: event.stubId,
    taskId: event.taskId,
    outcome,
    summaryLine: event.stubLine,
    archiveRefs: [event.archiveRef],
    status: "active",
    ...(actor === "model_autonomous"
      ? { authority: "model_autonomous" as const }
      : {}),
    createdAt: event.timestamp,
    createdSeq: event.seq,
  });

  return {
    ...state,
    activeTaskId: null,
    tasks: nextTasks,
    pins: nextPins,
    stubs: nextStubs,
  };
}

/** Validates the source pin list and returns it as a set (every source active and consolidated). */
function assertConsolidationSources(
  state: CanonicalSessionState,
  event: ConsolidationCommittedEvent,
): ReadonlySet<PinId> {
  if (event.sourcePinIds.length === 0) {
    throw new InvariantViolationError(
      "ConsolidationCommitted requires at least one sourcePinId.",
    );
  }
  if (event.mergedPins.length === 0) {
    throw new InvariantViolationError(
      "ConsolidationCommitted requires at least one mergedPin.",
    );
  }

  const sourceSet = new Set(event.sourcePinIds);
  for (const sourceId of sourceSet) {
    const pin = state.pins.get(sourceId);
    if (pin === undefined) {
      throw new InvariantViolationError(
        `Cannot consolidate unknown pin "${sourceId}".`,
      );
    }
    if (pin.status !== "active" || pin.placement !== "consolidated") {
      throw new InvariantViolationError(
        `Cannot consolidate pin "${sourceId}" (status=${pin.status}, placement=${pin.placement}).`,
      );
    }
  }
  return sourceSet;
}

/**
 * Adds the merged pins and marks each source pin consolidated into the first merged pin
 * that lists it (or the first merged pin when none does).
 */
function mergeConsolidatedPins(
  state: CanonicalSessionState,
  event: ConsolidationCommittedEvent,
  sourceSet: ReadonlySet<PinId>,
  w: FoldWriter,
): ReadonlyMap<PinId, Pin> {
  const mergedTargetForSource = new Map<PinId, PinId>();
  const nextPins = w.map(state.pins);

  for (const spec of event.mergedPins) {
    if (nextPins.has(spec.pinId)) {
      throw new InvariantViolationError(`Duplicate PinId "${spec.pinId}".`);
    }
    assertNonEmptyString(spec.content, "Consolidated pin content");
    if (spec.mergedFrom.length === 0) {
      throw new InvariantViolationError(
        `Consolidated pin "${spec.pinId}" must reference at least one source pin in mergedFrom.`,
      );
    }
    for (const fromId of spec.mergedFrom) {
      if (!sourceSet.has(fromId)) {
        throw new InvariantViolationError(
          `Merged pin "${spec.pinId}" references non-source pin "${fromId}".`,
        );
      }
      if (!mergedTargetForSource.has(fromId)) {
        mergedTargetForSource.set(fromId, spec.pinId);
      }
    }
    nextPins.set(spec.pinId, {
      ...newActivePin(
        {
          pinId: spec.pinId,
          kind: foldedPinKind(spec.kind),
          placement: "consolidated",
          content: spec.content,
          provenance: deepClone(spec.provenance),
          createdTaskId: spec.createdTaskId,
        },
        event,
      ),
      mergedFrom: [...spec.mergedFrom],
    });
  }

  const fallbackMergedId = event.mergedPins[0]?.pinId;
  for (const sourceId of sourceSet) {
    const oldPin = state.pins.get(sourceId);
    const mergedInto = mergedTargetForSource.get(sourceId) ?? fallbackMergedId;
    if (oldPin !== undefined && mergedInto !== undefined) {
      nextPins.set(sourceId, {
        ...oldPin,
        status: "consolidated",
        mergedInto,
      });
    }
  }
  return nextPins;
}

/** Rolls `rolledUpStubIds` into the event's range stub; a copy of `stubs` when there is none. */
function rollUpStubs(
  stubs: ReadonlyMap<StubId, TaskStub>,
  event: ConsolidationCommittedEvent,
  w: FoldWriter,
): ReadonlyMap<StubId, TaskStub> {
  if (
    event.rolledUpStubIds === undefined ||
    event.rolledUpStubIds.length === 0
  ) {
    return stubs;
  }
  const nextStubs = w.map(stubs);
  if (event.rolledUpStubIds !== undefined && event.rolledUpStubIds.length > 0) {
    if (event.rangeStub === undefined) {
      throw new InvariantViolationError(
        "ConsolidationCommitted with rolledUpStubIds must provide a rangeStub.",
      );
    }
    if (nextStubs.has(event.rangeStub.stubId)) {
      throw new InvariantViolationError(
        `Duplicate StubId "${event.rangeStub.stubId}".`,
      );
    }
    assertNonEmptyString(event.rangeStub.summaryLine, "Range stub summaryLine");
    const requiredArchiveRefs = new Set<string>();
    for (const stubId of event.rolledUpStubIds) {
      const stub = nextStubs.get(stubId);
      if (stub === undefined || stub.status !== "active") {
        throw new InvariantViolationError(
          `Cannot roll up stub "${stubId}": missing or already rolled up.`,
        );
      }
      for (const ref of stub.archiveRefs) {
        requiredArchiveRefs.add(ref);
      }
      nextStubs.set(stubId, {
        ...stub,
        status: "rolled_up",
        rolledUpInto: event.rangeStub.stubId,
      });
    }
    const providedArchiveRefs = new Set<string>(event.rangeStub.archiveRefs);
    for (const ref of requiredArchiveRefs) {
      if (!providedArchiveRefs.has(ref)) {
        throw new InvariantViolationError(
          `Range stub "${event.rangeStub.stubId}" is missing required ArchiveRef "${ref}" from rolled-up stubs.`,
        );
      }
    }
    nextStubs.set(event.rangeStub.stubId, {
      stubId: event.rangeStub.stubId,
      outcome: "rollup",
      summaryLine: event.rangeStub.summaryLine,
      archiveRefs: [...event.rangeStub.archiveRefs],
      status: "active",
      createdAt: event.timestamp,
      createdSeq: event.seq,
    });
  }
  return nextStubs;
}

function foldConsolidationCommitted(
  state: CanonicalSessionState,
  event: ConsolidationCommittedEvent,
  w: FoldWriter,
): CanonicalSessionState {
  const sourceSet = assertConsolidationSources(state, event);
  const nextPins = mergeConsolidatedPins(state, event, sourceSet, w);
  const nextStubs = rollUpStubs(state.stubs, event, w);
  return {
    ...state,
    pins: nextPins,
    stubs: nextStubs,
  };
}

function foldHandoffIngested(
  state: CanonicalSessionState,
  event: HandoffIngestedEvent,
  w: FoldWriter,
): CanonicalSessionState {
  if (state.stubs.has(event.stub.stubId)) {
    throw new InvariantViolationError(
      `Duplicate StubId "${event.stub.stubId}".`,
    );
  }
  assertNonEmptyString(event.stub.summaryLine, "Handoff stub summaryLine");

  const nextStubs = w.map(state.stubs);
  nextStubs.set(event.stub.stubId, {
    stubId: event.stub.stubId,
    outcome: "handoff",
    summaryLine: event.stub.summaryLine,
    archiveRefs: [...event.stub.archiveRefs],
    status: "active",
    createdAt: event.timestamp,
    createdSeq: event.seq,
  });

  const nextProposals = w.map(state.proposals);
  for (const prop of event.proposals) {
    if (nextProposals.has(prop.proposalId)) {
      throw new InvariantViolationError(
        `Duplicate ProposalId "${prop.proposalId}".`,
      );
    }
    validateProposalPayload(prop.payload);
    nextProposals.set(
      prop.proposalId,
      newProposal(
        {
          proposalId: prop.proposalId,
          payload: foldedProposalPayload(prop.payload),
          provenance: prop.provenance,
          createdTaskId: state.activeTaskId ?? prop.provenance.sourceTaskId,
        },
        event,
      ),
    );
  }

  return {
    ...state,
    stubs: nextStubs,
    proposals: nextProposals,
  };
}

function foldSessionOpened(
  state: CanonicalSessionState,
  event: SessionOpenedEvent,
): CanonicalSessionState {
  validateBudgetConfig(event.budget);

  let livingPlan: LivingPlan | null = null;
  const planHistory: LivingPlan[] = [];
  if (event.initialPlan !== undefined) {
    assertNonEmptyString(event.initialPlan.content, "Initial plan content");
    assertNonEmptyString(event.initialPlan.reason, "Initial plan reason");
    // Fields copied one by one: a stray sourceTurnId on a stored initialPlan is dropped.
    livingPlan = buildNextLivingPlan(
      null,
      {
        content: event.initialPlan.content,
        reason: event.initialPlan.reason,
        sourceTaskId: event.initialPlan.sourceTaskId,
      },
      event,
    );
    planHistory.push(livingPlan);
  }

  const controllerMode =
    event.controllerMode !== undefined
      ? parseControllerMode(event.controllerMode)
      : "human";

  return {
    ...state,
    opened: true,
    sessionId: event.sessionId,
    approvalMode: foldedApprovalMode(event.approvalMode),
    coldCacheMode: foldedColdCacheMode(event.coldCacheMode),
    controllerMode,
    budget: { ...event.budget },
    livingPlan,
    planHistory,
  };
}

function foldTaskStarted(
  state: CanonicalSessionState,
  event: TaskStartedEvent,
  w: FoldWriter,
): CanonicalSessionState {
  if (state.activeTaskId !== null) {
    throw new InvariantViolationError(
      `Cannot start task "${event.taskId}" while task "${state.activeTaskId}" is still active.`,
    );
  }
  if (state.tasks.has(event.taskId)) {
    throw new InvariantViolationError(`Duplicate TaskId "${event.taskId}".`);
  }
  const nextTasks = w.map(state.tasks);
  nextTasks.set(event.taskId, {
    taskId: event.taskId,
    // Review 2026-12-24 R1-01: cairn <=0.12.0 stored any title a JS host passed; a
    // non-string one maps to none (entry points now reject it).
    ...(typeof event.title === "string" ? { title: event.title } : {}),
    status: "active",
    startedAt: event.timestamp,
    startedSeq: event.seq,
    turnIds: [],
  });
  return {
    ...state,
    activeTaskId: event.taskId,
    tasks: nextTasks,
    taskOrder: w.append(state.taskOrder, event.taskId),
  };
}

function foldTurnRecorded(
  state: CanonicalSessionState,
  event: TurnRecordedEvent,
  w: FoldWriter,
): CanonicalSessionState {
  if (state.activeTaskId !== event.taskId) {
    throw new InvariantViolationError(
      `Cannot record turn for task "${event.taskId}": active task is "${String(state.activeTaskId)}".`,
    );
  }
  const activeTask = state.tasks.get(event.taskId);
  if (activeTask === undefined) {
    throw new InvariantViolationError(`Unknown task "${event.taskId}".`);
  }
  validateAtomicTurnGroup(event.turnGroup);
  if (state.turns.has(event.turnGroup.turnId)) {
    throw new InvariantViolationError(
      `Duplicate TurnId "${event.turnGroup.turnId}".`,
    );
  }

  const turnGroup = deepClone(event.turnGroup);
  const nextTurns = w.map(state.turns);
  const anchorFromSeq = state.unsentZone4EntrySeq ?? null;
  nextTurns.set(event.turnGroup.turnId, {
    taskId: event.taskId,
    seq: event.seq,
    // A non-finite turn timestamp (never accepted by recordTurn) folds as the event's.
    turnGroup: Number.isFinite(turnGroup.timestamp)
      ? turnGroup
      : { ...turnGroup, timestamp: event.timestamp },
    ...(event.usageTelemetry !== undefined
      ? { usageTelemetry: { ...event.usageTelemetry } }
      : {}),
    ...(anchorFromSeq !== null && turnGroup.kind === "tool_exchange"
      ? { zone4AnchorFromSeq: anchorFromSeq }
      : {}),
  });

  const nextTasks = w.map(state.tasks);
  nextTasks.set(event.taskId, {
    ...activeTask,
    turnIds: w.append(activeTask.turnIds, event.turnGroup.turnId),
  });

  return {
    ...state,
    tasks: nextTasks,
    turns: nextTurns,
  };
}

/**
 * Withdrawn turns stay in `turns` (marked `withdrawn: true`) so their ids are never
 * recorded again, and leave the task's `turnIds`. All refusals are checked before
 * anything changes.
 */
function foldTurnsWithdrawn(
  state: CanonicalSessionState,
  event: TurnsWithdrawnEvent,
  w: FoldWriter,
): CanonicalSessionState {
  if (state.activeTaskId !== event.taskId) {
    throw new InvariantViolationError(
      `TurnsWithdrawn task "${event.taskId}" does not match active task "${String(state.activeTaskId)}".`,
    );
  }
  const activeTask = state.tasks.get(event.taskId);
  if (activeTask === undefined) {
    throw new InvariantViolationError(`Unknown task "${event.taskId}".`);
  }
  if (event.turnIds.length === 0) {
    throw new InvariantViolationError(
      "TurnsWithdrawn must list at least one turnId.",
    );
  }
  const compacted = new Set<TurnId>();
  for (const compaction of state.compactions) {
    for (const turnId of compaction.replacedTurnIds) {
      compacted.add(turnId);
    }
  }
  const withdrawing = new Set<TurnId>();
  for (const turnId of event.turnIds) {
    if (withdrawing.has(turnId)) {
      throw new InvariantViolationError(
        `TurnsWithdrawn lists turn "${turnId}" more than once.`,
      );
    }
    withdrawing.add(turnId);
    const recorded = state.turns.get(turnId);
    if (recorded === undefined || recorded.taskId !== event.taskId) {
      throw new InvariantViolationError(
        `TurnsWithdrawn turn "${turnId}" does not belong to active task "${event.taskId}".`,
      );
    }
    if (recorded.withdrawn === true) {
      throw new InvariantViolationError(
        `TurnsWithdrawn turn "${turnId}" has already been withdrawn.`,
      );
    }
    if (compacted.has(turnId)) {
      throw new InvariantViolationError(
        `TurnsWithdrawn turn "${turnId}" was replaced by a compaction summary.`,
      );
    }
  }

  const nextTurns = w.map(state.turns);
  for (const turnId of withdrawing) {
    const recorded = state.turns.get(turnId) as RecordedTurn;
    nextTurns.set(turnId, { ...recorded, withdrawn: true });
  }
  const nextTasks = w.map(state.tasks);
  nextTasks.set(event.taskId, {
    ...activeTask,
    turnIds: activeTask.turnIds.filter((turnId) => !withdrawing.has(turnId)),
  });
  return {
    ...state,
    tasks: nextTasks,
    turns: nextTurns,
  };
}

function foldPlanUpdated(
  state: CanonicalSessionState,
  event: PlanUpdatedEvent,
  w: FoldWriter,
): CanonicalSessionState {
  assertNonEmptyString(event.content, "Living Plan content");
  assertNonEmptyString(event.reason, "Living Plan reason");
  const nextPlan = buildNextLivingPlan(state.livingPlan, event, event);
  return {
    ...state,
    livingPlan: nextPlan,
    planHistory: w.append(state.planHistory, nextPlan),
  };
}

function foldPinCreated(
  state: CanonicalSessionState,
  event: PinCreatedEvent,
  w: FoldWriter,
): CanonicalSessionState {
  const actor = resolveActor(event.actor);
  assertActorPermitted(
    actor,
    state.controllerMode === "autonomous",
    `Autonomous pin creation is disabled in controllerMode "${state.controllerMode}" (requires "autonomous").`,
  );
  if (state.pins.has(event.pinId)) {
    throw new InvariantViolationError(`Duplicate PinId "${event.pinId}".`);
  }
  assertNonEmptyString(event.content, "Pin content");
  const placement = foldedPlacement(
    state,
    event.placement,
    event.createdTaskId,
  );
  assertValidInPlacePlacement(
    state,
    placement,
    event.createdTaskId,
    `PinCreated("${event.pinId}")`,
  );
  const nextPins = w.map(state.pins);
  nextPins.set(
    event.pinId,
    newActivePin(
      {
        pinId: event.pinId,
        kind: foldedPinKind(event.kind),
        placement,
        content: event.content,
        actor,
        provenance: deepClone(event.provenance),
        createdTaskId: event.createdTaskId,
      },
      event,
    ),
  );
  return {
    ...state,
    pins: nextPins,
  };
}

function foldPinUnpinned(
  state: CanonicalSessionState,
  event: PinUnpinnedEvent,
  w: FoldWriter,
): CanonicalSessionState {
  const actor = resolveActor(event.actor);
  assertActorPermitted(
    actor,
    state.controllerMode === "autonomous",
    `Autonomous unpinning is disabled in controllerMode "${state.controllerMode}" (requires "autonomous").`,
  );
  const existing = state.pins.get(event.pinId);
  if (existing === undefined) {
    throw new InvariantViolationError(
      `Cannot unpin unknown pin "${event.pinId}".`,
    );
  }
  if (existing.status !== "active") {
    throw new InvariantViolationError(
      `Cannot unpin pin "${event.pinId}" with status "${existing.status}".`,
    );
  }
  assertModelOwnsPin(
    actor,
    existing,
    `Autonomous actor cannot unpin human-authored pin "${event.pinId}". Human action is required.`,
  );
  const nextPins = w.map(state.pins);
  nextPins.set(event.pinId, {
    ...existing,
    status: "unpinned",
  });
  return {
    ...state,
    pins: nextPins,
  };
}

function foldLessonAdded(
  state: CanonicalSessionState,
  event: LessonAddedEvent,
  w: FoldWriter,
): CanonicalSessionState {
  const nextLessons = applyLessonAddition(state, w, event);
  return {
    ...state,
    lessons: nextLessons,
  };
}

function foldProposalCreated(
  state: CanonicalSessionState,
  event: ProposalCreatedEvent,
  w: FoldWriter,
): CanonicalSessionState {
  if (state.proposals.has(event.proposalId)) {
    throw new InvariantViolationError(
      `Duplicate ProposalId "${event.proposalId}".`,
    );
  }
  validateProposalPayload(event.payload);
  const nextProposals = w.map(state.proposals);
  nextProposals.set(
    event.proposalId,
    newProposal(
      { ...event, payload: foldedProposalPayload(event.payload) },
      event,
    ),
  );
  return {
    ...state,
    proposals: nextProposals,
  };
}

function foldMaskBatchApplied(
  state: CanonicalSessionState,
  event: MaskBatchAppliedEvent,
  w: FoldWriter,
): CanonicalSessionState {
  if (state.activeTaskId !== event.taskId) {
    throw new InvariantViolationError(
      `MaskBatchApplied task "${event.taskId}" does not match active task "${String(state.activeTaskId)}".`,
    );
  }
  if (state.maskBatches.some((b) => b.batchId === event.batchId)) {
    throw new InvariantViolationError(`Duplicate BatchId "${event.batchId}".`);
  }
  if (event.targets.length === 0) {
    throw new InvariantViolationError(
      "MaskBatchApplied must contain at least one target.",
    );
  }
  for (const target of event.targets) {
    const recorded = state.turns.get(target.turnId);
    if (recorded === undefined || recorded.taskId !== event.taskId) {
      throw new InvariantViolationError(
        `MaskBatchApplied target turn "${target.turnId}" does not belong to active task "${event.taskId}".`,
      );
    }
    if (recorded.withdrawn === true) {
      throw new InvariantViolationError(
        `MaskBatchApplied target turn "${target.turnId}" has been withdrawn.`,
      );
    }
    const targetKind =
      target.targetKind === undefined ? "tool_result" : target.targetKind;
    if (targetKind === "user_turn") {
      if (recorded.turnGroup.kind !== "user_turn") {
        throw new InvariantViolationError(
          `MaskBatchApplied user_turn target "${target.turnId}" is not a user_turn (found "${recorded.turnGroup.kind}").`,
        );
      }
      if (target.toolCallId !== undefined) {
        throw new InvariantViolationError(
          `MaskBatchApplied user_turn target "${target.turnId}" must not specify toolCallId.`,
        );
      }
      assertNonEmptyString(
        target.placeholder,
        `MaskBatchApplied user_turn target "${target.turnId}" placeholder`,
      );
    } else if (targetKind === "tool_result") {
      if (
        typeof target.toolCallId !== "string" ||
        target.toolCallId.trim().length === 0 ||
        recorded.turnGroup.kind !== "tool_exchange" ||
        !recorded.turnGroup.toolResults.some(
          (r) => r.toolCallId === target.toolCallId,
        )
      ) {
        throw new InvariantViolationError(
          `MaskBatchApplied target toolCall "${String(target.toolCallId)}" not found in turn "${target.turnId}".`,
        );
      }
    } else {
      throw new InvariantViolationError(
        `MaskBatchApplied target "${target.turnId}" has invalid targetKind "${String(targetKind)}".`,
      );
    }
  }
  return {
    ...state,
    maskBatches: w.append(state.maskBatches, {
      batchId: event.batchId,
      taskId: event.taskId,
      targets: deepClone(event.targets),
      createdAt: event.timestamp,
      createdSeq: event.seq,
    }),
  };
}

function foldCompactionRecorded(
  state: CanonicalSessionState,
  event: CompactionRecordedEvent,
  w: FoldWriter,
): CanonicalSessionState {
  if (state.activeTaskId !== event.taskId) {
    throw new InvariantViolationError(
      `CompactionRecorded task "${event.taskId}" does not match active task "${String(state.activeTaskId)}".`,
    );
  }
  if (state.compactions.some((c) => c.compactionId === event.compactionId)) {
    throw new InvariantViolationError(
      `Duplicate CompactionId "${event.compactionId}".`,
    );
  }
  assertNonEmptyString(event.summaryText, "Compaction summaryText");
  if (event.replacedTurnIds.length === 0) {
    throw new InvariantViolationError(
      "CompactionRecorded must replace at least one turnId.",
    );
  }
  const alreadyCompacted = new Set<TurnId>();
  for (const comp of state.compactions) {
    if (comp.taskId === event.taskId) {
      for (const tid of comp.replacedTurnIds) {
        alreadyCompacted.add(tid);
      }
    }
  }
  for (const tid of event.replacedTurnIds) {
    const recorded = state.turns.get(tid);
    if (recorded === undefined || recorded.taskId !== event.taskId) {
      throw new InvariantViolationError(
        `CompactionRecorded turn "${tid}" does not belong to active task "${event.taskId}".`,
      );
    }
    if (recorded.withdrawn === true) {
      throw new InvariantViolationError(
        `CompactionRecorded turn "${tid}" has been withdrawn.`,
      );
    }
    if (alreadyCompacted.has(tid)) {
      throw new InvariantViolationError(
        `CompactionRecorded turn "${tid}" has already been compacted.`,
      );
    }
    alreadyCompacted.add(tid);
  }
  return {
    ...state,
    compactions: w.append(state.compactions, {
      compactionId: event.compactionId,
      taskId: event.taskId,
      replacedTurnIds: [...event.replacedTurnIds],
      summaryText: event.summaryText,
      epistemicStatus: "derived",
      provenanceTurnIds: [...event.provenanceTurnIds],
      createdAt: event.timestamp,
      createdSeq: event.seq,
    }),
  };
}

function foldSpanRestored(
  state: CanonicalSessionState,
  event: SpanRestoredEvent,
  w: FoldWriter,
): CanonicalSessionState {
  if (state.activeTaskId !== event.taskId) {
    throw new InvariantViolationError(
      `SpanRestored task "${event.taskId}" does not match active task "${String(state.activeTaskId)}".`,
    );
  }
  if (state.restoredSpans.some((r) => r.restoreId === event.restoreId)) {
    throw new InvariantViolationError(
      `Duplicate RestoreId "${event.restoreId}".`,
    );
  }
  assertNonEmptyString(event.content, "Restored span content");
  return {
    ...state,
    restoredSpans: w.append(state.restoredSpans, {
      restoreId: event.restoreId,
      taskId: event.taskId,
      archiveRef: event.archiveRef,
      sourceTaskId: event.sourceTaskId,
      turnIds: [...event.turnIds],
      content: event.content,
      createdAt: event.timestamp,
      createdSeq: event.seq,
    }),
  };
}

function foldRequestPreparedTelemetry(
  state: CanonicalSessionState,
  event: RequestPreparedTelemetryEvent,
): CanonicalSessionState {
  return {
    ...state,
    lastRequestAt: event.timestamp,
    lastPrefixFingerprint: event.prefixFingerprint,
    lastModelId: event.modelId,
  };
}

function foldBudgetUpdated(
  state: CanonicalSessionState,
  event: BudgetUpdatedEvent,
): CanonicalSessionState {
  validateBudgetConfig(event.budget);
  return {
    ...state,
    budget: { ...event.budget },
  };
}

function foldPolicyUpdated(
  state: CanonicalSessionState,
  event: PolicyUpdatedEvent,
): CanonicalSessionState {
  if (
    event.approvalMode === undefined &&
    event.coldCacheMode === undefined &&
    event.controllerMode === undefined
  ) {
    throw new InvariantViolationError(
      "PolicyUpdated must specify approvalMode, coldCacheMode, controllerMode, or a combination.",
    );
  }
  const nextControllerMode =
    event.controllerMode !== undefined
      ? parseControllerMode(event.controllerMode)
      : state.controllerMode;
  return {
    ...state,
    approvalMode:
      event.approvalMode !== undefined
        ? foldedApprovalMode(event.approvalMode)
        : state.approvalMode,
    coldCacheMode:
      event.coldCacheMode !== undefined
        ? foldedColdCacheMode(event.coldCacheMode)
        : state.coldCacheMode,
    controllerMode: nextControllerMode,
  };
}

/**
 * Applies one event to `state` and returns the next state (`state` is never changed).
 *
 * Replay never rejects a value an earlier version could have written: an unknown
 * `approvalMode` / `coldCacheMode` folds as its default (`"strict"` / `"advisory"`), an
 * unknown pin kind (pin, proposal `pinKind` or approval `editedPinKind`) as
 * `"verbatim"`, an unknown pin placement as the entry points' default (in-place when the
 * pin belongs to the active task, else consolidated), an unknown close outcome as
 * `"completed"`, and a non-finite turn timestamp as the event's timestamp. The
 * `ContextSession` entry points reject all of these, so new logs never hold them.
 *
 * Not mapped (the entry points reject them now; a log that already holds one still folds,
 * but its snapshots stay invalid and it resumes by full replay): a whitespace-only turn
 * or tool-call id (it can't be rewritten without changing ArchiveRefs), a blank
 * session id, provenance `sourceTaskId`, handoff stub ArchiveRef or lesson-proposal
 * `replacesLessonIds` entry.
 */
export function fold(
  state: CanonicalSessionState,
  event: CanonicalEvent,
): CanonicalSessionState {
  return foldWith(state, event, COPYING_WRITER);
}

function foldWith(
  state: CanonicalSessionState,
  event: CanonicalEvent,
  w: FoldWriter,
): CanonicalSessionState {
  if (event.schemaVersion !== CAIRN_SCHEMA_VERSION) {
    throw new InvariantViolationError(
      `Unsupported event schemaVersion ${String(event.schemaVersion)} (expected ${CAIRN_SCHEMA_VERSION}).`,
    );
  }
  if (!Number.isFinite(event.timestamp)) {
    throw new InvariantViolationError(
      `Event "${event.eventId}" timestamp must be finite (got ${String(event.timestamp)}).`,
    );
  }
  const expectedSeq = state.lastSeq + 1;
  if (event.seq !== expectedSeq) {
    throw new EventSequenceError(expectedSeq, event.seq);
  }

  // Handlers never touch the sequence cursor; every accepted event advances it here, once.
  const nextState = trackUnsentZone4Entry(applyEvent(state, event, w), event);
  return { ...nextState, lastSeq: event.seq, lastEventId: event.eventId };
}

/** Events after which no Zone 4 entry is waiting for its round any more. */
const CLEARS_UNSENT_ZONE4_ENTRY: ReadonlySet<CanonicalEvent["type"]> = new Set([
  "RequestPreparedTelemetry",
  "TurnRecorded",
  "TaskStarted",
  "TaskClosed",
]);

/** Events that can create a Zone 4 entry of the active task. */
const CREATES_ZONE4_ENTRY: ReadonlySet<CanonicalEvent["type"]> = new Set([
  "PinCreated",
  "PinSuperseded",
  "ProposalCreated",
  "ProposalResolved",
  "SpanRestored",
  "HandoffIngested",
]);

/** Maintains `unsentZone4EntrySeq` (review 2026-12-24 R3-01) after `event` folded. */
function trackUnsentZone4Entry(
  state: CanonicalSessionState,
  event: CanonicalEvent,
): CanonicalSessionState {
  if (CLEARS_UNSENT_ZONE4_ENTRY.has(event.type)) {
    return (state.unsentZone4EntrySeq ?? null) === null
      ? state
      : { ...state, unsentZone4EntrySeq: null };
  }
  if (
    (state.unsentZone4EntrySeq ?? null) === null &&
    CREATES_ZONE4_ENTRY.has(event.type) &&
    hasZone4EntryCreatedAt(state, event.seq)
  ) {
    return { ...state, unsentZone4EntrySeq: event.seq };
  }
  return state;
}

/** True when the active task has a Zone 4 entry (in-place pin, restored span, proposal) made at `seq`. */
function hasZone4EntryCreatedAt(
  state: CanonicalSessionState,
  seq: number,
): boolean {
  const taskId = state.activeTaskId;
  if (taskId === null) return false;
  for (const pin of state.pins.values()) {
    if (
      pin.createdSeq === seq &&
      pin.status === "active" &&
      pin.placement === "in-place" &&
      pin.createdTaskId === taskId
    ) {
      return true;
    }
  }
  for (let i = state.restoredSpans.length - 1; i >= 0; i -= 1) {
    const span = state.restoredSpans[i] as RestoredSpan;
    if (span.createdSeq < seq) break;
    if (span.createdSeq === seq && span.taskId === taskId) return true;
  }
  // A proposal is a Zone 4 entry only in provisional mode (review L2).
  if (state.approvalMode !== "provisional") return false;
  for (const proposal of state.proposals.values()) {
    if (
      proposal.createdSeq === seq &&
      proposal.status === "proposed" &&
      proposal.createdTaskId === taskId
    ) {
      return true;
    }
  }
  return false;
}

function applyEvent(
  state: CanonicalSessionState,
  event: CanonicalEvent,
  w: FoldWriter,
): CanonicalSessionState {
  if (!state.opened) {
    if (event.type !== "SessionOpened") {
      throw new InvariantViolationError(
        `First event must be SessionOpened, received "${event.type}".`,
      );
    }
    return foldSessionOpened(state, event);
  }

  switch (event.type) {
    case "SessionOpened":
      throw new InvariantViolationError(
        "SessionOpened cannot appear more than once in a session stream.",
      );
    case "TaskStarted":
      return foldTaskStarted(state, event, w);
    case "TurnRecorded":
      return foldTurnRecorded(state, event, w);
    case "PlanUpdated":
      return foldPlanUpdated(state, event, w);
    case "PinCreated":
      return foldPinCreated(state, event, w);
    case "PinSuperseded":
      return foldPinSuperseded(state, event, w);
    case "PinUnpinned":
      return foldPinUnpinned(state, event, w);
    case "LessonAdded":
      return foldLessonAdded(state, event, w);
    case "ProposalCreated":
      return foldProposalCreated(state, event, w);
    case "ProposalResolved":
      return foldProposalResolved(state, event, w);
    case "MaskBatchApplied":
      return foldMaskBatchApplied(state, event, w);
    case "CompactionRecorded":
      return foldCompactionRecorded(state, event, w);
    case "SpanRestored":
      return foldSpanRestored(state, event, w);
    case "TaskClosed":
      return foldTaskClosed(state, event, w);
    case "ConsolidationCommitted":
      return foldConsolidationCommitted(state, event, w);
    case "HandoffIngested":
      return foldHandoffIngested(state, event, w);
    case "RequestPreparedTelemetry":
      return foldRequestPreparedTelemetry(state, event);
    case "BudgetUpdated":
      return foldBudgetUpdated(state, event);
    case "PolicyUpdated":
      return foldPolicyUpdated(state, event);
    case "TurnsWithdrawn":
      return foldTurnsWithdrawn(state, event, w);
    default:
      // Unreachable for typed callers. An out-of-union `type` read from storage used to
      // fail with a TypeError when fold() read the missing handler result; keep it loud.
      throw new TypeError(
        `Unknown event type "${String((event as { readonly type: unknown }).type)}".`,
      );
  }
}

/**
 * Folds `events` onto `initialState` in order, with the same rules as `fold`. Linear in
 * the number of events: collections are copied once and then changed in place, and
 * `initialState` itself is never changed, also when an event throws part-way.
 */
export function foldAll(
  events: readonly CanonicalEvent[],
  initialState: CanonicalSessionState = createInitialState(),
): CanonicalSessionState {
  // Working copies are made on first change, so `initialState` (a live session state or
  // a snapshot base) is never written, even when an event throws part-way.
  const w = createWorkingCopyWriter();
  let current = initialState;
  for (const event of events) {
    current = foldWith(current, event, w);
  }
  return current;
}
