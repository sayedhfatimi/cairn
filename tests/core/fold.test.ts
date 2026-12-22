import { describe, expect, test } from "bun:test";
import { DEFAULT_BUDGET_CONFIG } from "../../src/core/domain/budget.js";
import {
  EventSequenceError,
  InvariantViolationError,
  LessonCapExceededError,
} from "../../src/core/domain/errors.js";
import type { CanonicalEvent } from "../../src/core/domain/events.js";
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
} from "../../src/core/domain/ids.js";
import {
  createInitialState,
  fold,
  foldAll,
} from "../../src/core/domain/state.js";
import { CAIRN_SCHEMA_VERSION } from "../../src/core/domain/types.js";

const SESSION = asSessionId("sess-1");
const TASK_1 = asTaskId("task-1");
const TASK_2 = asTaskId("task-2");

function openEvent(
  overrides?: Partial<Extract<CanonicalEvent, { type: "SessionOpened" }>>,
): Extract<CanonicalEvent, { type: "SessionOpened" }> {
  return {
    eventId: asEventId("ev-1"),
    seq: 1,
    timestamp: 1_000,
    schemaVersion: CAIRN_SCHEMA_VERSION,
    type: "SessionOpened",
    sessionId: SESSION,
    approvalMode: "strict",
    coldCacheMode: "advisory",
    budget: DEFAULT_BUDGET_CONFIG,
    ...overrides,
  };
}

describe("CanonicalSessionState fold() & event sequence invariants", () => {
  test("requires SessionOpened at seq 1 and rejects out-of-order sequences", () => {
    const empty = createInitialState();

    expect(() =>
      fold(empty, {
        eventId: asEventId("ev-1"),
        seq: 1,
        timestamp: 1_000,
        schemaVersion: 1,
        type: "TaskStarted",
        taskId: TASK_1,
      }),
    ).toThrow(InvariantViolationError);

    expect(() => fold(empty, openEvent({ seq: 2 }))).toThrow(
      EventSequenceError,
    );

    const opened = fold(empty, openEvent());
    expect(opened.opened).toBe(true);
    expect(opened.lastSeq).toBe(1);

    expect(() =>
      fold(opened, {
        eventId: asEventId("ev-3"),
        seq: 3,
        timestamp: 2_000,
        schemaVersion: 1,
        type: "TaskStarted",
        taskId: TASK_1,
      }),
    ).toThrow(EventSequenceError);
  });

  test("enforces strictly one active task at a time and validates AtomicTurnGroup on TurnRecorded", () => {
    const s1 = foldAll([
      openEvent(),
      {
        eventId: asEventId("ev-2"),
        seq: 2,
        timestamp: 2_000,
        schemaVersion: 1,
        type: "TaskStarted",
        taskId: TASK_1,
        title: "Build adapter 1",
      },
    ]);

    expect(s1.activeTaskId).toBe(TASK_1);

    // Starting a second task before closing TASK_1 must throw
    expect(() =>
      fold(s1, {
        eventId: asEventId("ev-3"),
        seq: 3,
        timestamp: 3_000,
        schemaVersion: 1,
        type: "TaskStarted",
        taskId: TASK_2,
      }),
    ).toThrow(InvariantViolationError);

    // Orphaned tool_use inside TurnRecorded must throw
    expect(() =>
      fold(s1, {
        eventId: asEventId("ev-3"),
        seq: 3,
        timestamp: 3_000,
        schemaVersion: 1,
        type: "TurnRecorded",
        taskId: TASK_1,
        turnGroup: {
          kind: "tool_exchange",
          turnId: asTurnId("turn-bad"),
          toolUses: [
            {
              kind: "tool_use",
              toolCallId: asToolCallId("c1"),
              name: "read",
              input: {},
            },
          ],
          toolResults: [],
          timestamp: 3_000,
        },
      }),
    ).toThrow(InvariantViolationError);
  });

  test("handles PlanUpdated versioning and preserves revision history", () => {
    const state = foldAll([
      openEvent(),
      {
        eventId: asEventId("ev-2"),
        seq: 2,
        timestamp: 2_000,
        schemaVersion: 1,
        type: "TaskStarted",
        taskId: TASK_1,
      },
      {
        eventId: asEventId("ev-3"),
        seq: 3,
        timestamp: 3_000,
        schemaVersion: 1,
        type: "PlanUpdated",
        content: "Plan v1: implement adapter A",
        reason: "Initial plan",
        sourceTaskId: TASK_1,
      },
      {
        eventId: asEventId("ev-4"),
        seq: 4,
        timestamp: 4_000,
        schemaVersion: 1,
        type: "PlanUpdated",
        content: "Plan v2: switch retry to exponential backoff",
        reason: "Rate-limit finding in Task 1",
        sourceTaskId: TASK_1,
      },
    ]);

    expect(state.livingPlan?.revision).toBe(2);
    expect(state.livingPlan?.content).toBe(
      "Plan v2: switch retry to exponential backoff",
    );
    expect(state.livingPlan?.epistemicStatus).toBe("authoritative");
    expect(state.planHistory).toHaveLength(2);
    expect(state.planHistory[0]?.revision).toBe(1);
  });

  test("handles Pin lifecycle: in-place promotion at TaskClosed, Zone 3 supersede vs in-place supersede, and unpin", () => {
    const pin1 = asPinId("pin-1");
    const pin2 = asPinId("pin-2");
    const pin3 = asPinId("pin-3");
    const pin4 = asPinId("pin-4");

    const state = foldAll([
      openEvent(),
      {
        eventId: asEventId("ev-2"),
        seq: 2,
        timestamp: 2_000,
        schemaVersion: 1,
        type: "TaskStarted",
        taskId: TASK_1,
      },
      // Mid-task pin in Task 1 starts in-place
      {
        eventId: asEventId("ev-3"),
        seq: 3,
        timestamp: 3_000,
        schemaVersion: 1,
        type: "PinCreated",
        pinId: pin1,
        kind: "verbatim",
        content: "Use snake_case for wire payloads",
        placement: "in-place",
        provenance: { sourceTaskId: TASK_1, sourceTurnId: asTurnId("turn-1") },
        createdTaskId: TASK_1,
      },
      // Another mid-task pin in Task 1 superseded BEFORE TaskClosed stays in-place
      {
        eventId: asEventId("ev-4"),
        seq: 4,
        timestamp: 4_000,
        schemaVersion: 1,
        type: "PinCreated",
        pinId: pin2,
        kind: "distilled",
        content: "Timeout is 5s",
        placement: "in-place",
        provenance: { sourceTaskId: TASK_1 },
        createdTaskId: TASK_1,
      },
      {
        eventId: asEventId("ev-5"),
        seq: 5,
        timestamp: 5_000,
        schemaVersion: 1,
        type: "PinSuperseded",
        oldPinId: pin2,
        newPinId: pin3,
        newPinKind: "distilled",
        newContent: "Timeout is 15s",
        provenance: { sourceTaskId: TASK_1 },
        createdTaskId: TASK_1,
      },
    ]);

    // pin3 replaced an in-place pin -> stays in-place (zero Zone 3 cache miss)
    expect(state.pins.get(pin2)?.status).toBe("superseded");
    expect(state.pins.get(pin2)?.supersededBy).toBe(pin3);
    expect(state.pins.get(pin3)?.placement).toBe("in-place");
    expect(state.pins.get(pin3)?.supersedes).toBe(pin2);

    // Close Task 1 -> promotes active in-place pins (pin1, pin3) into consolidated Zone 3
    const closed = fold(state, {
      eventId: asEventId("ev-6"),
      seq: 6,
      timestamp: 6_000,
      schemaVersion: 1,
      type: "TaskClosed",
      taskId: TASK_1,
      outcome: "completed",
      stubId: asStubId("stub-1"),
      stubLine: "Task 1 completed: adapter 1 implemented",
      archiveRef: makeArchiveRef(SESSION, TASK_1),
    });

    expect(closed.activeTaskId).toBeNull();
    expect(closed.pins.get(pin1)?.placement).toBe("consolidated");
    expect(closed.pins.get(pin3)?.placement).toBe("consolidated");
    expect(closed.pins.get(pin2)?.status).toBe("superseded");
    expect(closed.stubs.get(asStubId("stub-1"))?.outcome).toBe("completed");

    // Start Task 2 and supersede pin1 (already in Zone 3) -> replacement goes straight to Zone 3
    const afterZone3Supersede = foldAll(
      [
        {
          eventId: asEventId("ev-7"),
          seq: 7,
          timestamp: 7_000,
          schemaVersion: 1,
          type: "TaskStarted",
          taskId: TASK_2,
        },
        {
          eventId: asEventId("ev-8"),
          seq: 8,
          timestamp: 8_000,
          schemaVersion: 1,
          type: "PinSuperseded",
          oldPinId: pin1,
          newPinId: pin4,
          newPinKind: "verbatim",
          newContent: "Use camelCase for wire payloads",
          provenance: { sourceTaskId: TASK_2 },
          createdTaskId: TASK_2,
        },
        {
          eventId: asEventId("ev-9"),
          seq: 9,
          timestamp: 9_000,
          schemaVersion: 1,
          type: "PinUnpinned",
          pinId: pin3,
        },
      ],
      closed,
    );

    expect(afterZone3Supersede.pins.get(pin1)?.status).toBe("superseded");
    expect(afterZone3Supersede.pins.get(pin4)?.placement).toBe("consolidated");
    expect(afterZone3Supersede.pins.get(pin4)?.status).toBe("active");
    expect(afterZone3Supersede.pins.get(pin3)?.status).toBe("unpinned");
  });

  test("never promotes proposals silently and applies authoritative artifact only on ProposalResolved(approved)", () => {
    const propPin = asProposalId("prop-1");
    const propLesson = asProposalId("prop-2");
    const propPlan = asProposalId("prop-3");

    const sWithProposals = foldAll([
      openEvent({ approvalMode: "provisional" }),
      {
        eventId: asEventId("ev-2"),
        seq: 2,
        timestamp: 2_000,
        schemaVersion: 1,
        type: "TaskStarted",
        taskId: TASK_1,
      },
      {
        eventId: asEventId("ev-3"),
        seq: 3,
        timestamp: 3_000,
        schemaVersion: 1,
        type: "ProposalCreated",
        proposalId: propPin,
        payload: {
          kind: "pin",
          pinKind: "distilled",
          content: "Always paginate with cursor",
        },
        provenance: { sourceTaskId: TASK_1 },
        createdTaskId: TASK_1,
      },
      {
        eventId: asEventId("ev-4"),
        seq: 4,
        timestamp: 4_000,
        schemaVersion: 1,
        type: "ProposalCreated",
        proposalId: propLesson,
        payload: {
          kind: "lesson",
          content: "Mock server returns 429 without Retry-After",
        },
        provenance: { sourceTaskId: TASK_1 },
        createdTaskId: TASK_1,
      },
      {
        eventId: asEventId("ev-5"),
        seq: 5,
        timestamp: 5_000,
        schemaVersion: 1,
        type: "ProposalCreated",
        proposalId: propPlan,
        payload: {
          kind: "plan",
          content: "Updated plan",
          reason: "New constraint",
        },
        provenance: { sourceTaskId: TASK_1 },
        createdTaskId: TASK_1,
      },
    ]);

    // Even in provisional mode, ZERO authoritative artifacts exist before approval
    expect(sWithProposals.pins.size).toBe(0);
    expect(sWithProposals.lessons.size).toBe(0);
    expect(sWithProposals.livingPlan).toBeNull();
    expect(sWithProposals.proposals.get(propPin)?.epistemicStatus).toBe(
      "derived",
    );

    const resolved = foldAll(
      [
        {
          eventId: asEventId("ev-6"),
          seq: 6,
          timestamp: 6_000,
          schemaVersion: 1,
          type: "ProposalResolved",
          proposalId: propPin,
          decision: "approved",
          appliedArtifact: {
            kind: "pin",
            pinId: asPinId("pin-approved"),
            placement: "in-place",
          },
        },
        {
          eventId: asEventId("ev-7"),
          seq: 7,
          timestamp: 7_000,
          schemaVersion: 1,
          type: "ProposalResolved",
          proposalId: propLesson,
          decision: "rejected",
        },
        {
          eventId: asEventId("ev-8"),
          seq: 8,
          timestamp: 8_000,
          schemaVersion: 1,
          type: "ProposalResolved",
          proposalId: propPlan,
          decision: "approved",
          appliedArtifact: { kind: "plan" },
        },
      ],
      sWithProposals,
    );

    expect(resolved.pins.get(asPinId("pin-approved"))?.status).toBe("active");
    expect(
      resolved.pins.get(asPinId("pin-approved"))?.provenance.proposalId,
    ).toBe(propPin);
    expect(resolved.lessons.size).toBe(0);
    expect(resolved.proposals.get(propLesson)?.status).toBe("rejected");
    expect(resolved.livingPlan?.revision).toBe(1);
    expect(resolved.livingPlan?.content).toBe("Updated plan");
  });

  test("enforces Lesson token cap and supports explicit replacement", () => {
    const base = foldAll([
      openEvent({
        budget: { ...DEFAULT_BUDGET_CONFIG, lessonsCap: 100 },
      }),
      {
        eventId: asEventId("ev-2"),
        seq: 2,
        timestamp: 2_000,
        schemaVersion: 1,
        type: "TaskStarted",
        taskId: TASK_1,
      },
      {
        eventId: asEventId("ev-3"),
        seq: 3,
        timestamp: 3_000,
        schemaVersion: 1,
        type: "LessonAdded",
        lessonId: asLessonId("l1"),
        content: "Lesson 1",
        tokenCount: 60,
        sourceTaskId: TASK_1,
      },
    ]);

    expect(() =>
      fold(base, {
        eventId: asEventId("ev-4"),
        seq: 4,
        timestamp: 4_000,
        schemaVersion: 1,
        type: "LessonAdded",
        lessonId: asLessonId("l2"),
        content: "Lesson 2",
        tokenCount: 50,
        sourceTaskId: TASK_1,
      }),
    ).toThrow(LessonCapExceededError);

    const replaced = fold(base, {
      eventId: asEventId("ev-4"),
      seq: 4,
      timestamp: 4_000,
      schemaVersion: 1,
      type: "LessonAdded",
      lessonId: asLessonId("l2"),
      content: "Merged lesson 1+2",
      tokenCount: 80,
      sourceTaskId: TASK_1,
      replacesLessonIds: [asLessonId("l1")],
    });

    expect(replaced.lessons.get(asLessonId("l1"))?.status).toBe("replaced");
    expect(replaced.lessons.get(asLessonId("l1"))?.replacedBy).toBe(
      asLessonId("l2"),
    );
    expect(replaced.lessons.get(asLessonId("l2"))?.status).toBe("active");
  });

  test("records masks, compactions, restores, consolidation, handoff ingest, and request telemetry deterministically", () => {
    const events: CanonicalEvent[] = [
      openEvent(),
      {
        eventId: asEventId("ev-2"),
        seq: 2,
        timestamp: 2_000,
        schemaVersion: 1,
        type: "TaskStarted",
        taskId: TASK_1,
      },
      {
        eventId: asEventId("ev-3"),
        seq: 3,
        timestamp: 3_000,
        schemaVersion: 1,
        type: "TurnRecorded",
        taskId: TASK_1,
        turnGroup: {
          kind: "tool_exchange",
          turnId: asTurnId("t1"),
          toolUses: [
            {
              kind: "tool_use",
              toolCallId: asToolCallId("c1"),
              name: "read_file",
              input: { path: "big.json" },
            },
          ],
          toolResults: [
            {
              kind: "tool_result",
              toolCallId: asToolCallId("c1"),
              content: "x".repeat(5000),
            },
          ],
          timestamp: 3_000,
        },
      },
      {
        eventId: asEventId("ev-4"),
        seq: 4,
        timestamp: 4_000,
        schemaVersion: 1,
        type: "MaskBatchApplied",
        batchId: asBatchId("batch-1"),
        taskId: TASK_1,
        targets: [
          {
            turnId: asTurnId("t1"),
            toolCallId: asToolCallId("c1"),
            archiveRef: makeArchiveRef(
              SESSION,
              TASK_1,
              asTurnId("t1"),
              asToolCallId("c1"),
            ),
            placeholder: "[Masked]",
            originalTokens: 1200,
            reclaimedTokens: 1180,
          },
        ],
      },
      {
        eventId: asEventId("ev-5"),
        seq: 5,
        timestamp: 5_000,
        schemaVersion: 1,
        type: "CompactionRecorded",
        compactionId: asCompactionId("comp-1"),
        taskId: TASK_1,
        replacedTurnIds: [asTurnId("t1")],
        summaryText: "Read big.json",
        provenanceTurnIds: [asTurnId("t1")],
      },
      {
        eventId: asEventId("ev-6"),
        seq: 6,
        timestamp: 6_000,
        schemaVersion: 1,
        type: "PinCreated",
        pinId: asPinId("p1"),
        kind: "verbatim",
        content: "Rule A",
        placement: "in-place",
        provenance: { sourceTaskId: TASK_1 },
        createdTaskId: TASK_1,
      },
      {
        eventId: asEventId("ev-7"),
        seq: 7,
        timestamp: 7_000,
        schemaVersion: 1,
        type: "PinCreated",
        pinId: asPinId("p2"),
        kind: "verbatim",
        content: "Rule B",
        placement: "in-place",
        provenance: { sourceTaskId: TASK_1 },
        createdTaskId: TASK_1,
      },
      {
        eventId: asEventId("ev-8"),
        seq: 8,
        timestamp: 8_000,
        schemaVersion: 1,
        type: "TaskClosed",
        taskId: TASK_1,
        outcome: "completed",
        stubId: asStubId("stub-1"),
        stubLine: "Task 1 done",
        archiveRef: makeArchiveRef(SESSION, TASK_1),
      },
      {
        eventId: asEventId("ev-9"),
        seq: 9,
        timestamp: 9_000,
        schemaVersion: 1,
        type: "TaskStarted",
        taskId: TASK_2,
      },
      {
        eventId: asEventId("ev-10"),
        seq: 10,
        timestamp: 10_000,
        schemaVersion: 1,
        type: "SpanRestored",
        restoreId: asRestoreId("rest-1"),
        taskId: TASK_2,
        archiveRef: makeArchiveRef(SESSION, TASK_1, asTurnId("t1")),
        sourceTaskId: TASK_1,
        turnIds: [asTurnId("t1")],
        content: "Restored payload",
      },
      {
        eventId: asEventId("ev-11"),
        seq: 11,
        timestamp: 11_000,
        schemaVersion: 1,
        type: "ConsolidationCommitted",
        consolidationId: asConsolidationId("cons-1"),
        sourcePinIds: [asPinId("p1"), asPinId("p2")],
        mergedPins: [
          {
            pinId: asPinId("p-merged"),
            kind: "distilled",
            content: "Rules A and B",
            provenance: { sourceTaskId: TASK_2 },
            createdTaskId: TASK_2,
            mergedFrom: [asPinId("p1"), asPinId("p2")],
          },
        ],
        rolledUpStubIds: [asStubId("stub-1")],
        rangeStub: {
          stubId: asStubId("stub-range-1"),
          summaryLine: "Tasks 1 rolled up",
          archiveRefs: [makeArchiveRef(SESSION, TASK_1)],
        },
      },
      {
        eventId: asEventId("ev-12"),
        seq: 12,
        timestamp: 12_000,
        schemaVersion: 1,
        type: "HandoffIngested",
        ingestId: asIngestId("ing-1"),
        sourceSessionId: asSessionId("child-sess"),
        stub: {
          stubId: asStubId("stub-handoff"),
          summaryLine: "Child worker finished sub-module",
          archiveRefs: [makeArchiveRef(asSessionId("child-sess"), TASK_1)],
        },
        proposals: [
          {
            proposalId: asProposalId("prop-child-1"),
            payload: {
              kind: "pin",
              pinKind: "distilled",
              content: "Child constraint",
            },
            provenance: { sourceTaskId: TASK_2 },
          },
        ],
      },
      {
        eventId: asEventId("ev-13"),
        seq: 13,
        timestamp: 13_000,
        schemaVersion: 1,
        type: "RequestPreparedTelemetry",
        requestId: asRequestId("req-1"),
        modelId: "claude-sonnet",
        prefixFingerprint: "abc123",
      },
    ];

    const state = foldAll(events);
    expect(state.lastSeq).toBe(13);
    expect(state.maskBatches).toHaveLength(1);
    expect(state.compactions).toHaveLength(1);
    expect(state.compactions[0]?.epistemicStatus).toBe("derived");
    expect(state.restoredSpans).toHaveLength(1);
    expect(state.pins.get(asPinId("p1"))?.status).toBe("consolidated");
    expect(state.pins.get(asPinId("p1"))?.mergedInto).toBe(asPinId("p-merged"));
    expect(state.pins.get(asPinId("p-merged"))?.placement).toBe("consolidated");
    expect(state.stubs.get(asStubId("stub-1"))?.status).toBe("rolled_up");
    expect(state.stubs.get(asStubId("stub-range-1"))?.status).toBe("active");
    expect(state.stubs.get(asStubId("stub-handoff"))?.outcome).toBe("handoff");
    expect(state.proposals.get(asProposalId("prop-child-1"))?.status).toBe(
      "proposed",
    );
    expect(state.lastRequestAt).toBe(13_000);
    expect(state.lastPrefixFingerprint).toBe("abc123");

    // Replay determinism: folding the same event list again produces deep-equal state
    const replayed = foldAll(events);
    expect(replayed).toEqual(state);
  });

  test("rejects a SpanRestored whose restoreId was already restored", () => {
    const restored = foldAll([
      openEvent(),
      {
        eventId: asEventId("ev-2"),
        seq: 2,
        timestamp: 2_000,
        schemaVersion: 1,
        type: "TaskStarted",
        taskId: TASK_1,
      },
      {
        eventId: asEventId("ev-3"),
        seq: 3,
        timestamp: 3_000,
        schemaVersion: 1,
        type: "SpanRestored",
        restoreId: asRestoreId("rest-1"),
        taskId: TASK_1,
        archiveRef: makeArchiveRef(SESSION, TASK_2),
        sourceTaskId: TASK_2,
        turnIds: [],
        content: "First restore",
      },
    ]);

    expect(() =>
      fold(restored, {
        eventId: asEventId("ev-4"),
        seq: 4,
        timestamp: 4_000,
        schemaVersion: 1,
        type: "SpanRestored",
        restoreId: asRestoreId("rest-1"),
        taskId: TASK_1,
        archiveRef: makeArchiveRef(SESSION, TASK_2),
        sourceTaskId: TASK_2,
        turnIds: [],
        content: "Second restore",
      }),
    ).toThrow(new InvariantViolationError('Duplicate RestoreId "rest-1".'));
  });
});
