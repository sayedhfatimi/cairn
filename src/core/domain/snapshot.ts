import { type BudgetConfig, validateBudgetConfig } from "./budget.js";
import { deepClone } from "./clone.js";
import type {
  CompactionRecord,
  Lesson,
  LivingPlan,
  MaskBatch,
  Pin,
  Proposal,
  RestoredSpan,
  Task,
  TaskStub,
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
  type ApprovalMode,
  type AtomicTurnGroup,
  CAIRN_SCHEMA_VERSION,
  type ColdCacheMode,
  type ControllerMode,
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
}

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
    typeof value.content === "string" &&
    value.content.trim().length > 0 &&
    typeof value.reason === "string" &&
    value.reason.trim().length > 0 &&
    isNonEmptyString(value.sourceTaskId) &&
    value.epistemicStatus === "authoritative" &&
    isFiniteNumber(value.updatedAt) &&
    isPositiveInt(value.updatedSeq)
  );
}

function isValidTask(key: string, val: Record<string, unknown>): boolean {
  return (
    val.taskId === key &&
    (val.status === "active" ||
      val.status === "completed" ||
      val.status === "abandoned") &&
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
    !isValidAtomicTurnGroupShape(val.turnGroup)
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
  return val === undefined || val === "human" || val === "model_autonomous";
}

function isValidPin(key: string, val: Record<string, unknown>): boolean {
  return (
    val.pinId === key &&
    (val.kind === "verbatim" || val.kind === "distilled") &&
    (val.status === "active" ||
      val.status === "superseded" ||
      val.status === "consolidated" ||
      val.status === "unpinned") &&
    (val.placement === "in-place" || val.placement === "consolidated") &&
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
    (val.status === "active" || val.status === "replaced") &&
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
    (val.outcome === "completed" ||
      val.outcome === "abandoned" ||
      val.outcome === "rollup" ||
      val.outcome === "handoff") &&
    isNonEmptyString(val.summaryLine) &&
    isNonEmptyStringArray(val.archiveRefs) &&
    (val.status === "active" || val.status === "rolled_up") &&
    isOptionalAuthority(val.authority) &&
    isFiniteNumber(val.createdAt) &&
    isPositiveInt(val.createdSeq)
  );
}

function isValidProposalPayload(payload: Record<string, unknown>): boolean {
  if (payload.kind === "pin") {
    return (
      (payload.pinKind === "verbatim" || payload.pinKind === "distilled") &&
      isNonEmptyString(payload.content)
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
    (val.kind === "pin" || val.kind === "lesson" || val.kind === "plan") &&
    (val.status === "proposed" ||
      val.status === "approved" ||
      val.status === "rejected") &&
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
  const snap = value;
  if (
    snap.snapshotVersion !== CAIRN_SNAPSHOT_VERSION ||
    snap.schemaVersion !== CAIRN_SCHEMA_VERSION ||
    !isNonEmptyString(snap.sessionId) ||
    !isPositiveInt(snap.seq) ||
    !isNonEmptyString(snap.anchorEventId) ||
    !isFiniteNumber(snap.createdAt)
  ) {
    return false;
  }
  if (expectedSessionId !== undefined && snap.sessionId !== expectedSessionId) {
    return false;
  }
  if (!isPlainObject(snap.state)) {
    return false;
  }
  const state = snap.state;
  if (
    state.opened !== true ||
    state.sessionId !== snap.sessionId ||
    state.lastSeq !== snap.seq ||
    state.lastEventId !== snap.anchorEventId ||
    (state.approvalMode !== "strict" && state.approvalMode !== "provisional") ||
    (state.coldCacheMode !== "advisory" && state.coldCacheMode !== "confirm") ||
    (state.controllerMode !== undefined &&
      state.controllerMode !== "human" &&
      state.controllerMode !== "reversible" &&
      state.controllerMode !== "autonomous") ||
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
  ) {
    return false;
  }
  if (state.activeTaskId !== null) {
    if (!isNonEmptyString(state.activeTaskId)) {
      return false;
    }
    const activeEntry = state.tasks.find(
      ([taskId]) => taskId === state.activeTaskId,
    );
    if (activeEntry === undefined || activeEntry[1].status !== "active") {
      return false;
    }
  }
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
  try {
    validateBudgetConfig(state.budget as BudgetConfig);
  } catch {
    return false;
  }
  return true;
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

  const s = snapshot.state;
  return {
    opened: s.opened,
    sessionId: s.sessionId,
    approvalMode: s.approvalMode,
    coldCacheMode: s.coldCacheMode,
    controllerMode: s.controllerMode ?? "human",
    budget: { ...s.budget },
    lastSeq: s.lastSeq,
    lastEventId: s.lastEventId,
    activeTaskId: s.activeTaskId,
    livingPlan: s.livingPlan === null ? null : deepClone(s.livingPlan),
    planHistory: deepClone([...s.planHistory]),
    tasks: new Map(s.tasks.map(([k, v]) => [k, deepClone(v)])),
    taskOrder: [...s.taskOrder],
    turns: new Map(s.turns.map(([k, v]) => [k, deepClone(v)])),
    pins: new Map(s.pins.map(([k, v]) => [k, deepClone(v)])),
    lessons: new Map(s.lessons.map(([k, v]) => [k, deepClone(v)])),
    stubs: new Map(s.stubs.map(([k, v]) => [k, deepClone(v)])),
    proposals: new Map(s.proposals.map(([k, v]) => [k, deepClone(v)])),
    maskBatches: deepClone([...s.maskBatches]),
    compactions: deepClone([...s.compactions]),
    restoredSpans: deepClone([...s.restoredSpans]),
    lastRequestAt: s.lastRequestAt,
    lastPrefixFingerprint: s.lastPrefixFingerprint,
    lastModelId: s.lastModelId,
  };
}
