import { type BudgetConfig, validateBudgetConfig } from "./budget.js";
import { deepClone } from "./clone.js";
import {
  type CompactionRecord,
  LESSON_STATUSES,
  type Lesson,
  type LivingPlan,
  type MaskBatch,
  PIN_KINDS,
  PIN_PLACEMENTS,
  PIN_STATUSES,
  type Pin,
  PROPOSAL_KINDS,
  PROPOSAL_STATUSES,
  type Proposal,
  type RestoredSpan,
  TASK_STATUSES,
  TASK_STUB_OUTCOMES,
  TASK_STUB_STATUSES,
  type Task,
  type TaskStub,
} from "./entities.js";
import { InvariantViolationError } from "./errors.js";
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
import { validateAtomicTurnGroup } from "./invariants.js";
import type { CanonicalSessionState, RecordedTurn } from "./state.js";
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
  isOneOf,
} from "./types.js";

export const CAIRN_SNAPSHOT_VERSION = 1 as const;

export type SnapshotEntry<K, V> = readonly [K, V];

/**
 * JSON-serializable representation of `CanonicalSessionState` where `ReadonlyMap`
 * fields are encoded as ordered `[key, value]` tuples.
 */
export interface SerializedCanonicalSessionState {
  readonly opened: boolean;
  readonly sessionId: SessionId | null;
  readonly approvalMode: ApprovalMode;
  readonly coldCacheMode: ColdCacheMode;
  /** Optional on legacy v0.5/v0.6 snapshots; defaults to `"human"` on restore. */
  readonly controllerMode?: ControllerMode;
  readonly budget: BudgetConfig;
  readonly lastSeq: number;
  readonly lastEventId: EventId | null;
  readonly activeTaskId: TaskId | null;
  readonly livingPlan: LivingPlan | null;
  readonly planHistory: readonly LivingPlan[];
  readonly tasks: readonly SnapshotEntry<TaskId, Task>[];
  readonly taskOrder: readonly TaskId[];
  readonly turns: readonly SnapshotEntry<TurnId, RecordedTurn>[];
  readonly pins: readonly SnapshotEntry<PinId, Pin>[];
  readonly lessons: readonly SnapshotEntry<LessonId, Lesson>[];
  readonly stubs: readonly SnapshotEntry<StubId, TaskStub>[];
  readonly proposals: readonly SnapshotEntry<ProposalId, Proposal>[];
  readonly maskBatches: readonly MaskBatch[];
  readonly compactions: readonly CompactionRecord[];
  readonly restoredSpans: readonly RestoredSpan[];
  readonly lastRequestAt: number | null;
  readonly lastPrefixFingerprint: string | null;
  readonly lastModelId: string | null;
  /**
   * Written only while set (not `null`); absent in snapshots of cairn <=0.12.0, restored as
   * `null` (an entry waiting then keeps its own position).
   */
  readonly unsentZone4EntrySeq?: number;
}

/*
 * Drift guard (compile time only). `SerializedCanonicalSessionState` is written out by hand
 * on purpose: its keys are persisted in snapshot files and must not change by accident.
 * These checks fail the build when it stops mirroring `CanonicalSessionState` key for key,
 * with each `ReadonlyMap` field as `SnapshotEntry` tuples and every other field as-is
 * (`controllerMode` is optional for legacy snapshots; `unsentZone4EntrySeq` is written
 * only while set).
 */
type SerializedField<T> =
  T extends ReadonlyMap<infer K, infer V> ? readonly SnapshotEntry<K, V>[] : T;
type ExpectedSerializedState = {
  readonly [K in keyof CanonicalSessionState]: SerializedField<
    CanonicalSessionState[K]
  >;
};
type SameKeys<A, B> = [
  Exclude<keyof A, keyof B>,
  Exclude<keyof B, keyof A>,
] extends [never, never]
  ? true
  : false;
type MutuallyAssignable<A, B> = [A] extends [B]
  ? [B] extends [A]
    ? true
    : false
  : false;
type AssertTrue<T extends true> = T;
type _SerializedStateDriftGuard = [
  AssertTrue<SameKeys<CanonicalSessionState, SerializedCanonicalSessionState>>,
  AssertTrue<
    MutuallyAssignable<
      SerializedCanonicalSessionState,
      Omit<
        ExpectedSerializedState,
        "controllerMode" | "unsentZone4EntrySeq"
      > & {
        readonly controllerMode?: ControllerMode;
        readonly unsentZone4EntrySeq?: number;
      }
    >
  >,
];

/**
 * Optional folded-state checkpoint stored alongside the immutable append-only event log
 * so `ContextSession.resume()` can replay in O(1 + events since snapshot) time.
 */
export interface SessionStateSnapshot {
  readonly snapshotVersion: typeof CAIRN_SNAPSHOT_VERSION;
  readonly schemaVersion: typeof CAIRN_SCHEMA_VERSION;
  readonly sessionId: SessionId;
  readonly seq: number;
  readonly anchorEventId: EventId;
  readonly createdAt: number;
  readonly state: SerializedCanonicalSessionState;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

function isNonEmptyStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((id) => isNonEmptyString(id));
}

function isUniqueTupleEntryArray(
  value: unknown,
  validateEntry: (key: string, val: Record<string, unknown>) => boolean,
): value is readonly (readonly [string, Record<string, unknown>])[] {
  if (!Array.isArray(value)) return false;
  const seen = new Set<string>();
  for (const item of value) {
    if (
      !Array.isArray(item) ||
      item.length !== 2 ||
      !isNonEmptyString(item[0]) ||
      !isPlainObject(item[1]) ||
      seen.has(item[0]) ||
      !validateEntry(item[0], item[1])
    ) {
      return false;
    }
    seen.add(item[0]);
  }
  return true;
}

function isValidLivingPlan(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  return (
    isPositiveInt(value.revision) &&
    isNonEmptyString(value.content) &&
    isNonEmptyString(value.reason) &&
    isNonEmptyString(value.sourceTaskId) &&
    value.epistemicStatus === "authoritative" &&
    isFiniteNumber(value.updatedAt) &&
    isPositiveInt(value.updatedSeq)
  );
}

function isValidTask(key: string, val: Record<string, unknown>): boolean {
  return (
    val.taskId === key &&
    isOneOf(TASK_STATUSES, val.status) &&
    isFiniteNumber(val.startedAt) &&
    isPositiveInt(val.startedSeq) &&
    isNonEmptyStringArray(val.turnIds)
  );
}

function isValidTextBlockArray(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.every(
      (b) =>
        isPlainObject(b) && b.kind === "text" && typeof b.text === "string",
    )
  );
}

function isValidAtomicTurnGroupShape(val: Record<string, unknown>): boolean {
  if (!isFiniteNumber(val.timestamp)) return false;
  if (val.kind === "user_turn" || val.kind === "assistant_turn") {
    return isValidTextBlockArray(val.content);
  }
  if (val.kind === "tool_exchange") {
    if (
      val.assistantPreamble !== undefined &&
      !isValidTextBlockArray(val.assistantPreamble)
    ) {
      return false;
    }
    if (!Array.isArray(val.toolUses) || !Array.isArray(val.toolResults)) {
      return false;
    }
    const usesOk = val.toolUses.every(
      (u) =>
        isPlainObject(u) &&
        u.kind === "tool_use" &&
        isNonEmptyString(u.toolCallId) &&
        isNonEmptyString(u.name),
    );
    const resultsOk = val.toolResults.every(
      (r) =>
        isPlainObject(r) &&
        r.kind === "tool_result" &&
        isNonEmptyString(r.toolCallId) &&
        typeof r.content === "string",
    );
    return usesOk && resultsOk;
  }
  return false;
}

function isValidRecordedTurn(
  key: string,
  val: Record<string, unknown>,
): boolean {
  if (
    !isNonEmptyString(val.taskId) ||
    !isPositiveInt(val.seq) ||
    !isPlainObject(val.turnGroup) ||
    val.turnGroup.turnId !== key ||
    !isValidAtomicTurnGroupShape(val.turnGroup) ||
    (val.withdrawn !== undefined && val.withdrawn !== true) ||
    (val.zone4AnchorFromSeq !== undefined &&
      !isPositiveInt(val.zone4AnchorFromSeq))
  ) {
    return false;
  }
  try {
    validateAtomicTurnGroup(val.turnGroup as unknown as AtomicTurnGroup);
  } catch {
    return false;
  }
  return true;
}

function isOptionalAuthority(val: unknown): boolean {
  return val === undefined || isOneOf(EPISTEMIC_AUTHORITIES, val);
}

function isValidPin(key: string, val: Record<string, unknown>): boolean {
  return (
    val.pinId === key &&
    isOneOf(PIN_KINDS, val.kind) &&
    isOneOf(PIN_STATUSES, val.status) &&
    isOneOf(PIN_PLACEMENTS, val.placement) &&
    isNonEmptyString(val.content) &&
    val.epistemicStatus === "authoritative" &&
    isOptionalAuthority(val.authority) &&
    isPlainObject(val.provenance) &&
    isNonEmptyString(val.provenance.sourceTaskId) &&
    isNonEmptyString(val.createdTaskId) &&
    isFiniteNumber(val.createdAt) &&
    isPositiveInt(val.createdSeq)
  );
}

function isValidLesson(key: string, val: Record<string, unknown>): boolean {
  return (
    val.lessonId === key &&
    isNonEmptyString(val.content) &&
    isFiniteNumber(val.tokenCount) &&
    val.tokenCount >= 0 &&
    isOneOf(LESSON_STATUSES, val.status) &&
    val.epistemicStatus === "authoritative" &&
    isOptionalAuthority(val.authority) &&
    isNonEmptyString(val.sourceTaskId) &&
    isFiniteNumber(val.createdAt) &&
    isPositiveInt(val.createdSeq)
  );
}

function isValidStub(key: string, val: Record<string, unknown>): boolean {
  return (
    val.stubId === key &&
    isOneOf(TASK_STUB_OUTCOMES, val.outcome) &&
    isNonEmptyString(val.summaryLine) &&
    isNonEmptyStringArray(val.archiveRefs) &&
    isOneOf(TASK_STUB_STATUSES, val.status) &&
    isOptionalAuthority(val.authority) &&
    isFiniteNumber(val.createdAt) &&
    isPositiveInt(val.createdSeq)
  );
}

function isValidProposalPayload(payload: Record<string, unknown>): boolean {
  if (payload.kind === "pin") {
    return (
      isOneOf(PIN_KINDS, payload.pinKind) && isNonEmptyString(payload.content)
    );
  }
  if (payload.kind === "lesson") {
    return (
      isNonEmptyString(payload.content) &&
      (payload.replacesLessonIds === undefined ||
        isNonEmptyStringArray(payload.replacesLessonIds))
    );
  }
  if (payload.kind === "plan") {
    return (
      isNonEmptyString(payload.content) && isNonEmptyString(payload.reason)
    );
  }
  return false;
}

function isValidProposal(key: string, val: Record<string, unknown>): boolean {
  return (
    val.proposalId === key &&
    isOneOf(PROPOSAL_KINDS, val.kind) &&
    isOneOf(PROPOSAL_STATUSES, val.status) &&
    val.epistemicStatus === "derived" &&
    isPlainObject(val.payload) &&
    val.payload.kind === val.kind &&
    isValidProposalPayload(val.payload) &&
    isPlainObject(val.provenance) &&
    isNonEmptyString(val.provenance.sourceTaskId) &&
    isNonEmptyString(val.createdTaskId) &&
    isFiniteNumber(val.createdAt) &&
    isPositiveInt(val.createdSeq)
  );
}

function isValidMaskBatch(val: unknown): boolean {
  if (!isPlainObject(val)) return false;
  if (
    !isNonEmptyString(val.batchId) ||
    !isNonEmptyString(val.taskId) ||
    !Array.isArray(val.targets) ||
    val.targets.length === 0 ||
    !isFiniteNumber(val.createdAt) ||
    !isPositiveInt(val.createdSeq)
  ) {
    return false;
  }
  return val.targets.every((t) => {
    if (
      !isPlainObject(t) ||
      !isNonEmptyString(t.turnId) ||
      !isNonEmptyString(t.archiveRef) ||
      typeof t.placeholder !== "string" ||
      !isFiniteNumber(t.originalTokens) ||
      !isFiniteNumber(t.reclaimedTokens)
    ) {
      return false;
    }
    if (t.targetKind === "user_turn") {
      return t.toolCallId === undefined;
    }
    if (t.targetKind === undefined || t.targetKind === "tool_result") {
      return isNonEmptyString(t.toolCallId);
    }
    return false;
  });
}

function isValidCompaction(val: unknown): boolean {
  if (!isPlainObject(val)) return false;
  return (
    isNonEmptyString(val.compactionId) &&
    isNonEmptyString(val.taskId) &&
    isNonEmptyStringArray(val.replacedTurnIds) &&
    val.replacedTurnIds.length > 0 &&
    isNonEmptyString(val.summaryText) &&
    val.epistemicStatus === "derived" &&
    isNonEmptyStringArray(val.provenanceTurnIds) &&
    isFiniteNumber(val.createdAt) &&
    isPositiveInt(val.createdSeq)
  );
}

function isValidRestoredSpan(val: unknown): boolean {
  if (!isPlainObject(val)) return false;
  return (
    isNonEmptyString(val.restoreId) &&
    isNonEmptyString(val.taskId) &&
    isNonEmptyString(val.archiveRef) &&
    isNonEmptyString(val.sourceTaskId) &&
    isNonEmptyStringArray(val.turnIds) &&
    isNonEmptyString(val.content) &&
    isFiniteNumber(val.createdAt) &&
    isPositiveInt(val.createdSeq)
  );
}

/** Version, identity and anchor fields of a snapshot envelope (not its `state`). */
function isValidSnapshotHeader(
  snapshot: Record<string, unknown>,
  expectedSessionId: SessionId | undefined,
): boolean {
  if (
    snapshot.snapshotVersion !== CAIRN_SNAPSHOT_VERSION ||
    snapshot.schemaVersion !== CAIRN_SCHEMA_VERSION ||
    !isNonEmptyString(snapshot.sessionId) ||
    !isPositiveInt(snapshot.seq) ||
    !isNonEmptyString(snapshot.anchorEventId) ||
    !isFiniteNumber(snapshot.createdAt)
  ) {
    return false;
  }
  return (
    expectedSessionId === undefined || snapshot.sessionId === expectedSessionId
  );
}

/**
 * Serialized-state fields that must agree with the envelope, the policy modes, and every
 * array and `[key, value]` collection.
 */
function hasValidStateCollections(
  state: Record<string, unknown>,
  snapshot: Record<string, unknown>,
): boolean {
  return !(
    state.opened !== true ||
    state.sessionId !== snapshot.sessionId ||
    state.lastSeq !== snapshot.seq ||
    state.lastEventId !== snapshot.anchorEventId ||
    !isOneOf(APPROVAL_MODES, state.approvalMode) ||
    !isOneOf(COLD_CACHE_MODES, state.coldCacheMode) ||
    (state.controllerMode !== undefined &&
      !isOneOf(CONTROLLER_MODES, state.controllerMode)) ||
    !Array.isArray(state.planHistory) ||
    !state.planHistory.every((p) => isValidLivingPlan(p)) ||
    !isNonEmptyStringArray(state.taskOrder) ||
    !Array.isArray(state.maskBatches) ||
    !state.maskBatches.every((b) => isValidMaskBatch(b)) ||
    !Array.isArray(state.compactions) ||
    !state.compactions.every((c) => isValidCompaction(c)) ||
    !Array.isArray(state.restoredSpans) ||
    !state.restoredSpans.every((r) => isValidRestoredSpan(r)) ||
    !isUniqueTupleEntryArray(state.tasks, isValidTask) ||
    !isUniqueTupleEntryArray(state.turns, isValidRecordedTurn) ||
    !isUniqueTupleEntryArray(state.pins, isValidPin) ||
    !isUniqueTupleEntryArray(state.lessons, isValidLesson) ||
    !isUniqueTupleEntryArray(state.stubs, isValidStub) ||
    !isUniqueTupleEntryArray(state.proposals, isValidProposal)
  );
}

/**
 * `activeTaskId` is null or names an active entry of the task tuples. Call only after
 * `hasValidStateCollections`, which proves `state.tasks` is a valid tuple array.
 */
function hasValidActiveTask(state: Record<string, unknown>): boolean {
  if (state.activeTaskId === null) {
    return true;
  }
  if (!isNonEmptyString(state.activeTaskId)) {
    return false;
  }
  const tasks = state.tasks as readonly (readonly [
    string,
    Record<string, unknown>,
  ])[];
  const activeEntry = tasks.find(([taskId]) => taskId === state.activeTaskId);
  return activeEntry !== undefined && activeEntry[1].status === "active";
}

/** Nullable scalar fields (Living Plan, request telemetry) and the budget. */
function hasValidStateScalars(state: Record<string, unknown>): boolean {
  if (state.livingPlan !== null && !isValidLivingPlan(state.livingPlan)) {
    return false;
  }
  if (state.lastRequestAt !== null && !isFiniteNumber(state.lastRequestAt)) {
    return false;
  }
  if (
    state.lastPrefixFingerprint !== null &&
    typeof state.lastPrefixFingerprint !== "string"
  ) {
    return false;
  }
  if (state.lastModelId !== null && typeof state.lastModelId !== "string") {
    return false;
  }
  if (
    state.unsentZone4EntrySeq !== undefined &&
    !isPositiveInt(state.unsentZone4EntrySeq)
  ) {
    return false;
  }
  try {
    validateBudgetConfig(state.budget as BudgetConfig);
  } catch {
    return false;
  }
  return true;
}

/**
 * Runtime structural and version guard for snapshots loaded from untrusted disk/DB storage.
 */
export function isValidStateSnapshot(
  value: unknown,
  expectedSessionId?: SessionId,
): value is SessionStateSnapshot {
  if (!isPlainObject(value)) {
    return false;
  }
  if (!isValidSnapshotHeader(value, expectedSessionId)) {
    return false;
  }
  if (!isPlainObject(value.state)) {
    return false;
  }
  const state = value.state;
  return (
    hasValidStateCollections(state, value) &&
    hasValidActiveTask(state) &&
    hasValidStateScalars(state)
  );
}

/**
 * Serializes an opened `CanonicalSessionState` into a pure JSON-safe `SessionStateSnapshot`.
 */
export function createStateSnapshot(
  state: CanonicalSessionState,
  createdAt: number,
): SessionStateSnapshot {
  if (
    !state.opened ||
    state.sessionId === null ||
    state.lastSeq < 1 ||
    state.lastEventId === null
  ) {
    throw new InvariantViolationError(
      "Cannot create a state snapshot from an unopened session.",
    );
  }
  if (!Number.isFinite(createdAt)) {
    throw new InvariantViolationError(
      `Snapshot createdAt must be a finite timestamp (got ${String(createdAt)}).`,
    );
  }

  return {
    snapshotVersion: CAIRN_SNAPSHOT_VERSION,
    schemaVersion: CAIRN_SCHEMA_VERSION,
    sessionId: state.sessionId,
    seq: state.lastSeq,
    anchorEventId: state.lastEventId,
    createdAt,
    state: {
      opened: state.opened,
      sessionId: state.sessionId,
      approvalMode: state.approvalMode,
      coldCacheMode: state.coldCacheMode,
      controllerMode: state.controllerMode,
      budget: { ...state.budget },
      lastSeq: state.lastSeq,
      lastEventId: state.lastEventId,
      activeTaskId: state.activeTaskId,
      livingPlan:
        state.livingPlan === null ? null : deepClone(state.livingPlan),
      planHistory: deepClone([...state.planHistory]),
      tasks: [...state.tasks.entries()].map(([k, v]) => [k, deepClone(v)]),
      taskOrder: [...state.taskOrder],
      turns: [...state.turns.entries()].map(([k, v]) => [k, deepClone(v)]),
      pins: [...state.pins.entries()].map(([k, v]) => [k, deepClone(v)]),
      lessons: [...state.lessons.entries()].map(([k, v]) => [k, deepClone(v)]),
      stubs: [...state.stubs.entries()].map(([k, v]) => [k, deepClone(v)]),
      proposals: [...state.proposals.entries()].map(([k, v]) => [
        k,
        deepClone(v),
      ]),
      maskBatches: deepClone([...state.maskBatches]),
      compactions: deepClone([...state.compactions]),
      restoredSpans: deepClone([...state.restoredSpans]),
      lastRequestAt: state.lastRequestAt,
      lastPrefixFingerprint: state.lastPrefixFingerprint,
      lastModelId: state.lastModelId,
      ...(state.unsentZone4EntrySeq !== null
        ? { unsentZone4EntrySeq: state.unsentZone4EntrySeq }
        : {}),
    },
  };
}

/**
 * Restores a `CanonicalSessionState` from a validated `SessionStateSnapshot`.
 */
export function restoreStateFromSnapshot(
  snapshot: SessionStateSnapshot,
): CanonicalSessionState {
  if (!isValidStateSnapshot(snapshot)) {
    throw new InvariantViolationError(
      "Invalid or incompatible SessionStateSnapshot.",
    );
  }

  const serialized = snapshot.state;
  return {
    opened: serialized.opened,
    sessionId: serialized.sessionId,
    approvalMode: serialized.approvalMode,
    coldCacheMode: serialized.coldCacheMode,
    controllerMode: serialized.controllerMode ?? "human",
    budget: { ...serialized.budget },
    lastSeq: serialized.lastSeq,
    lastEventId: serialized.lastEventId,
    activeTaskId: serialized.activeTaskId,
    livingPlan:
      serialized.livingPlan === null ? null : deepClone(serialized.livingPlan),
    planHistory: deepClone([...serialized.planHistory]),
    tasks: new Map(serialized.tasks.map(([k, v]) => [k, deepClone(v)])),
    taskOrder: [...serialized.taskOrder],
    turns: new Map(serialized.turns.map(([k, v]) => [k, deepClone(v)])),
    pins: new Map(serialized.pins.map(([k, v]) => [k, deepClone(v)])),
    lessons: new Map(serialized.lessons.map(([k, v]) => [k, deepClone(v)])),
    stubs: new Map(serialized.stubs.map(([k, v]) => [k, deepClone(v)])),
    proposals: new Map(serialized.proposals.map(([k, v]) => [k, deepClone(v)])),
    maskBatches: deepClone([...serialized.maskBatches]),
    compactions: deepClone([...serialized.compactions]),
    restoredSpans: deepClone([...serialized.restoredSpans]),
    lastRequestAt: serialized.lastRequestAt,
    lastPrefixFingerprint: serialized.lastPrefixFingerprint,
    lastModelId: serialized.lastModelId,
    unsentZone4EntrySeq: serialized.unsentZone4EntrySeq ?? null,
  };
}
