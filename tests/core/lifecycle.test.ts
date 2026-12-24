import { describe, expect, test } from "bun:test";
import {
  DeterministicSummarizer,
  InMemorySessionStore,
  ManualClock,
  MockProviderAdapter,
} from "../../src/adapters/memory/index.js";
import { ContextSession } from "../../src/core/application/context-session.js";
import {
  planRestore,
  resolveArchiveContent,
} from "../../src/core/compiler/archive.js";
import { compileProjection } from "../../src/core/compiler/compile.js";
import {
  buildConsolidationDiff,
  planConsolidationCommit,
} from "../../src/core/compiler/consolidation.js";
import { planCloseTask } from "../../src/core/compiler/lifecycle.js";
import { DEFAULT_BUDGET_CONFIG } from "../../src/core/domain/budget.js";
import { InvariantViolationError } from "../../src/core/domain/errors.js";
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
  type TaskId,
} from "../../src/core/domain/ids.js";
import { fold, foldAll } from "../../src/core/domain/state.js";
import {
  CAIRN_SCHEMA_VERSION,
  type HarnessHeader,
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

  test("planRestore supports surgical query filtering, includeToolOutputs: false, nested cairn_restore exclusion, and maxChars truncation", () => {
    const bigLog = [
      ...Array.from({ length: 100 }, (_, i) => `INFO line ${i} normal traffic`),
      "ERROR INC-2026-1142 AUTH_DRIFT token=SIG-ALPHA-99",
      ...Array.from({ length: 100 }, (_, i) => `INFO tail ${i} ok`),
      "WARN MIG-2026-8812 LEDGER_SEAL hash=DEADBEEF",
    ].join("\n");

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
        type: "TurnRecorded",
        taskId: TASK_1,
        turnGroup: {
          kind: "tool_exchange",
          turnId: asTurnId("t1"),
          toolUses: [
            {
              kind: "tool_use",
              toolCallId: asToolCallId("c-read"),
              name: "read",
              input: { path: "prod.log" },
            },
            {
              kind: "tool_use",
              toolCallId: asToolCallId("c-nested"),
              name: "cairn_restore",
              input: { archiveRef: "cairn://sess-life/task-0" },
            },
          ],
          toolResults: [
            {
              kind: "tool_result",
              toolCallId: asToolCallId("c-read"),
              content: bigLog,
            },
            {
              kind: "tool_result",
              toolCallId: asToolCallId("c-nested"),
              content: "NESTED_RESTORE_NOISE ".repeat(300),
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
        type: "TurnRecorded",
        taskId: TASK_1,
        turnGroup: {
          kind: "assistant_turn",
          turnId: asTurnId("t2"),
          content: [
            { kind: "text", text: "Analyzed prod.log and wrote spec." },
          ],
          timestamp: 4_000,
        },
      },
      {
        eventId: asEventId("ev-5"),
        seq: 5,
        timestamp: 5_000,
        schemaVersion: 1,
        type: "TaskClosed",
        taskId: TASK_1,
        outcome: "completed",
        stubId: asStubId("stub-1"),
        stubLine: "Task 1 done",
        archiveRef: makeArchiveRef(SESSION, TASK_1),
      },
      {
        eventId: asEventId("ev-6"),
        seq: 6,
        timestamp: 6_000,
        schemaVersion: 1,
        type: "TaskStarted",
        taskId: TASK_2,
      },
    ]);

    const taskRef = makeArchiveRef(SESSION, TASK_1);
    const ids = createSequentialIdGenerator();

    // 1. Surgical query with pipe-separated OR terms pulls only matching lines + context
    const queried = planRestore({
      state,
      archiveRef: taskRef,
      idGenerator: ids,
      now: 7_000,
      options: { query: "INC-2026-1142|MIG-2026-8812", contextLines: 1 },
    });
    expect(queried.content).toContain("SIG-ALPHA-99");
    expect(queried.content).toContain("DEADBEEF");
    expect(queried.content.length).toBeLessThan(800);

    // 2. Unmatched query returns helpful hint instead of dumping raw archive
    const miss = planRestore({
      state,
      archiveRef: taskRef,
      idGenerator: ids,
      now: 7_100,
      options: { query: "NONEXISTENT_MARKER_XYZ" },
    });
    expect(miss.content).toContain("No lines matched query");

    // 3. includeToolOutputs: false omits large raw outputs while keeping replies & tool calls
    const compact = planRestore({
      state,
      archiveRef: taskRef,
      idGenerator: ids,
      now: 7_200,
      options: { includeToolOutputs: false },
    });
    expect(compact.content).toContain("Analyzed prod.log and wrote spec.");
    expect(compact.content).toContain("tool output omitted");
    expect(compact.content).not.toContain("INFO line 50");

    // 4. Whole-task default restore excludes nested cairn_restore noise
    const full = planRestore({
      state,
      archiveRef: taskRef,
      idGenerator: ids,
      now: 7_300,
    });
    expect(full.content).toContain("nested cairn_restore output omitted");
    expect(full.content).not.toContain("NESTED_RESTORE_NOISE");

    // 5. maxChars truncates cleanly without exceeding maxChars or inflating short payloads
    const capped = planRestore({
      state,
      archiveRef: taskRef,
      idGenerator: ids,
      now: 7_400,
      options: { maxChars: 250 },
    });
    expect(capped.content).toContain("Truncated");
    expect(capped.content).toContain('query="term1|term2"');
    expect(capped.content.length).toBeLessThanOrEqual(250);
  });

  test("resolveArchiveContent handles codemode nested restores, huge single-line JSON queries, NaN contextLines, pipe-only queries, surrogate pairs, and turn-level options", () => {
    const hugeMinifiedJson = `{"pad":"${"x".repeat(60_000)}","needle":"SECRET_TOKEN_9981","tail":"${"y".repeat(20_000)}"}`;
    const emojiLine = `header ${"🔥".repeat(80)} tail`;
    const state = foldAll([
      {
        eventId: asEventId("ev-1"),
        seq: 1,
        timestamp: 1_000,
        schemaVersion: CAIRN_SCHEMA_VERSION,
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
              toolCallId: asToolCallId("c-json"),
              name: "read_file",
              input: { path: "bundle.json" },
            },
            {
              kind: "tool_use",
              toolCallId: asToolCallId("c-codemode"),
              name: "execute",
              input: { code: "tools.cairn_restore(...)" },
            },
          ],
          toolResults: [
            {
              kind: "tool_result",
              toolCallId: asToolCallId("c-json"),
              content: `${emojiLine}\r\n${hugeMinifiedJson}\r\nregex.*[a](b)`,
            },
            {
              kind: "tool_result",
              toolCallId: asToolCallId("c-codemode"),
              content:
                "Restored cairn://sess-life/task-0 (read-only):\nCODEMODE_NESTED_PAYLOAD",
            },
          ],
          timestamp: 3_000,
        },
      },
    ]);

    const taskRef = makeArchiveRef(SESSION, TASK_1);
    const turnRef = makeArchiveRef(SESSION, TASK_1, asTurnId("t1"));

    // Codemode-wrapped nested restore omitted on whole-task restore and when explicitly requested on turn-level ref
    const taskResolved = resolveArchiveContent(state, taskRef);
    expect(taskResolved.content).toContain("nested execute output omitted");
    expect(taskResolved.content).not.toContain("CODEMODE_NESTED_PAYLOAD");

    const turnExcluded = resolveArchiveContent(state, turnRef, {
      excludeNestedRestores: true,
    });
    expect(turnExcluded.content).not.toContain("CODEMODE_NESTED_PAYLOAD");

    // Huge single-line JSON match at byte 60,000 is preserved horizontally even under tight maxChars
    const jsonHit = resolveArchiveContent(state, taskRef, {
      query: "SECRET_TOKEN_9981",
      contextLines: Number.NaN, // must default to 2 instead of returning 0 lines
      maxChars: 2_500,
    });
    expect(jsonHit.content).toContain("SECRET_TOKEN_9981");
    expect(jsonHit.content.length).toBeLessThanOrEqual(2_500);

    // Regex metacharacters matched literally (not interpreted as regex)
    const literalHit = resolveArchiveContent(state, taskRef, {
      query: ".*[a](b)",
      contextLines: 0,
    });
    expect(literalHit.content).toContain("regex.*[a](b)");

    // Pipe-only query returns a helpful message instead of dumping unfiltered archive
    const emptyPipe = resolveArchiveContent(state, taskRef, { query: " | | " });
    expect(emptyPipe.content).toContain("No valid search terms");

    // UTF-16 surrogate pair boundary never splits an emoji when capping maxChars
    const toolRef = makeArchiveRef(
      SESSION,
      TASK_1,
      asTurnId("t1"),
      asToolCallId("c-json"),
    );
    const emojiCap = resolveArchiveContent(state, toolRef, { maxChars: 12 });
    expect(emojiCap.content.length).toBeLessThanOrEqual(12);
    const lastCode = emojiCap.content.charCodeAt(emojiCap.content.length - 1);
    expect(lastCode >= 0xd800 && lastCode <= 0xdbff).toBe(false);
  });
});

describe("R1-03: restoring an empty tool output", () => {
  test.each([
    ["empty", ""],
    ["whitespace-only", "  \n\t "],
  ])(
    "session.restore of an %s tool output records `(empty)`, as cairn_restore shows it",
    async (_label, output) => {
      const clock = new ManualClock(1_000);
      const session = await ContextSession.open({
        sessionId: asSessionId("sess-empty-restore"),
        store: new InMemorySessionStore(),
        provider: new MockProviderAdapter(),
        summarizer: new DeterministicSummarizer(),
        clock,
        idGenerator: createSequentialIdGenerator(),
      });
      const taskId = session.state.activeTaskId;
      if (taskId === null) throw new Error("expected an active task");
      await session.recordTurn({
        kind: "tool_exchange",
        turnId: asTurnId("x1"),
        toolUses: [
          {
            kind: "tool_use",
            toolCallId: asToolCallId("c1"),
            name: "bash",
            input: { command: "mkdir -p out" },
          },
        ],
        toolResults: [
          {
            kind: "tool_result",
            toolCallId: asToolCallId("c1"),
            content: output,
          },
        ],
        timestamp: clock.advance(10),
      });
      await session.closeTask({ outcome: "completed" });
      await session.startTask();

      const ref = makeArchiveRef(
        asSessionId("sess-empty-restore"),
        taskId,
        asTurnId("x1"),
        asToolCallId("c1"),
      );
      // The read-only path already reported the output as empty.
      expect(session.readArchive(ref).content).toBe(output);

      const restoreId = await session.restore(ref);
      const restored = session.state.restoredSpans.find(
        (r) => r.restoreId === restoreId,
      );
      expect(restored?.content).toBe("(empty)");
    },
  );

  test("truncated output is never reported as `(empty)`", async () => {
    const clock = new ManualClock(1_000);
    const session = await ContextSession.open({
      sessionId: asSessionId("sess-trunc-restore"),
      store: new InMemorySessionStore(),
      provider: new MockProviderAdapter(),
      summarizer: new DeterministicSummarizer(),
      clock,
      idGenerator: createSequentialIdGenerator(),
    });
    const taskId = session.state.activeTaskId;
    if (taskId === null) throw new Error("expected an active task");
    await session.recordTurn({
      kind: "tool_exchange",
      turnId: asTurnId("x1"),
      toolUses: [
        {
          kind: "tool_use",
          toolCallId: asToolCallId("c1"),
          name: "bash",
          input: {},
        },
      ],
      toolResults: [
        {
          kind: "tool_result",
          toolCallId: asToolCallId("c1"),
          content: "    \nERROR: disk full",
        },
      ],
      timestamp: clock.advance(10),
    });
    await session.closeTask({ outcome: "completed" });
    await session.startTask();
    const ref = makeArchiveRef(
      asSessionId("sess-trunc-restore"),
      taskId,
      asTurnId("x1"),
      asToolCallId("c1"),
    );
    await session.restore(ref, { maxChars: 3 }).catch(() => undefined);
    expect(
      session.state.restoredSpans.some((r) => r.content === "(empty)"),
    ).toBe(false);
  });
});

describe("Review 2026-12-24 R2-02: a query window on a long line holds the match", () => {
  async function archivedLine(line: string) {
    const session = await ContextSession.open({
      sessionId: SESSION,
      store: new InMemorySessionStore(),
      provider: new MockProviderAdapter(),
      summarizer: new DeterministicSummarizer(),
      clock: new ManualClock(1_000),
      idGenerator: createSequentialIdGenerator(),
    });
    const taskId = session.state.activeTaskId as TaskId;
    await session.recordTurn({
      kind: "user_turn",
      turnId: asTurnId("u-long"),
      content: [{ kind: "text", text: line }],
      timestamp: 1_001,
    });
    await session.closeTask({ outcome: "completed", stubLine: "done" });
    return { session, ref: makeArchiveRef(SESSION, taskId) };
  }

  test("R2's İ line: 1,500 × İ, then NEEDLE, then 1,000 × x", async () => {
    // toLowerCase turns each İ into two code units, which used to shift the window right.
    const line = `${"İ".repeat(1_500)} NEEDLE ${"x".repeat(1_000)}`;
    const { session, ref } = await archivedLine(line);
    const restored = session.readArchive(ref, { query: "needle" });
    expect(restored.content).toContain("NEEDLE");
    expect(restored.content).toContain(
      `L1: …${"İ".repeat(499)} NEEDLE ${"x".repeat(499)}…`,
    );
  });

  test("an ASCII long line keeps today's window", async () => {
    const line = `${"a".repeat(1_500)} NEEDLE ${"x".repeat(1_000)}`;
    const { session, ref } = await archivedLine(line);
    const restored = session.readArchive(ref, { query: "needle" });
    expect(restored.content).toContain(
      `L1: …${"a".repeat(499)} NEEDLE ${"x".repeat(499)}…`,
    );
  });
});
