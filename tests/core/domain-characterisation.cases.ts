/**
 * Characterisation cases for the domain fold (`state.ts`) and snapshot guard (`snapshot.ts`).
 *
 * Shared by `domain-characterisation.test.ts` and its fixture writer. The fixture
 * (`__fixtures__/domain-characterisation.json`) was produced by the pre-refactor code and pins:
 * the folded state of a script that exercises every event type and branch, the exact error
 * class and message of every rejecting path in `fold()`, and the `isValidStateSnapshot`
 * verdict for every guarded field.
 */
import { DEFAULT_BUDGET_CONFIG } from "../../src/core/domain/budget.js";
import type { Pin, Proposal } from "../../src/core/domain/entities.js";
import type {
  BaseCanonicalEvent,
  CanonicalEvent,
} from "../../src/core/domain/events.js";
import {
  asBatchId,
  asCompactionId,
  asConsolidationId,
  asEventId,
  asIngestId,
  asLessonId,
  asPinId,
  asProposalId,
  asRequestId,
  asRestoreId,
  asSessionId,
  asStubId,
  asTaskId,
  asToolCallId,
  asTurnId,
  makeArchiveRef,
  type PinId,
  type ProposalId,
} from "../../src/core/domain/ids.js";
import {
  createStateSnapshot,
  isValidStateSnapshot,
  restoreStateFromSnapshot,
  type SessionStateSnapshot,
} from "../../src/core/domain/snapshot.js";
import {
  type CanonicalSessionState,
  createInitialState,
  fold,
} from "../../src/core/domain/state.js";
import { CAIRN_SCHEMA_VERSION } from "../../src/core/domain/types.js";

type EventBody = CanonicalEvent extends infer E
  ? E extends CanonicalEvent
    ? Omit<E, keyof BaseCanonicalEvent>
    : never
  : never;

export const SESSION = asSessionId("sess-c");
export const TASK_0 = asTaskId("task-0");
export const TASK_1 = asTaskId("task-1");
export const TASK_2 = asTaskId("task-2");
const TURN_U0 = asTurnId("turn-u0");
const TURN_U1 = asTurnId("turn-u1");
const TURN_T1 = asTurnId("turn-t1");
const TURN_A1 = asTurnId("turn-a1");
const TURN_T2 = asTurnId("turn-t2");
const CALL_1 = asToolCallId("call-1");
const CALL_2 = asToolCallId("call-2");
const REF_0 = makeArchiveRef(SESSION, TASK_0);
const REF_1 = makeArchiveRef(SESSION, TASK_1);
const REF_T1 = makeArchiveRef(SESSION, TASK_1, TURN_T1, CALL_1);
const REF_U1 = makeArchiveRef(SESSION, TASK_1, TURN_U1);

/** Builds the next event for `state` (seq = lastSeq + 1, deterministic id and timestamp). */
export function next(
  state: CanonicalSessionState,
  body: EventBody,
): CanonicalEvent {
  const seq = state.lastSeq + 1;
  return {
    eventId: asEventId(`ev-${seq}`),
    seq,
    timestamp: 1_000 + seq * 10,
    schemaVersion: CAIRN_SCHEMA_VERSION,
    ...body,
  } as CanonicalEvent;
}

export function apply(
  state: CanonicalSessionState,
  ...bodies: EventBody[]
): CanonicalSessionState {
  let current = state;
  for (const body of bodies) {
    const event = next(current, body);
    current = fold(current, event);
    if (
      current.lastSeq !== event.seq ||
      current.lastEventId !== event.eventId
    ) {
      throw new Error(`lastSeq/lastEventId not advanced by ${event.type}`);
    }
  }
  return current;
}

const prov = (taskId = TASK_1) => ({ sourceTaskId: taskId });

const openBody = (
  controllerMode?: "human" | "reversible" | "autonomous",
): EventBody => ({
  type: "SessionOpened",
  sessionId: SESSION,
  approvalMode: "strict",
  coldCacheMode: "advisory",
  ...(controllerMode !== undefined ? { controllerMode } : {}),
  budget: DEFAULT_BUDGET_CONFIG,
  initialPlan: {
    content: "Initial plan",
    reason: "Kickoff",
    sourceTaskId: TASK_0,
  },
});

const userTurn = (turnId = TURN_U1, text = "hello") => ({
  kind: "user_turn" as const,
  turnId,
  content: [{ kind: "text" as const, text }],
  timestamp: 5,
});

const toolTurn = (turnId = TURN_T1, callId = CALL_1) => ({
  kind: "tool_exchange" as const,
  turnId,
  assistantPreamble: [{ kind: "text" as const, text: "reading" }],
  toolUses: [
    {
      kind: "tool_use" as const,
      toolCallId: callId,
      name: "read",
      input: { path: "a.ts" },
      providerMetadata: { thoughtSignature: "sig" },
    },
  ],
  toolResults: [
    {
      kind: "tool_result" as const,
      toolCallId: callId,
      content: "file body",
      isError: false,
    },
  ],
  timestamp: 6,
});

/**
 * Autonomous session with a closed task-0 (stub-0) and an active task-1 holding turns,
 * human/model/in-place pins, a lesson and three open proposals.
 */
export function buildBaseState(
  controllerMode: "human" | "reversible" | "autonomous" = "autonomous",
): CanonicalSessionState {
  const state = buildAutonomousBase();
  return controllerMode === "autonomous"
    ? state
    : apply(state, { type: "PolicyUpdated", controllerMode });
}

function buildAutonomousBase(): CanonicalSessionState {
  return apply(
    createInitialState(),
    openBody("autonomous"),
    { type: "TaskStarted", taskId: TASK_0, title: "Zero" },
    {
      type: "TurnRecorded",
      taskId: TASK_0,
      turnGroup: userTurn(TURN_U0, "zero"),
    },
    {
      type: "TaskClosed",
      taskId: TASK_0,
      outcome: "completed",
      stubId: asStubId("stub-0"),
      stubLine: "Task zero done",
      archiveRef: REF_0,
    },
    { type: "TaskStarted", taskId: TASK_1 },
    {
      type: "TurnRecorded",
      taskId: TASK_1,
      turnGroup: userTurn(),
      usageTelemetry: { inputTokens: 10, outputTokens: 2, modelId: "m" },
    },
    { type: "TurnRecorded", taskId: TASK_1, turnGroup: toolTurn() },
    {
      type: "TurnRecorded",
      taskId: TASK_1,
      turnGroup: {
        kind: "assistant_turn",
        turnId: TURN_A1,
        content: [{ kind: "text", text: "done" }],
        timestamp: 7,
      },
    },
    {
      type: "PinCreated",
      pinId: asPinId("pin-human"),
      kind: "verbatim",
      content: "Human pin",
      placement: "consolidated",
      provenance: { sourceTaskId: TASK_1, sourceTurnId: TURN_U1 },
      createdTaskId: TASK_1,
    },
    {
      type: "PinCreated",
      pinId: asPinId("pin-model"),
      kind: "distilled",
      content: "Model pin",
      placement: "consolidated",
      provenance: prov(),
      createdTaskId: TASK_1,
      actor: "model_autonomous",
    },
    {
      type: "PinCreated",
      pinId: asPinId("pin-inplace"),
      kind: "verbatim",
      content: "In-place pin",
      placement: "in-place",
      provenance: {
        sourceTaskId: TASK_1,
        toolCallId: CALL_1,
        excerptRange: { start: 0, end: 4 },
      },
      createdTaskId: TASK_1,
      actor: "human",
    },
    {
      type: "LessonAdded",
      lessonId: asLessonId("lesson-1"),
      content: "Lesson one",
      tokenCount: 10,
      sourceTaskId: TASK_1,
    },
    {
      type: "ProposalCreated",
      proposalId: asProposalId("prop-pin"),
      payload: { kind: "pin", pinKind: "distilled", content: "Proposed pin" },
      provenance: { sourceTaskId: TASK_1, sourceTurnId: TURN_T1 },
      createdTaskId: TASK_1,
    },
    {
      type: "ProposalCreated",
      proposalId: asProposalId("prop-lesson"),
      payload: {
        kind: "lesson",
        content: "Proposed lesson",
        replacesLessonIds: [asLessonId("lesson-1")],
      },
      provenance: { sourceTaskId: TASK_1, sourceTurnId: TURN_A1 },
      createdTaskId: TASK_1,
    },
    {
      type: "ProposalCreated",
      proposalId: asProposalId("prop-plan"),
      payload: { kind: "plan", content: "Proposed plan", reason: "Because" },
      provenance: { sourceTaskId: TASK_1, sourceTurnId: TURN_A1 },
      createdTaskId: TASK_1,
    },
  );
}

/** Continues the base state through every remaining event type and branch. */
export function buildFullState(): CanonicalSessionState {
  return apply(
    buildBaseState(),
    {
      type: "PinSuperseded",
      oldPinId: asPinId("pin-model"),
      newPinId: asPinId("pin-model-2"),
      newPinKind: "verbatim",
      newContent: "Model pin v2",
      provenance: prov(),
      createdTaskId: TASK_1,
      reason: "refine",
      actor: "model_autonomous",
    },
    {
      type: "PinSuperseded",
      oldPinId: asPinId("pin-inplace"),
      newPinId: asPinId("pin-inplace-2"),
      newPinKind: "distilled",
      newContent: "In-place v2",
      provenance: prov(),
      createdTaskId: TASK_1,
    },
    {
      type: "ProposalCreated",
      proposalId: asProposalId("prop-reject"),
      payload: { kind: "pin", pinKind: "verbatim", content: "Rejected" },
      provenance: prov(),
      createdTaskId: TASK_1,
    },
    {
      type: "ProposalResolved",
      proposalId: asProposalId("prop-reject"),
      decision: "rejected",
    },
    {
      type: "ProposalResolved",
      proposalId: asProposalId("prop-pin"),
      decision: "approved",
      appliedArtifact: {
        kind: "pin",
        pinId: asPinId("pin-approved"),
        placement: "consolidated",
        editedContent: "Approved pin (edited)",
      },
    },
    {
      type: "ProposalResolved",
      proposalId: asProposalId("prop-lesson"),
      decision: "approved",
      appliedArtifact: {
        kind: "lesson",
        lessonId: asLessonId("lesson-2"),
        tokenCount: 12,
      },
    },
    {
      type: "ProposalResolved",
      proposalId: asProposalId("prop-plan"),
      decision: "approved",
      appliedArtifact: { kind: "plan", editedReason: "Edited reason" },
    },
    {
      type: "PlanUpdated",
      content: "Direct plan",
      reason: "Direct reason",
      sourceTaskId: TASK_1,
      sourceTurnId: TURN_A1,
      mirrorSynced: true,
    },
    {
      type: "LessonAdded",
      lessonId: asLessonId("lesson-3"),
      content: "Lesson three",
      tokenCount: 5,
      sourceTaskId: TASK_1,
      provenance: { sourceTurnId: TURN_U1 },
      replacesLessonIds: [asLessonId("lesson-2")],
    },
    {
      type: "MaskBatchApplied",
      batchId: asBatchId("batch-1"),
      taskId: TASK_1,
      targets: [
        {
          turnId: TURN_T1,
          toolCallId: CALL_1,
          archiveRef: REF_T1,
          placeholder: "[masked]",
          originalTokens: 100,
          reclaimedTokens: 90,
        },
        {
          turnId: TURN_U1,
          targetKind: "user_turn",
          archiveRef: REF_U1,
          placeholder: "[masked user]",
          originalTokens: 50,
          reclaimedTokens: 40,
        },
      ],
    },
    {
      type: "CompactionRecorded",
      compactionId: asCompactionId("comp-1"),
      taskId: TASK_1,
      replacedTurnIds: [TURN_U1, TURN_T1],
      summaryText: "Summary of early turns",
      provenanceTurnIds: [TURN_U1, TURN_T1],
    },
    {
      type: "SpanRestored",
      restoreId: asRestoreId("restore-1"),
      taskId: TASK_1,
      archiveRef: REF_0,
      sourceTaskId: TASK_0,
      turnIds: [TURN_U0],
      content: "zero",
    },
    {
      type: "RequestPreparedTelemetry",
      requestId: asRequestId("req-1"),
      modelId: "model-x",
      prefixFingerprint: "fp-1",
    },
    {
      type: "BudgetUpdated",
      budget: { ...DEFAULT_BUDGET_CONFIG, zone4NudgeThreshold: 0 },
    },
    {
      type: "PolicyUpdated",
      approvalMode: "provisional",
      coldCacheMode: "confirm",
    },
    { type: "PolicyUpdated", controllerMode: "reversible" },
    {
      type: "PinCreated",
      pinId: asPinId("pin-inplace-3"),
      kind: "verbatim",
      content: "Promoted on close",
      placement: "in-place",
      provenance: prov(),
      createdTaskId: TASK_1,
    },
    {
      type: "TaskClosed",
      taskId: TASK_1,
      outcome: "abandoned",
      stubId: asStubId("stub-1"),
      stubLine: "Task one abandoned",
      archiveRef: REF_1,
      actor: "model_autonomous",
    },
    {
      type: "ConsolidationCommitted",
      consolidationId: asConsolidationId("cons-1"),
      sourcePinIds: [
        asPinId("pin-human"),
        asPinId("pin-approved"),
        asPinId("pin-inplace-3"),
      ],
      mergedPins: [
        {
          pinId: asPinId("pin-merged-a"),
          kind: "distilled",
          content: "Merged A",
          provenance: prov(),
          createdTaskId: TASK_1,
          mergedFrom: [asPinId("pin-human"), asPinId("pin-approved")],
        },
        {
          pinId: asPinId("pin-merged-b"),
          kind: "verbatim",
          content: "Merged B",
          provenance: prov(),
          createdTaskId: TASK_1,
          mergedFrom: [asPinId("pin-approved")],
        },
      ],
      rolledUpStubIds: [asStubId("stub-0"), asStubId("stub-1")],
      rangeStub: {
        stubId: asStubId("stub-range"),
        summaryLine: "Tasks zero and one",
        archiveRefs: [REF_0, REF_1],
      },
    },
    {
      type: "ConsolidationCommitted",
      consolidationId: asConsolidationId("cons-2"),
      sourcePinIds: [asPinId("pin-merged-b")],
      mergedPins: [
        {
          pinId: asPinId("pin-merged-c"),
          kind: "verbatim",
          content: "Merged C",
          provenance: prov(),
          createdTaskId: TASK_1,
          mergedFrom: [asPinId("pin-merged-b")],
        },
      ],
      rolledUpStubIds: [],
    },
    {
      type: "HandoffIngested",
      ingestId: asIngestId("ingest-1"),
      sourceSessionId: asSessionId("other-sess"),
      stub: {
        stubId: asStubId("stub-handoff"),
        summaryLine: "Handoff from other",
        archiveRefs: [makeArchiveRef(asSessionId("other-sess"), TASK_0)],
      },
      proposals: [
        {
          proposalId: asProposalId("prop-handoff"),
          payload: { kind: "pin", pinKind: "verbatim", content: "Handed off" },
          provenance: { sourceTaskId: asTaskId("other-task") },
        },
      ],
    },
    { type: "TaskStarted", taskId: TASK_2, title: "Two" },
    {
      type: "HandoffIngested",
      ingestId: asIngestId("ingest-2"),
      sourceSessionId: asSessionId("other-sess"),
      stub: {
        stubId: asStubId("stub-handoff-2"),
        summaryLine: "Second handoff",
        archiveRefs: [],
      },
      proposals: [
        {
          proposalId: asProposalId("prop-handoff-2"),
          payload: { kind: "lesson", content: "Handed lesson" },
          provenance: { sourceTaskId: asTaskId("other-task") },
        },
      ],
    },
    {
      type: "TurnRecorded",
      taskId: TASK_2,
      turnGroup: toolTurn(TURN_T2, CALL_2),
    },
    { type: "PolicyUpdated", controllerMode: "autonomous" },
    {
      type: "PinCreated",
      pinId: asPinId("pin-model-3"),
      kind: "verbatim",
      content: "Model pin three",
      placement: "consolidated",
      provenance: prov(TASK_2),
      createdTaskId: TASK_2,
      actor: "model_autonomous",
    },
    {
      type: "PinUnpinned",
      pinId: asPinId("pin-model-3"),
      reason: "stale",
      actor: "model_autonomous",
    },
    { type: "PinUnpinned", pinId: asPinId("pin-model-2") },
  );
}

// ---------------------------------------------------------------------------
// Rejecting paths of fold(): [case name, () => fold(...)]
// ---------------------------------------------------------------------------

type FoldCase = readonly [string, () => unknown];

const bad = <T>(value: unknown): T => value as T;

function withProposal(
  state: CanonicalSessionState,
  proposalId: ProposalId,
  patch: Partial<Proposal>,
): CanonicalSessionState {
  const proposals = new Map(state.proposals);
  const existing = state.proposals.get(proposalId);
  if (existing === undefined) throw new Error("missing proposal");
  proposals.set(proposalId, { ...existing, ...patch } as Proposal);
  return { ...state, proposals };
}

function withPin(
  state: CanonicalSessionState,
  pinId: PinId,
  patch: Partial<Pin>,
): CanonicalSessionState {
  const pins = new Map(state.pins);
  const existing = state.pins.get(pinId);
  if (existing === undefined) throw new Error("missing pin");
  pins.set(pinId, { ...existing, ...patch } as Pin);
  return { ...state, pins };
}

export function foldErrorCases(): FoldCase[] {
  const initial = createInitialState();
  const opened = apply(initial, openBody());
  const base = buildBaseState();
  const human = buildBaseState("human");
  const reversible = buildBaseState("reversible");
  const noTask = apply(base, {
    type: "TaskClosed",
    taskId: TASK_1,
    outcome: "completed",
    stubId: asStubId("stub-1"),
    stubLine: "closed",
    archiveRef: REF_1,
  });
  const f = (state: CanonicalSessionState, body: EventBody) => () =>
    fold(state, next(state, body));
  const pinCreated = (over: Record<string, unknown>): EventBody =>
    bad({
      type: "PinCreated",
      pinId: asPinId("pin-new"),
      kind: "verbatim",
      content: "New pin",
      placement: "consolidated",
      provenance: prov(),
      createdTaskId: TASK_1,
      ...over,
    });
  const supersede = (over: Record<string, unknown>): EventBody =>
    bad({
      type: "PinSuperseded",
      oldPinId: asPinId("pin-model"),
      newPinId: asPinId("pin-new"),
      newPinKind: "verbatim",
      newContent: "New content",
      provenance: prov(),
      createdTaskId: TASK_1,
      actor: "model_autonomous",
      ...over,
    });
  const unpin = (over: Record<string, unknown>): EventBody =>
    bad({ type: "PinUnpinned", pinId: asPinId("pin-model"), ...over });
  const resolve = (over: Record<string, unknown>): EventBody =>
    bad({
      type: "ProposalResolved",
      proposalId: asProposalId("prop-pin"),
      decision: "approved",
      appliedArtifact: {
        kind: "pin",
        pinId: asPinId("pin-new"),
        placement: "consolidated",
      },
      ...over,
    });
  const close = (over: Record<string, unknown>): EventBody =>
    bad({
      type: "TaskClosed",
      taskId: TASK_1,
      outcome: "completed",
      stubId: asStubId("stub-new"),
      stubLine: "Closed",
      archiveRef: REF_1,
      ...over,
    });
  const consolidate = (over: Record<string, unknown>): EventBody =>
    bad({
      type: "ConsolidationCommitted",
      consolidationId: asConsolidationId("cons-x"),
      sourcePinIds: [asPinId("pin-human")],
      mergedPins: [
        {
          pinId: asPinId("pin-merged"),
          kind: "verbatim",
          content: "Merged",
          provenance: prov(),
          createdTaskId: TASK_1,
          mergedFrom: [asPinId("pin-human")],
        },
      ],
      ...over,
    });
  const handoff = (over: Record<string, unknown>): EventBody =>
    bad({
      type: "HandoffIngested",
      ingestId: asIngestId("ingest-x"),
      sourceSessionId: asSessionId("other"),
      stub: {
        stubId: asStubId("stub-h"),
        summaryLine: "Handoff",
        archiveRefs: [],
      },
      proposals: [],
      ...over,
    });
  const proposal = (payload: unknown): EventBody =>
    bad({
      type: "ProposalCreated",
      proposalId: asProposalId("prop-new"),
      payload,
      provenance: prov(),
      createdTaskId: TASK_1,
    });
  const mask = (
    targets: unknown,
    over: Record<string, unknown> = {},
  ): EventBody =>
    bad({
      type: "MaskBatchApplied",
      batchId: asBatchId("batch-x"),
      taskId: TASK_1,
      targets,
      ...over,
    });
  const maskTarget = (over: Record<string, unknown>) => ({
    turnId: TURN_T1,
    toolCallId: CALL_1,
    archiveRef: REF_T1,
    placeholder: "[m]",
    originalTokens: 1,
    reclaimedTokens: 1,
    ...over,
  });
  const compact = (over: Record<string, unknown>): EventBody =>
    bad({
      type: "CompactionRecorded",
      compactionId: asCompactionId("comp-x"),
      taskId: TASK_1,
      replacedTurnIds: [TURN_U1],
      summaryText: "Summary",
      provenanceTurnIds: [TURN_U1],
      ...over,
    });
  const compacted = apply(
    base,
    compact({ compactionId: asCompactionId("comp-1") }),
  );
  const masked = apply(
    base,
    mask([maskTarget({})], { batchId: asBatchId("batch-1") }),
  );
  const lesson = (over: Record<string, unknown>): EventBody =>
    bad({
      type: "LessonAdded",
      lessonId: asLessonId("lesson-new"),
      content: "New lesson",
      tokenCount: 1,
      sourceTaskId: TASK_1,
      ...over,
    });
  const resolvedPin = apply(base, resolve({}));

  return [
    // fold() envelope
    [
      "fold: bad schemaVersion",
      () =>
        fold(opened, {
          ...next(opened, { type: "TaskStarted", taskId: TASK_1 }),
          schemaVersion: bad(2),
        }),
    ],
    [
      "fold: non-finite timestamp",
      () =>
        fold(opened, {
          ...next(opened, { type: "TaskStarted", taskId: TASK_1 }),
          timestamp: Number.NaN,
        }),
    ],
    [
      "fold: seq gap",
      () =>
        fold(opened, {
          ...next(opened, { type: "TaskStarted", taskId: TASK_1 }),
          seq: 5,
        }),
    ],
    [
      "fold: seq replay",
      () =>
        fold(opened, {
          ...next(opened, { type: "TaskStarted", taskId: TASK_1 }),
          seq: 1,
        }),
    ],
    // SessionOpened
    [
      "open: first event not SessionOpened",
      f(initial, { type: "TaskStarted", taskId: TASK_1 }),
    ],
    [
      "open: invalid budget",
      f(
        initial,
        bad({
          ...openBody(),
          budget: { ...DEFAULT_BUDGET_CONFIG, lessonsCap: -1 },
        }),
      ),
    ],
    [
      "open: invalid budget integer",
      f(
        initial,
        bad({
          ...openBody(),
          budget: { ...DEFAULT_BUDGET_CONFIG, maskRecencyTurns: 1.5 },
        }),
      ),
    ],
    [
      "open: empty initial plan content",
      f(
        initial,
        bad({
          ...openBody(),
          initialPlan: { content: " ", reason: "r", sourceTaskId: TASK_0 },
        }),
      ),
    ],
    [
      "open: empty initial plan reason",
      f(
        initial,
        bad({
          ...openBody(),
          initialPlan: { content: "c", reason: "", sourceTaskId: TASK_0 },
        }),
      ),
    ],
    [
      "open: invalid controllerMode",
      f(initial, bad({ ...openBody(), controllerMode: "bogus" })),
    ],
    ["open: twice", f(opened, openBody())],
    // TaskStarted
    [
      "TaskStarted: while active",
      f(base, { type: "TaskStarted", taskId: TASK_2 }),
    ],
    [
      "TaskStarted: duplicate",
      f(noTask, { type: "TaskStarted", taskId: TASK_1 }),
    ],
    // TurnRecorded
    [
      "TurnRecorded: wrong task",
      f(base, {
        type: "TurnRecorded",
        taskId: TASK_2,
        turnGroup: userTurn(asTurnId("t-x")),
      }),
    ],
    [
      "TurnRecorded: unknown task",
      f(
        { ...noTask, activeTaskId: TASK_2 },
        {
          type: "TurnRecorded",
          taskId: TASK_2,
          turnGroup: userTurn(asTurnId("t-x")),
        },
      ),
    ],
    [
      "TurnRecorded: invalid group",
      f(
        base,
        bad({
          type: "TurnRecorded",
          taskId: TASK_1,
          turnGroup: { ...userTurn(asTurnId("t-x")), content: [] },
        }),
      ),
    ],
    [
      "TurnRecorded: orphan tool_use",
      f(
        base,
        bad({
          type: "TurnRecorded",
          taskId: TASK_1,
          turnGroup: {
            ...toolTurn(asTurnId("t-x")),
            toolResults: [
              { kind: "tool_result", toolCallId: CALL_2, content: "x" },
            ],
          },
        }),
      ),
    ],
    [
      "TurnRecorded: duplicate turn",
      f(base, { type: "TurnRecorded", taskId: TASK_1, turnGroup: userTurn() }),
    ],
    // PlanUpdated
    [
      "PlanUpdated: empty content",
      f(base, {
        type: "PlanUpdated",
        content: "",
        reason: "r",
        sourceTaskId: TASK_1,
      }),
    ],
    [
      "PlanUpdated: empty reason",
      f(base, {
        type: "PlanUpdated",
        content: "c",
        reason: "  ",
        sourceTaskId: TASK_1,
      }),
    ],
    // PinCreated
    ["PinCreated: invalid actor", f(base, pinCreated({ actor: "bogus" }))],
    [
      "PinCreated: autonomous in human",
      f(human, pinCreated({ actor: "model_autonomous" })),
    ],
    [
      "PinCreated: autonomous in reversible",
      f(reversible, pinCreated({ actor: "model_autonomous" })),
    ],
    [
      "PinCreated: duplicate",
      f(base, pinCreated({ pinId: asPinId("pin-human") })),
    ],
    ["PinCreated: empty content", f(base, pinCreated({ content: "" }))],
    [
      "PinCreated: in-place other task",
      f(base, pinCreated({ placement: "in-place", createdTaskId: TASK_0 })),
    ],
    [
      "PinCreated: in-place no active task",
      f(noTask, pinCreated({ placement: "in-place" })),
    ],
    // PinSuperseded
    ["PinSuperseded: invalid actor", f(base, supersede({ actor: "bogus" }))],
    ["PinSuperseded: autonomous in reversible", f(reversible, supersede({}))],
    [
      "PinSuperseded: unknown pin",
      f(base, supersede({ oldPinId: asPinId("pin-missing") })),
    ],
    ["PinSuperseded: not active", f(apply(base, unpin({})), supersede({}))],
    [
      "PinSuperseded: model vs human pin",
      f(base, supersede({ oldPinId: asPinId("pin-human") })),
    ],
    [
      "PinSuperseded: duplicate new id",
      f(base, supersede({ newPinId: asPinId("pin-human") })),
    ],
    ["PinSuperseded: empty content", f(base, supersede({ newContent: " " }))],
    [
      "PinSuperseded: in-place other task",
      f(
        base,
        supersede({
          oldPinId: asPinId("pin-inplace"),
          actor: "human",
          createdTaskId: TASK_0,
        }),
      ),
    ],
    // PinUnpinned
    ["PinUnpinned: invalid actor", f(base, unpin({ actor: 7 }))],
    [
      "PinUnpinned: autonomous in human",
      f(human, unpin({ actor: "model_autonomous" })),
    ],
    ["PinUnpinned: unknown", f(base, unpin({ pinId: asPinId("pin-missing") }))],
    ["PinUnpinned: not active", f(apply(base, unpin({})), unpin({}))],
    [
      "PinUnpinned: model vs human pin",
      f(
        base,
        unpin({ pinId: asPinId("pin-human"), actor: "model_autonomous" }),
      ),
    ],
    // LessonAdded
    ["LessonAdded: empty content", f(base, lesson({ content: "" }))],
    [
      "LessonAdded: duplicate",
      f(base, lesson({ lessonId: asLessonId("lesson-1") })),
    ],
    ["LessonAdded: negative tokens", f(base, lesson({ tokenCount: -1 }))],
    [
      "LessonAdded: replaces unknown",
      f(base, lesson({ replacesLessonIds: [asLessonId("lesson-missing")] })),
    ],
    ["LessonAdded: cap exceeded", f(base, lesson({ tokenCount: 1_491 }))],
    // ProposalCreated
    [
      "ProposalCreated: duplicate",
      f(
        base,
        bad({
          ...proposal({ kind: "pin", pinKind: "verbatim", content: "x" }),
          proposalId: asProposalId("prop-pin"),
        }),
      ),
    ],
    [
      "ProposalCreated: empty pin content",
      f(base, proposal({ kind: "pin", pinKind: "verbatim", content: "" })),
    ],
    [
      "ProposalCreated: empty lesson content",
      f(base, proposal({ kind: "lesson", content: " " })),
    ],
    [
      "ProposalCreated: empty plan content",
      f(base, proposal({ kind: "plan", content: "", reason: "r" })),
    ],
    [
      "ProposalCreated: empty plan reason",
      f(base, proposal({ kind: "plan", content: "c", reason: "" })),
    ],
    // ProposalResolved
    [
      "ProposalResolved: unknown",
      f(base, resolve({ proposalId: asProposalId("prop-missing") })),
    ],
    ["ProposalResolved: already resolved", f(resolvedPin, resolve({}))],
    [
      "ProposalResolved: missing artifact",
      f(base, resolve({ appliedArtifact: undefined })),
    ],
    [
      "ProposalResolved: kind mismatch",
      f(base, resolve({ appliedArtifact: { kind: "plan" } })),
    ],
    [
      "ProposalResolved: pin duplicate",
      f(
        base,
        resolve({
          appliedArtifact: {
            kind: "pin",
            pinId: asPinId("pin-human"),
            placement: "consolidated",
          },
        }),
      ),
    ],
    [
      "ProposalResolved: pin empty edit",
      f(
        base,
        resolve({
          appliedArtifact: {
            kind: "pin",
            pinId: asPinId("pin-new"),
            placement: "consolidated",
            editedContent: " ",
          },
        }),
      ),
    ],
    [
      "ProposalResolved: pin in-place other task",
      f(
        withProposal(base, asProposalId("prop-pin"), { createdTaskId: TASK_0 }),
        resolve({
          appliedArtifact: {
            kind: "pin",
            pinId: asPinId("pin-new"),
            placement: "in-place",
          },
        }),
      ),
    ],
    [
      "ProposalResolved: lesson empty edit",
      f(
        base,
        resolve({
          proposalId: asProposalId("prop-lesson"),
          appliedArtifact: {
            kind: "lesson",
            lessonId: asLessonId("lesson-new"),
            tokenCount: 1,
            editedContent: "",
          },
        }),
      ),
    ],
    [
      "ProposalResolved: lesson duplicate",
      f(
        base,
        resolve({
          proposalId: asProposalId("prop-lesson"),
          appliedArtifact: {
            kind: "lesson",
            lessonId: asLessonId("lesson-1"),
            tokenCount: 1,
          },
        }),
      ),
    ],
    [
      "ProposalResolved: lesson cap",
      f(
        base,
        resolve({
          proposalId: asProposalId("prop-lesson"),
          appliedArtifact: {
            kind: "lesson",
            lessonId: asLessonId("lesson-new"),
            tokenCount: 1_501,
          },
        }),
      ),
    ],
    [
      "ProposalResolved: lesson override replaces unknown",
      f(
        base,
        resolve({
          proposalId: asProposalId("prop-lesson"),
          appliedArtifact: {
            kind: "lesson",
            lessonId: asLessonId("lesson-new"),
            tokenCount: 1,
            replacesLessonIds: [asLessonId("lesson-x")],
          },
        }),
      ),
    ],
    [
      "ProposalResolved: plan empty content",
      f(
        base,
        resolve({
          proposalId: asProposalId("prop-plan"),
          appliedArtifact: { kind: "plan", editedContent: "" },
        }),
      ),
    ],
    [
      "ProposalResolved: plan empty reason",
      f(
        base,
        resolve({
          proposalId: asProposalId("prop-plan"),
          appliedArtifact: { kind: "plan", editedReason: " " },
        }),
      ),
    ],
    [
      "ProposalResolved: payload mismatch",
      f(
        withProposal(base, asProposalId("prop-pin"), { kind: "lesson" }),
        resolve({
          appliedArtifact: {
            kind: "lesson",
            lessonId: asLessonId("lesson-new"),
            tokenCount: 1,
          },
        }),
      ),
    ],
    // MaskBatchApplied
    [
      "MaskBatchApplied: wrong task",
      f(base, mask([maskTarget({})], { taskId: TASK_0 })),
    ],
    [
      "MaskBatchApplied: duplicate batch",
      f(masked, mask([maskTarget({})], { batchId: asBatchId("batch-1") })),
    ],
    ["MaskBatchApplied: no targets", f(base, mask([]))],
    [
      "MaskBatchApplied: foreign turn",
      f(base, mask([maskTarget({ turnId: TURN_U0 })])),
    ],
    [
      "MaskBatchApplied: unknown turn",
      f(base, mask([maskTarget({ turnId: asTurnId("t-missing") })])),
    ],
    [
      "MaskBatchApplied: user_turn on tool turn",
      f(
        base,
        mask([maskTarget({ targetKind: "user_turn", toolCallId: undefined })]),
      ),
    ],
    [
      "MaskBatchApplied: user_turn with toolCallId",
      f(base, mask([maskTarget({ turnId: TURN_U1, targetKind: "user_turn" })])),
    ],
    [
      "MaskBatchApplied: user_turn empty placeholder",
      f(
        base,
        mask([
          maskTarget({
            turnId: TURN_U1,
            targetKind: "user_turn",
            toolCallId: undefined,
            placeholder: " ",
          }),
        ]),
      ),
    ],
    [
      "MaskBatchApplied: tool_result missing call id",
      f(base, mask([maskTarget({ toolCallId: undefined })])),
    ],
    [
      "MaskBatchApplied: tool_result blank call id",
      f(base, mask([maskTarget({ toolCallId: " " })])),
    ],
    [
      "MaskBatchApplied: tool_result on user turn",
      f(
        base,
        mask([maskTarget({ turnId: TURN_U1, targetKind: "tool_result" })]),
      ),
    ],
    [
      "MaskBatchApplied: tool_result unknown call",
      f(base, mask([maskTarget({ toolCallId: CALL_2 })])),
    ],
    [
      "MaskBatchApplied: invalid targetKind",
      f(base, mask([maskTarget({ targetKind: "bogus" })])),
    ],
    // CompactionRecorded
    ["CompactionRecorded: wrong task", f(base, compact({ taskId: TASK_0 }))],
    [
      "CompactionRecorded: duplicate id",
      f(
        compacted,
        compact({
          compactionId: asCompactionId("comp-1"),
          replacedTurnIds: [TURN_T1],
        }),
      ),
    ],
    [
      "CompactionRecorded: empty summary",
      f(base, compact({ summaryText: "" })),
    ],
    ["CompactionRecorded: no turns", f(base, compact({ replacedTurnIds: [] }))],
    [
      "CompactionRecorded: foreign turn",
      f(base, compact({ replacedTurnIds: [TURN_U0] })),
    ],
    [
      "CompactionRecorded: already compacted",
      f(compacted, compact({ replacedTurnIds: [TURN_T1, TURN_U1] })),
    ],
    [
      "CompactionRecorded: duplicate in event",
      f(base, compact({ replacedTurnIds: [TURN_T1, TURN_T1] })),
    ],
    // SpanRestored
    [
      "SpanRestored: wrong task",
      f(base, {
        type: "SpanRestored",
        restoreId: asRestoreId("r-x"),
        taskId: TASK_0,
        archiveRef: REF_0,
        sourceTaskId: TASK_0,
        turnIds: [TURN_U0],
        content: "x",
      }),
    ],
    [
      "SpanRestored: empty content",
      f(base, {
        type: "SpanRestored",
        restoreId: asRestoreId("r-x"),
        taskId: TASK_1,
        archiveRef: REF_0,
        sourceTaskId: TASK_0,
        turnIds: [TURN_U0],
        content: " ",
      }),
    ],
    // TaskClosed
    ["TaskClosed: invalid actor", f(base, close({ actor: "bogus" }))],
    [
      "TaskClosed: autonomous in human",
      f(human, close({ actor: "model_autonomous" })),
    ],
    ["TaskClosed: not active", f(base, close({ taskId: TASK_0 }))],
    [
      "TaskClosed: unknown task",
      f({ ...noTask, activeTaskId: TASK_2 }, close({ taskId: TASK_2 })),
    ],
    [
      "TaskClosed: duplicate stub",
      f(base, close({ stubId: asStubId("stub-0") })),
    ],
    ["TaskClosed: empty stubLine", f(base, close({ stubLine: "" }))],
    // ConsolidationCommitted
    ["Consolidation: no sources", f(base, consolidate({ sourcePinIds: [] }))],
    ["Consolidation: no merged", f(base, consolidate({ mergedPins: [] }))],
    [
      "Consolidation: unknown source",
      f(base, consolidate({ sourcePinIds: [asPinId("pin-missing")] })),
    ],
    [
      "Consolidation: in-place source",
      f(base, consolidate({ sourcePinIds: [asPinId("pin-inplace")] })),
    ],
    [
      "Consolidation: inactive source",
      f(apply(base, unpin({ pinId: asPinId("pin-human") })), consolidate({})),
    ],
    [
      "Consolidation: duplicate merged id",
      f(
        base,
        consolidate({
          mergedPins: [
            {
              pinId: asPinId("pin-model"),
              kind: "verbatim",
              content: "M",
              provenance: prov(),
              createdTaskId: TASK_1,
              mergedFrom: [asPinId("pin-human")],
            },
          ],
        }),
      ),
    ],
    [
      "Consolidation: empty merged content",
      f(
        base,
        consolidate({
          mergedPins: [
            {
              pinId: asPinId("pin-merged"),
              kind: "verbatim",
              content: "",
              provenance: prov(),
              createdTaskId: TASK_1,
              mergedFrom: [asPinId("pin-human")],
            },
          ],
        }),
      ),
    ],
    [
      "Consolidation: empty mergedFrom",
      f(
        base,
        consolidate({
          mergedPins: [
            {
              pinId: asPinId("pin-merged"),
              kind: "verbatim",
              content: "M",
              provenance: prov(),
              createdTaskId: TASK_1,
              mergedFrom: [],
            },
          ],
        }),
      ),
    ],
    [
      "Consolidation: non-source mergedFrom",
      f(
        base,
        consolidate({
          mergedPins: [
            {
              pinId: asPinId("pin-merged"),
              kind: "verbatim",
              content: "M",
              provenance: prov(),
              createdTaskId: TASK_1,
              mergedFrom: [asPinId("pin-model")],
            },
          ],
        }),
      ),
    ],
    [
      "Consolidation: rollup without range stub",
      f(base, consolidate({ rolledUpStubIds: [asStubId("stub-0")] })),
    ],
    [
      "Consolidation: range stub duplicate",
      f(
        base,
        consolidate({
          rolledUpStubIds: [asStubId("stub-0")],
          rangeStub: {
            stubId: asStubId("stub-0"),
            summaryLine: "R",
            archiveRefs: [REF_0],
          },
        }),
      ),
    ],
    [
      "Consolidation: range stub empty line",
      f(
        base,
        consolidate({
          rolledUpStubIds: [asStubId("stub-0")],
          rangeStub: {
            stubId: asStubId("stub-r"),
            summaryLine: "",
            archiveRefs: [REF_0],
          },
        }),
      ),
    ],
    [
      "Consolidation: unknown rolled stub",
      f(
        base,
        consolidate({
          rolledUpStubIds: [asStubId("stub-missing")],
          rangeStub: {
            stubId: asStubId("stub-r"),
            summaryLine: "R",
            archiveRefs: [],
          },
        }),
      ),
    ],
    [
      "Consolidation: already rolled stub",
      f(
        apply(
          base,
          consolidate({
            rolledUpStubIds: [asStubId("stub-0")],
            rangeStub: {
              stubId: asStubId("stub-r"),
              summaryLine: "R",
              archiveRefs: [REF_0],
            },
          }),
        ),
        consolidate({
          sourcePinIds: [asPinId("pin-model")],
          mergedPins: [
            {
              pinId: asPinId("pin-merged-2"),
              kind: "verbatim",
              content: "M",
              provenance: prov(),
              createdTaskId: TASK_1,
              mergedFrom: [asPinId("pin-model")],
            },
          ],
          rolledUpStubIds: [asStubId("stub-0")],
          rangeStub: {
            stubId: asStubId("stub-r2"),
            summaryLine: "R",
            archiveRefs: [REF_0],
          },
        }),
      ),
    ],
    [
      "Consolidation: missing archive ref",
      f(
        base,
        consolidate({
          rolledUpStubIds: [asStubId("stub-0")],
          rangeStub: {
            stubId: asStubId("stub-r"),
            summaryLine: "R",
            archiveRefs: [REF_1],
          },
        }),
      ),
    ],
    // HandoffIngested
    [
      "Handoff: duplicate stub",
      f(
        base,
        handoff({
          stub: {
            stubId: asStubId("stub-0"),
            summaryLine: "H",
            archiveRefs: [],
          },
        }),
      ),
    ],
    [
      "Handoff: empty summary",
      f(
        base,
        handoff({
          stub: {
            stubId: asStubId("stub-h"),
            summaryLine: " ",
            archiveRefs: [],
          },
        }),
      ),
    ],
    [
      "Handoff: duplicate proposal",
      f(
        base,
        handoff({
          proposals: [
            {
              proposalId: asProposalId("prop-pin"),
              payload: { kind: "pin", pinKind: "verbatim", content: "x" },
              provenance: prov(),
            },
          ],
        }),
      ),
    ],
    [
      "Handoff: invalid proposal payload",
      f(
        base,
        handoff({
          proposals: [
            {
              proposalId: asProposalId("prop-h"),
              payload: { kind: "plan", content: "x", reason: "" },
              provenance: prov(),
            },
          ],
        }),
      ),
    ],
    // BudgetUpdated / PolicyUpdated
    [
      "BudgetUpdated: invalid",
      f(
        base,
        bad({
          type: "BudgetUpdated",
          budget: { ...DEFAULT_BUDGET_CONFIG, zone4NudgeThreshold: -2 },
        }),
      ),
    ],
    ["PolicyUpdated: empty", f(base, { type: "PolicyUpdated" })],
    [
      "PolicyUpdated: invalid controllerMode",
      f(base, bad({ type: "PolicyUpdated", controllerMode: "bogus" })),
    ],
    // Corrupt-state guards
    [
      "PinSuperseded: corrupt in-place pin",
      f(
        withPin(base, asPinId("pin-model"), {
          placement: "in-place",
          createdTaskId: TASK_0,
        }),
        supersede({ createdTaskId: TASK_0 }),
      ),
    ],
  ];
}

export function describeError(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof Error) {
      return `${error.constructor.name}: ${error.message}`;
    }
    return `non-error: ${String(error)}`;
  }
  return "no error";
}

// ---------------------------------------------------------------------------
// isValidStateSnapshot verdicts: [case name, mutate(snapshotJson)]
// ---------------------------------------------------------------------------

type Json = Record<string, unknown>;
type SnapshotCase = readonly [string, (snap: Json) => unknown];

const st = (snap: Json): Json => snap.state as Json;
const entries = (snap: Json, key: string): [string, Json][] =>
  st(snap)[key] as [string, Json][];
const firstEntry = (snap: Json, key: string): Json => {
  const entry = entries(snap, key)[0];
  if (entry === undefined) throw new Error(`no ${key} entries`);
  return entry[1];
};
const entryOf = (snap: Json, key: string, id: string): Json => {
  const entry = entries(snap, key).find(([k]) => k === id);
  if (entry === undefined) throw new Error(`no ${key} entry ${id}`);
  return entry[1];
};
const item = (snap: Json, key: string): Json =>
  (st(snap)[key] as Json[])[0] as Json;

export function snapshotCases(): SnapshotCase[] {
  return [
    ["valid", () => {}],
    [
      "not an object",
      (s) => {
        s.__replace__ = null;
      },
    ],
    [
      "array",
      (s) => {
        s.__replace__ = [];
      },
    ],
    [
      "snapshotVersion",
      (s) => {
        s.snapshotVersion = 2;
      },
    ],
    [
      "schemaVersion",
      (s) => {
        s.schemaVersion = 2;
      },
    ],
    [
      "sessionId empty",
      (s) => {
        s.sessionId = " ";
      },
    ],
    [
      "seq zero",
      (s) => {
        s.seq = 0;
      },
    ],
    [
      "seq fractional",
      (s) => {
        s.seq = 1.5;
      },
    ],
    [
      "anchorEventId",
      (s) => {
        s.anchorEventId = "";
      },
    ],
    [
      "createdAt infinite",
      (s) => {
        s.createdAt = Number.POSITIVE_INFINITY;
      },
    ],
    [
      "createdAt string",
      (s) => {
        s.createdAt = "1";
      },
    ],
    [
      "state missing",
      (s) => {
        s.state = undefined;
      },
    ],
    [
      "state array",
      (s) => {
        s.state = [];
      },
    ],
    [
      "opened false",
      (s) => {
        st(s).opened = false;
      },
    ],
    [
      "state sessionId",
      (s) => {
        st(s).sessionId = "other";
      },
    ],
    [
      "state lastSeq",
      (s) => {
        st(s).lastSeq = 1;
      },
    ],
    [
      "state lastEventId",
      (s) => {
        st(s).lastEventId = "ev-x";
      },
    ],
    [
      "approvalMode",
      (s) => {
        st(s).approvalMode = "loose";
      },
    ],
    [
      "coldCacheMode",
      (s) => {
        st(s).coldCacheMode = "x";
      },
    ],
    [
      "controllerMode invalid",
      (s) => {
        st(s).controllerMode = "bogus";
      },
    ],
    [
      "controllerMode legacy omitted",
      (s) => {
        delete st(s).controllerMode;
      },
    ],
    [
      "planHistory not array",
      (s) => {
        st(s).planHistory = {};
      },
    ],
    [
      "plan revision",
      (s) => {
        item(s, "planHistory").revision = 0;
      },
    ],
    [
      "plan content",
      (s) => {
        item(s, "planHistory").content = " ";
      },
    ],
    [
      "plan content type",
      (s) => {
        item(s, "planHistory").content = 3;
      },
    ],
    [
      "plan reason",
      (s) => {
        item(s, "planHistory").reason = "";
      },
    ],
    [
      "plan sourceTaskId",
      (s) => {
        item(s, "planHistory").sourceTaskId = "";
      },
    ],
    [
      "plan epistemicStatus",
      (s) => {
        item(s, "planHistory").epistemicStatus = "derived";
      },
    ],
    [
      "plan updatedAt",
      (s) => {
        item(s, "planHistory").updatedAt = "x";
      },
    ],
    [
      "plan updatedSeq",
      (s) => {
        item(s, "planHistory").updatedSeq = 0;
      },
    ],
    [
      "plan not object",
      (s) => {
        (st(s).planHistory as unknown[])[0] = "plan";
      },
    ],
    [
      "taskOrder",
      (s) => {
        st(s).taskOrder = [""];
      },
    ],
    [
      "maskBatches not array",
      (s) => {
        st(s).maskBatches = null;
      },
    ],
    [
      "mask not object",
      (s) => {
        (st(s).maskBatches as unknown[])[0] = 1;
      },
    ],
    [
      "mask batchId",
      (s) => {
        item(s, "maskBatches").batchId = "";
      },
    ],
    [
      "mask taskId",
      (s) => {
        item(s, "maskBatches").taskId = "";
      },
    ],
    [
      "mask targets empty",
      (s) => {
        item(s, "maskBatches").targets = [];
      },
    ],
    [
      "mask targets not array",
      (s) => {
        item(s, "maskBatches").targets = {};
      },
    ],
    [
      "mask createdAt",
      (s) => {
        item(s, "maskBatches").createdAt = null;
      },
    ],
    [
      "mask createdSeq",
      (s) => {
        item(s, "maskBatches").createdSeq = -1;
      },
    ],
    [
      "mask target not object",
      (s) => {
        (item(s, "maskBatches").targets as unknown[])[0] = "t";
      },
    ],
    [
      "mask target turnId",
      (s) => {
        ((item(s, "maskBatches").targets as Json[])[0] as Json).turnId = "";
      },
    ],
    [
      "mask target archiveRef",
      (s) => {
        ((item(s, "maskBatches").targets as Json[])[0] as Json).archiveRef = "";
      },
    ],
    [
      "mask target placeholder",
      (s) => {
        ((item(s, "maskBatches").targets as Json[])[0] as Json).placeholder = 1;
      },
    ],
    [
      "mask target originalTokens",
      (s) => {
        ((item(s, "maskBatches").targets as Json[])[0] as Json).originalTokens =
          "1";
      },
    ],
    [
      "mask target reclaimedTokens",
      (s) => {
        (
          (item(s, "maskBatches").targets as Json[])[0] as Json
        ).reclaimedTokens = undefined;
      },
    ],
    [
      "mask tool target without call",
      (s) => {
        delete ((item(s, "maskBatches").targets as Json[])[0] as Json)
          .toolCallId;
      },
    ],
    [
      "mask tool target explicit kind",
      (s) => {
        ((item(s, "maskBatches").targets as Json[])[0] as Json).targetKind =
          "tool_result";
      },
    ],
    [
      "mask user target with call",
      (s) => {
        ((item(s, "maskBatches").targets as Json[])[1] as Json).toolCallId =
          "c";
      },
    ],
    [
      "mask target bogus kind",
      (s) => {
        ((item(s, "maskBatches").targets as Json[])[0] as Json).targetKind =
          "bogus";
      },
    ],
    [
      "compactions not array",
      (s) => {
        st(s).compactions = "x";
      },
    ],
    [
      "compaction not object",
      (s) => {
        (st(s).compactions as unknown[])[0] = [];
      },
    ],
    [
      "compaction id",
      (s) => {
        item(s, "compactions").compactionId = "";
      },
    ],
    [
      "compaction taskId",
      (s) => {
        item(s, "compactions").taskId = 1;
      },
    ],
    [
      "compaction replaced empty",
      (s) => {
        item(s, "compactions").replacedTurnIds = [];
      },
    ],
    [
      "compaction replaced invalid",
      (s) => {
        item(s, "compactions").replacedTurnIds = [""];
      },
    ],
    [
      "compaction summary",
      (s) => {
        item(s, "compactions").summaryText = " ";
      },
    ],
    [
      "compaction epistemic",
      (s) => {
        item(s, "compactions").epistemicStatus = "authoritative";
      },
    ],
    [
      "compaction provenance",
      (s) => {
        item(s, "compactions").provenanceTurnIds = "t";
      },
    ],
    [
      "compaction createdAt",
      (s) => {
        item(s, "compactions").createdAt = "t";
      },
    ],
    [
      "compaction createdSeq",
      (s) => {
        item(s, "compactions").createdSeq = 0;
      },
    ],
    [
      "restoredSpans not array",
      (s) => {
        st(s).restoredSpans = undefined;
      },
    ],
    [
      "restored not object",
      (s) => {
        (st(s).restoredSpans as unknown[])[0] = null;
      },
    ],
    [
      "restored restoreId",
      (s) => {
        item(s, "restoredSpans").restoreId = "";
      },
    ],
    [
      "restored taskId",
      (s) => {
        item(s, "restoredSpans").taskId = "";
      },
    ],
    [
      "restored archiveRef",
      (s) => {
        item(s, "restoredSpans").archiveRef = "";
      },
    ],
    [
      "restored sourceTaskId",
      (s) => {
        item(s, "restoredSpans").sourceTaskId = "";
      },
    ],
    [
      "restored turnIds",
      (s) => {
        item(s, "restoredSpans").turnIds = [3];
      },
    ],
    [
      "restored content",
      (s) => {
        item(s, "restoredSpans").content = "";
      },
    ],
    [
      "restored createdAt",
      (s) => {
        item(s, "restoredSpans").createdAt = undefined;
      },
    ],
    [
      "restored createdSeq",
      (s) => {
        item(s, "restoredSpans").createdSeq = 2.5;
      },
    ],
    [
      "tasks not array",
      (s) => {
        st(s).tasks = {};
      },
    ],
    [
      "tasks entry not tuple",
      (s) => {
        (st(s).tasks as unknown[])[0] = { k: 1 };
      },
    ],
    [
      "tasks entry length",
      (s) => {
        const e = entries(s, "tasks")[0] as unknown[];
        e.push("extra");
      },
    ],
    [
      "tasks entry key",
      (s) => {
        const e = entries(s, "tasks")[0] as unknown[];
        e[0] = "";
      },
    ],
    [
      "tasks entry value",
      (s) => {
        const e = entries(s, "tasks")[0] as unknown[];
        e[1] = "v";
      },
    ],
    [
      "tasks duplicate key",
      (s) => {
        const t = entries(s, "tasks");
        t.push(t[0] as [string, Json]);
      },
    ],
    [
      "task id mismatch",
      (s) => {
        firstEntry(s, "tasks").taskId = "other";
      },
    ],
    [
      "task status",
      (s) => {
        firstEntry(s, "tasks").status = "open";
      },
    ],
    [
      "task startedAt",
      (s) => {
        firstEntry(s, "tasks").startedAt = "x";
      },
    ],
    [
      "task startedSeq",
      (s) => {
        firstEntry(s, "tasks").startedSeq = 0;
      },
    ],
    [
      "task turnIds",
      (s) => {
        firstEntry(s, "tasks").turnIds = [""];
      },
    ],
    [
      "turn taskId",
      (s) => {
        firstEntry(s, "turns").taskId = "";
      },
    ],
    [
      "turn seq",
      (s) => {
        firstEntry(s, "turns").seq = 0;
      },
    ],
    [
      "turn group not object",
      (s) => {
        firstEntry(s, "turns").turnGroup = [];
      },
    ],
    [
      "turn group id mismatch",
      (s) => {
        (firstEntry(s, "turns").turnGroup as Json).turnId = "other";
      },
    ],
    [
      "turn group timestamp",
      (s) => {
        (firstEntry(s, "turns").turnGroup as Json).timestamp = "x";
      },
    ],
    [
      "turn user content not array",
      (s) => {
        (firstEntry(s, "turns").turnGroup as Json).content = "x";
      },
    ],
    [
      "turn user content block kind",
      (s) => {
        (firstEntry(s, "turns").turnGroup as Json).content = [
          { kind: "image", text: "x" },
        ];
      },
    ],
    [
      "turn user content block text",
      (s) => {
        (firstEntry(s, "turns").turnGroup as Json).content = [
          { kind: "text", text: 1 },
        ];
      },
    ],
    [
      "turn user content empty",
      (s) => {
        (firstEntry(s, "turns").turnGroup as Json).content = [];
      },
    ],
    [
      "turn unknown kind",
      (s) => {
        (firstEntry(s, "turns").turnGroup as Json).kind = "system_turn";
      },
    ],
    [
      "turn assistant content",
      (s) => {
        (entryOf(s, "turns", "turn-a1").turnGroup as Json).content = [null];
      },
    ],
    [
      "turn tool preamble invalid",
      (s) => {
        (entryOf(s, "turns", "turn-t1").turnGroup as Json).assistantPreamble = [
          { kind: "x" },
        ];
      },
    ],
    [
      "turn tool preamble omitted",
      (s) => {
        delete (entryOf(s, "turns", "turn-t1").turnGroup as Json)
          .assistantPreamble;
      },
    ],
    [
      "turn toolUses not array",
      (s) => {
        (entryOf(s, "turns", "turn-t1").turnGroup as Json).toolUses = {};
      },
    ],
    [
      "turn toolResults not array",
      (s) => {
        (entryOf(s, "turns", "turn-t1").turnGroup as Json).toolResults = null;
      },
    ],
    [
      "turn tool use name",
      (s) => {
        (
          (
            (entryOf(s, "turns", "turn-t1").turnGroup as Json)
              .toolUses as Json[]
          )[0] as Json
        ).name = "";
      },
    ],
    [
      "turn tool use kind",
      (s) => {
        (
          (
            (entryOf(s, "turns", "turn-t1").turnGroup as Json)
              .toolUses as Json[]
          )[0] as Json
        ).kind = "x";
      },
    ],
    [
      "turn tool result content",
      (s) => {
        (
          (
            (entryOf(s, "turns", "turn-t1").turnGroup as Json)
              .toolResults as Json[]
          )[0] as Json
        ).content = 1;
      },
    ],
    [
      "turn tool result call id",
      (s) => {
        (
          (
            (entryOf(s, "turns", "turn-t1").turnGroup as Json)
              .toolResults as Json[]
          )[0] as Json
        ).toolCallId = "call-x";
      },
    ],
    [
      "turn tool uses empty",
      (s) => {
        (entryOf(s, "turns", "turn-t1").turnGroup as Json).toolUses = [];
      },
    ],
    [
      "pin id mismatch",
      (s) => {
        firstEntry(s, "pins").pinId = "x";
      },
    ],
    [
      "pin kind",
      (s) => {
        firstEntry(s, "pins").kind = "x";
      },
    ],
    [
      "pin status",
      (s) => {
        firstEntry(s, "pins").status = "x";
      },
    ],
    [
      "pin placement",
      (s) => {
        firstEntry(s, "pins").placement = "x";
      },
    ],
    [
      "pin content",
      (s) => {
        firstEntry(s, "pins").content = "";
      },
    ],
    [
      "pin epistemic",
      (s) => {
        firstEntry(s, "pins").epistemicStatus = "derived";
      },
    ],
    [
      "pin authority",
      (s) => {
        firstEntry(s, "pins").authority = "robot";
      },
    ],
    [
      "pin provenance",
      (s) => {
        firstEntry(s, "pins").provenance = null;
      },
    ],
    [
      "pin provenance task",
      (s) => {
        (firstEntry(s, "pins").provenance as Json).sourceTaskId = "";
      },
    ],
    [
      "pin createdTaskId",
      (s) => {
        firstEntry(s, "pins").createdTaskId = "";
      },
    ],
    [
      "pin createdAt",
      (s) => {
        firstEntry(s, "pins").createdAt = null;
      },
    ],
    [
      "pin createdSeq",
      (s) => {
        firstEntry(s, "pins").createdSeq = 0;
      },
    ],
    [
      "lesson id mismatch",
      (s) => {
        firstEntry(s, "lessons").lessonId = "x";
      },
    ],
    [
      "lesson content",
      (s) => {
        firstEntry(s, "lessons").content = "";
      },
    ],
    [
      "lesson tokenCount negative",
      (s) => {
        firstEntry(s, "lessons").tokenCount = -1;
      },
    ],
    [
      "lesson tokenCount type",
      (s) => {
        firstEntry(s, "lessons").tokenCount = "1";
      },
    ],
    [
      "lesson status",
      (s) => {
        firstEntry(s, "lessons").status = "x";
      },
    ],
    [
      "lesson epistemic",
      (s) => {
        firstEntry(s, "lessons").epistemicStatus = "derived";
      },
    ],
    [
      "lesson authority",
      (s) => {
        firstEntry(s, "lessons").authority = 1;
      },
    ],
    [
      "lesson sourceTaskId",
      (s) => {
        firstEntry(s, "lessons").sourceTaskId = "";
      },
    ],
    [
      "lesson createdAt",
      (s) => {
        firstEntry(s, "lessons").createdAt = "x";
      },
    ],
    [
      "lesson createdSeq",
      (s) => {
        firstEntry(s, "lessons").createdSeq = 0;
      },
    ],
    [
      "stub id mismatch",
      (s) => {
        firstEntry(s, "stubs").stubId = "x";
      },
    ],
    [
      "stub outcome",
      (s) => {
        firstEntry(s, "stubs").outcome = "x";
      },
    ],
    [
      "stub summary",
      (s) => {
        firstEntry(s, "stubs").summaryLine = "";
      },
    ],
    [
      "stub archiveRefs",
      (s) => {
        firstEntry(s, "stubs").archiveRefs = [""];
      },
    ],
    [
      "stub status",
      (s) => {
        firstEntry(s, "stubs").status = "x";
      },
    ],
    [
      "stub authority",
      (s) => {
        firstEntry(s, "stubs").authority = "x";
      },
    ],
    [
      "stub createdAt",
      (s) => {
        firstEntry(s, "stubs").createdAt = "x";
      },
    ],
    [
      "stub createdSeq",
      (s) => {
        firstEntry(s, "stubs").createdSeq = 0;
      },
    ],
    [
      "proposal id mismatch",
      (s) => {
        firstEntry(s, "proposals").proposalId = "x";
      },
    ],
    [
      "proposal kind",
      (s) => {
        firstEntry(s, "proposals").kind = "x";
      },
    ],
    [
      "proposal status",
      (s) => {
        firstEntry(s, "proposals").status = "x";
      },
    ],
    [
      "proposal epistemic",
      (s) => {
        firstEntry(s, "proposals").epistemicStatus = "authoritative";
      },
    ],
    [
      "proposal payload",
      (s) => {
        firstEntry(s, "proposals").payload = null;
      },
    ],
    [
      "proposal payload kind mismatch",
      (s) => {
        (firstEntry(s, "proposals").payload as Json).kind = "plan";
      },
    ],
    [
      "proposal pin payload pinKind",
      (s) => {
        (entryOf(s, "proposals", "prop-pin").payload as Json).pinKind = "x";
      },
    ],
    [
      "proposal pin payload content",
      (s) => {
        (entryOf(s, "proposals", "prop-pin").payload as Json).content = " ";
      },
    ],
    [
      "proposal lesson payload content",
      (s) => {
        (entryOf(s, "proposals", "prop-lesson").payload as Json).content = "";
      },
    ],
    [
      "proposal lesson payload replaces",
      (s) => {
        (
          entryOf(s, "proposals", "prop-lesson").payload as Json
        ).replacesLessonIds = [""];
      },
    ],
    [
      "proposal lesson payload replaces omitted",
      (s) => {
        delete (entryOf(s, "proposals", "prop-lesson").payload as Json)
          .replacesLessonIds;
      },
    ],
    [
      "proposal plan payload content",
      (s) => {
        (entryOf(s, "proposals", "prop-plan").payload as Json).content = "";
      },
    ],
    [
      "proposal plan payload reason",
      (s) => {
        (entryOf(s, "proposals", "prop-plan").payload as Json).reason = "";
      },
    ],
    [
      "proposal provenance",
      (s) => {
        firstEntry(s, "proposals").provenance = [];
      },
    ],
    [
      "proposal provenance task",
      (s) => {
        (firstEntry(s, "proposals").provenance as Json).sourceTaskId = 1;
      },
    ],
    [
      "proposal createdTaskId",
      (s) => {
        firstEntry(s, "proposals").createdTaskId = "";
      },
    ],
    [
      "proposal createdAt",
      (s) => {
        firstEntry(s, "proposals").createdAt = "x";
      },
    ],
    [
      "proposal createdSeq",
      (s) => {
        firstEntry(s, "proposals").createdSeq = 0;
      },
    ],
    [
      "activeTaskId empty",
      (s) => {
        st(s).activeTaskId = "";
      },
    ],
    [
      "activeTaskId unknown",
      (s) => {
        st(s).activeTaskId = "task-missing";
      },
    ],
    [
      "activeTaskId closed task",
      (s) => {
        st(s).activeTaskId = "task-0";
      },
    ],
    [
      "activeTaskId null",
      (s) => {
        st(s).activeTaskId = null;
      },
    ],
    [
      "livingPlan invalid",
      (s) => {
        (st(s).livingPlan as Json).revision = "1";
      },
    ],
    [
      "livingPlan null",
      (s) => {
        st(s).livingPlan = null;
      },
    ],
    [
      "lastRequestAt",
      (s) => {
        st(s).lastRequestAt = "x";
      },
    ],
    [
      "lastRequestAt null",
      (s) => {
        st(s).lastRequestAt = null;
      },
    ],
    [
      "lastPrefixFingerprint",
      (s) => {
        st(s).lastPrefixFingerprint = 5;
      },
    ],
    [
      "lastPrefixFingerprint null",
      (s) => {
        st(s).lastPrefixFingerprint = null;
      },
    ],
    [
      "lastModelId",
      (s) => {
        st(s).lastModelId = 5;
      },
    ],
    [
      "lastModelId null",
      (s) => {
        st(s).lastModelId = null;
      },
    ],
    [
      "budget invalid",
      (s) => {
        (st(s).budget as Json).outputReserve = -1;
      },
    ],
    [
      "budget missing",
      (s) => {
        st(s).budget = undefined;
      },
    ],
  ];
}

/**
 * Applies a snapshot case to a fresh JSON copy of `snapshot` and returns the verdicts
 * of `isValidStateSnapshot` (without and with the expected session id).
 */
export function snapshotVerdict(
  snapshot: SessionStateSnapshot,
  mutate: (snap: Json) => unknown,
): string {
  const copy = JSON.parse(JSON.stringify(snapshot)) as Json;
  mutate(copy);
  const value = "__replace__" in copy ? copy.__replace__ : copy;
  const plain = isValidStateSnapshot(value);
  const matching = isValidStateSnapshot(value, SESSION);
  const other = isValidStateSnapshot(value, asSessionId("other-sess"));
  return `${plain}/${matching}/${other}`;
}

export function snapshotErrorCases(): FoldCase[] {
  const opened = apply(createInitialState(), openBody());
  return [
    [
      "createStateSnapshot: unopened",
      () => createStateSnapshot(createInitialState(), 0),
    ],
    [
      "createStateSnapshot: non-finite createdAt",
      () => createStateSnapshot(opened, Number.NaN),
    ],
    [
      "createStateSnapshot: no lastEventId",
      () => createStateSnapshot({ ...opened, lastEventId: null }, 0),
    ],
    [
      "restoreStateFromSnapshot: invalid",
      () =>
        restoreStateFromSnapshot(
          bad({ ...createStateSnapshot(opened, 0), seq: 9 }),
        ),
    ],
  ];
}
