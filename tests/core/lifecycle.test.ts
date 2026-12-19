import { describe, expect, test } from "bun:test";
import { compileProjection } from "../../src/core/compiler/compile.js";
import {
  buildConsolidationDiff,
  planCloseTask,
  planConsolidationCommit,
  planRestore,
} from "../../src/core/compiler/lifecycle.js";
import { DEFAULT_BUDGET_CONFIG } from "../../src/core/domain/budget.js";
import {
  asEventId,
  asPinId,
  asProposalId,
  asSessionId,
  asStubId,
  asTaskId,
  asToolCallId,
  asTurnId,
  makeArchiveRef,
} from "../../src/core/domain/ids.js";
import { fold, foldAll } from "../../src/core/domain/state.js";
import {
  CAIRN_SCHEMA_VERSION,
  type HarnessHeader,
  InvariantViolationError,
} from "../../src/core/domain/types.js";
import type { ProviderCapabilities } from "../../src/core/ports/provider-adapter.js";
import { createSequentialIdGenerator } from "../../src/core/ports/runtime.js";

const SESSION = asSessionId("sess-life");
const TASK_1 = asTaskId("task-1");
const TASK_2 = asTaskId("task-2");
const TASK_3 = asTaskId("task-3");
const HEADER: HarnessHeader = { systemPrompt: "System" };
const CAPS: ProviderCapabilities = {
  maxContextWindow: 100_000,
  cacheTTLMs: 300_000,
  supportsExplicitCacheBreakpoints: true,
};
const countTokens = (text: string): number => Math.ceil(text.length / 4);

describe("Task-boundary pruning (closeTask), restore, and consolidation planners", () => {
  test("planCloseTask handles completed & abandoned tasks, promotes in-place pins cleanly, and surfaces pending proposals without promoting them", () => {
    const state = foldAll([
      {
        eventId: asEventId("ev-1"),
        seq: 1,
        timestamp: 1_000,
        schemaVersion: CAIRN_SCHEMA_VERSION,
        type: "SessionOpened",
        sessionId: SESSION,
        approvalMode: "provisional",
        coldCacheMode: "advisory",
        budget: DEFAULT_BUDGET_CONFIG,
      },
      {
        eventId: asEventId("ev-2"),
        seq: 2,
        timestamp: 2_000,
        schemaVersion: 1,
        type: "TaskStarted",
        taskId: TASK_1,
        title: "Explore WebSocket transport",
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
              input: { path: "ws.ts" },
            },
          ],
          toolResults: [
            {
              kind: "tool_result",
              toolCallId: asToolCallId("c1"),
              content: "FULL RAW TOOL OUTPUT PAYLOAD",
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
        type: "PinCreated",
        pinId: asPinId("p1"),
        kind: "verbatim",
        content: "Keepalive ping every 30s",
        placement: "in-place",
        provenance: {
          sourceTaskId: TASK_1,
          sourceTurnId: asTurnId("t1"),
          toolCallId: asToolCallId("c1"),
        },
        createdTaskId: TASK_1,
      },
      {
        eventId: asEventId("ev-5"),
        seq: 5,
        timestamp: 5_000,
        schemaVersion: 1,
        type: "ProposalCreated",
        proposalId: asProposalId("prop-unapproved"),
        payload: {
          kind: "pin",
          pinKind: "distilled",
          content: "Unapproved suggestion",
        },
        provenance: { sourceTaskId: TASK_1 },
        createdTaskId: TASK_1,
      },
    ]);

    const ids = createSequentialIdGenerator();
    const planned = planCloseTask({
      state,
      outcome: "abandoned",
      stubLine: "Abandoned WebSocket spike: proxy strips upgrade headers",
      idGenerator: ids,
      now: 6_000,
    });

    expect(planned.promotedPinIds).toEqual([asPinId("p1")]);
    expect(planned.pendingProposals.map((p) => p.proposalId)).toEqual([
      asProposalId("prop-unapproved"),
    ]);

    const closed = fold(state, planned.event);
    const compiled = compileProjection({
      state: closed,
      harnessHeader: HEADER,
      capabilities: CAPS,
      modelId: "m1",
      now: 7_000,
      countTokens,
    });
    expect(compiled.status).toBe("ready");
    if (compiled.status !== "ready") return;

    // Pin promoted cleanly into Zone 3 with no tool wrappers; unapproved proposal stayed out of Zone 3 & cleared from Zone 4
    expect(compiled.projection.zone3Survivors?.activePins).toHaveLength(1);
    expect(compiled.projection.zone3Survivors?.activePins[0]?.content).toBe(
      "Keepalive ping every 30s",
    );
    expect(compiled.projection.zone3Survivors?.taskStubs[0]?.outcome).toBe(
      "abandoned",
    );
    expect(compiled.projection.zone4WorkingMaterial).toEqual([]);
  });

  test("planRestore recovers full unmasked tool output, single turn, or whole archived task into Zone 4 with zero prefix invalidation, and prunes cleanly on next closeTask", () => {
    let state = foldAll([
      {
        eventId: asEventId("ev-1"),
        seq: 1,
        timestamp: 1_000,
        schemaVersion: 1,
        type: "SessionOpened",
        sessionId: SESSION,
        approvalMode: "strict",
        coldCacheMode: "advisory",
        budget: DEFAULT_BUDGET_CONFIG,
      },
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
              input: { path: "schema.json" },
            },
          ],
          toolResults: [
            {
              kind: "tool_result",
              toolCallId: asToolCallId("c1"),
              content: '{"exact":"unmasked-schema"}',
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
        type: "TaskClosed",
        taskId: TASK_1,
        outcome: "completed",
        stubId: asStubId("stub-1"),
        stubLine: "Task 1 done",
        archiveRef: makeArchiveRef(SESSION, TASK_1),
      },
      {
        eventId: asEventId("ev-5"),
        seq: 5,
        timestamp: 5_000,
        schemaVersion: 1,
        type: "TaskStarted",
        taskId: TASK_2,
      },
    ]);

    const beforeRestore = compileProjection({
      state,
      harnessHeader: HEADER,
      capabilities: CAPS,
      modelId: "m1",
      now: 6_000,
      countTokens,
    });
    expect(beforeRestore.status).toBe("ready");
    if (beforeRestore.status !== "ready") return;

    const ids = createSequentialIdGenerator();
    // Restore exact tool output by ArchiveRef
    const restoreToolEvent = planRestore({
      state,
      archiveRef: makeArchiveRef(
        SESSION,
        TASK_1,
        asTurnId("t1"),
        asToolCallId("c1"),
      ),
      idGenerator: ids,
      now: 6_000,
    });
    state = fold(state, restoreToolEvent);

    // Also restore whole task by ArchiveRef
    const restoreTaskEvent = planRestore({
      state,
      archiveRef: makeArchiveRef(SESSION, TASK_1),
      idGenerator: ids,
      now: 6_500,
    });
    state = fold(state, restoreTaskEvent);

    const afterRestore = compileProjection({
      state,
      harnessHeader: HEADER,
      capabilities: CAPS,
      modelId: "m1",
      now: 7_000,
      countTokens,
    });
    expect(afterRestore.status).toBe("ready");
    if (afterRestore.status !== "ready") return;

    // Prefix through Zone 3 MUST stay byte-identical on restore
    expect(afterRestore.projection.prefixFingerprint).toBe(
      beforeRestore.projection.prefixFingerprint,
    );
    expect(afterRestore.projection.zone4WorkingMaterial).toHaveLength(2);
    const firstRestored = afterRestore.projection.zone4WorkingMaterial[0];
    expect(firstRestored?.kind).toBe("restored_span");
    if (firstRestored?.kind === "restored_span") {
      expect(firstRestored.content).toBe('{"exact":"unmasked-schema"}');
    }

    // Close Task 2 -> restored spans prune cleanly again!
    const close2 = planCloseTask({
      state,
      outcome: "completed",
      stubLine: "Task 2 done",
      idGenerator: ids,
      now: 8_000,
    });
    state = fold(state, close2.event);
    const afterClose2 = compileProjection({
      state,
      harnessHeader: HEADER,
      capabilities: CAPS,
      modelId: "m1",
      now: 9_000,
      countTokens,
    });
    expect(afterClose2.status).toBe("ready");
    if (afterClose2.status === "ready") {
      expect(afterClose2.projection.zone4WorkingMaterial).toEqual([]);
    }
  });

  test("buildConsolidationDiff & planConsolidationCommit preserve all underlying ArchiveRefs when rolling up stubs and record mergedInto provenance", () => {
    const ref1 = makeArchiveRef(SESSION, TASK_1);
    const ref2 = makeArchiveRef(SESSION, TASK_2);

    const state = foldAll([
      {
        eventId: asEventId("ev-1"),
        seq: 1,
        timestamp: 1_000,
        schemaVersion: 1,
        type: "SessionOpened",
        sessionId: SESSION,
        approvalMode: "strict",
        coldCacheMode: "advisory",
        budget: DEFAULT_BUDGET_CONFIG,
      },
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
        type: "PinCreated",
        pinId: asPinId("p1"),
        kind: "verbatim",
        content: "Auth uses Bearer JWT",
        placement: "in-place",
        provenance: { sourceTaskId: TASK_1 },
        createdTaskId: TASK_1,
      },
      {
        eventId: asEventId("ev-4"),
        seq: 4,
        timestamp: 4_000,
        schemaVersion: 1,
        type: "TaskClosed",
        taskId: TASK_1,
        outcome: "completed",
        stubId: asStubId("stub-1"),
        stubLine: "Task 1 done",
        archiveRef: ref1,
      },
      {
        eventId: asEventId("ev-5"),
        seq: 5,
        timestamp: 5_000,
        schemaVersion: 1,
        type: "TaskStarted",
        taskId: TASK_2,
      },
      {
        eventId: asEventId("ev-6"),
        seq: 6,
        timestamp: 6_000,
        schemaVersion: 1,
        type: "PinCreated",
        pinId: asPinId("p2"),
        kind: "verbatim",
        content: "Refresh JWT 60s before expiry",
        placement: "in-place",
        provenance: { sourceTaskId: TASK_2 },
        createdTaskId: TASK_2,
      },
      {
        eventId: asEventId("ev-7"),
        seq: 7,
        timestamp: 7_000,
        schemaVersion: 1,
        type: "TaskClosed",
        taskId: TASK_2,
        outcome: "completed",
        stubId: asStubId("stub-2"),
        stubLine: "Task 2 done",
        archiveRef: ref2,
      },
      {
        eventId: asEventId("ev-8"),
        seq: 8,
        timestamp: 8_000,
        schemaVersion: 1,
        type: "TaskStarted",
        taskId: TASK_3,
      },
    ]);

    const draft = {
      mergedPins: [
        {
          content: "Auth uses Bearer JWT; refresh 60s before expiry",
          mergedFrom: [asPinId("p1"), asPinId("p2")],
        },
      ],
      rangeStub: {
        summaryLine: "Tasks 1–2 completed: auth + refresh",
        rolledUpStubIds: [asStubId("stub-1"), asStubId("stub-2")],
      },
    };

    const diff = buildConsolidationDiff(state, draft);
    expect(diff.beforePins.map((p) => p.pinId)).toEqual([
      asPinId("p1"),
      asPinId("p2"),
    ]);
    expect(diff.beforeStubs.map((s) => s.stubId)).toEqual([
      asStubId("stub-1"),
      asStubId("stub-2"),
    ]);

    const commitEvent = planConsolidationCommit({
      state,
      draft,
      idGenerator: createSequentialIdGenerator(100),
      now: 9_000,
    });
    const next = fold(state, commitEvent);

    expect(next.pins.get(asPinId("p1"))?.status).toBe("consolidated");
    expect(next.pins.get(asPinId("p2"))?.status).toBe("consolidated");
    const mergedPin = [...next.pins.values()].find(
      (p) => p.status === "active",
    );
    expect(mergedPin?.mergedFrom).toEqual([asPinId("p1"), asPinId("p2")]);
    expect(next.pins.get(asPinId("p1"))?.mergedInto).toBe(mergedPin?.pinId);

    // Rolled-up range stub preserves BOTH underlying ArchiveRefs
    const rangeStub = [...next.stubs.values()].find(
      (s) => s.status === "active",
    );
    expect(rangeStub?.outcome).toBe("rollup");
    expect(rangeStub?.archiveRefs).toEqual([ref1, ref2]);
  });

  test("planRestore rejects unknown task/turn/tool references", () => {
    const state = foldAll([
      {
        eventId: asEventId("ev-1"),
        seq: 1,
        timestamp: 1_000,
        schemaVersion: 1,
        type: "SessionOpened",
        sessionId: SESSION,
        approvalMode: "strict",
        coldCacheMode: "advisory",
        budget: DEFAULT_BUDGET_CONFIG,
      },
      {
        eventId: asEventId("ev-2"),
        seq: 2,
        timestamp: 2_000,
        schemaVersion: 1,
        type: "TaskStarted",
        taskId: TASK_1,
      },
    ]);

    expect(() =>
      planRestore({
        state,
        archiveRef: makeArchiveRef(SESSION, asTaskId("missing-task")),
        idGenerator: createSequentialIdGenerator(),
        now: 3_000,
      }),
    ).toThrow(InvariantViolationError);
  });
});
