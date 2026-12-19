import { describe, expect, test } from "bun:test";
import {
  DeterministicSummarizer,
  InMemorySessionStore,
  ManualClock,
  MockProviderAdapter,
} from "../../src/adapters/memory/index.js";
import {
  asSessionId,
  assertNoOrphanedToolBlocks,
  asToolCallId,
  asTurnId,
  ContextSession,
  DEFAULT_BUDGET_CONFIG,
  type HarnessHeader,
  makeArchiveRef,
  type RequestProjection,
  type ToolCallId,
} from "../../src/core/index.js";
import { createSequentialIdGenerator } from "../../src/core/ports/runtime.js";

const HEADER: HarnessHeader = { systemPrompt: "Tool integrity test" };

function assertProjectionStructuralIntegrity(
  projection: RequestProjection,
): void {
  const blocks: { readonly kind: string; readonly toolCallId: ToolCallId }[] =
    [];
  for (const entry of projection.zone4WorkingMaterial) {
    if (
      entry.kind === "turn_group" &&
      entry.turnGroup.kind === "tool_exchange"
    ) {
      for (const use of entry.turnGroup.toolUses) {
        blocks.push({ kind: "tool_use", toolCallId: use.toolCallId });
      }
      for (const result of entry.turnGroup.toolResults) {
        blocks.push({ kind: "tool_result", toolCallId: result.toolCallId });
      }
    }
  }
  assertNoOrphanedToolBlocks(blocks);

  // Zone 3 consolidated pins must be clean self-contained records, never raw tool blocks
  if (projection.zone3Survivors !== null) {
    for (const pin of projection.zone3Survivors.activePins) {
      expect(typeof pin.content).toBe("string");
      expect(pin.placement).toBe("consolidated");
    }
  }
}

describe("Verification Criterion 3: API structural integrity (zero orphaned tool_use/tool_result)", () => {
  test("preserves 1-to-1 tool pairing across excerpt pins, partial Stage-1 masking, Stage-2 compaction, closeTask pin promotion, and archive restore", async () => {
    const store = new InMemorySessionStore();
    const provider = new MockProviderAdapter({ maxContextWindow: 100_000 });
    const summarizer = new DeterministicSummarizer();
    const clock = new ManualClock(1_000);
    const sessionId = asSessionId("tool-integrity");

    const session = await ContextSession.open({
      sessionId,
      store,
      provider,
      summarizer,
      clock,
      idGenerator: createSequentialIdGenerator(),
      budget: {
        ...DEFAULT_BUDGET_CONFIG,
        maskRecencyTurns: 1,
        minMaskTargetTokens: 150,
        minReclaimTokens: 300,
        compactionKeepRecentTurns: 1,
      },
    });

    const task1Id = session.state.activeTaskId;
    expect(task1Id).not.toBeNull();
    if (task1Id === null) return;

    // Multi-tool exchange 1 (unpinned -> eligible for Stage-1 and Stage-2)
    await session.recordTurn({
      kind: "tool_exchange",
      turnId: asTurnId("turn-unpinned-tools"),
      toolUses: [
        {
          kind: "tool_use",
          toolCallId: asToolCallId("u1"),
          name: "read_file",
          input: { path: "a.ts" },
        },
        {
          kind: "tool_use",
          toolCallId: asToolCallId("u2"),
          name: "read_file",
          input: { path: "b.ts" },
        },
      ],
      toolResults: [
        {
          kind: "tool_result",
          toolCallId: asToolCallId("u1"),
          content: "U".repeat(1_200),
        },
        {
          kind: "tool_result",
          toolCallId: asToolCallId("u2"),
          content: "V".repeat(1_200),
        },
      ],
      timestamp: clock.advance(1_000),
    });

    // Multi-tool exchange 2: pin an excerpt of tool p1, leave sibling p2 unpinned
    await session.recordTurn({
      kind: "tool_exchange",
      turnId: asTurnId("turn-mixed-pin"),
      toolUses: [
        {
          kind: "tool_use",
          toolCallId: asToolCallId("p1"),
          name: "fetch_wire_sample",
          input: {},
        },
        {
          kind: "tool_use",
          toolCallId: asToolCallId("p2"),
          name: "read_logs",
          input: {},
        },
      ],
      toolResults: [
        {
          kind: "tool_result",
          toolCallId: asToolCallId("p1"),
          content: '{"order_id":"ord_123","tick_size":"0.01"}',
        },
        {
          kind: "tool_result",
          toolCallId: asToolCallId("p2"),
          content: "L".repeat(2_000),
        },
      ],
      timestamp: clock.advance(1_000),
    });

    await session.pin({
      kind: "verbatim",
      content: '{"order_id":"ord_123","tick_size":"0.01"}',
      provenance: {
        sourceTurnId: asTurnId("turn-mixed-pin"),
        toolCallId: asToolCallId("p1"),
        excerptRange: { start: 0, end: 40 },
      },
    });

    // Recent tool exchange 3
    await session.recordTurn({
      kind: "tool_exchange",
      turnId: asTurnId("turn-recent"),
      toolUses: [
        {
          kind: "tool_use",
          toolCallId: asToolCallId("r1"),
          name: "run_tests",
          input: {},
        },
      ],
      toolResults: [
        {
          kind: "tool_result",
          toolCallId: asToolCallId("r1"),
          content: "PASS 12/12",
        },
      ],
      timestamp: clock.advance(1_000),
    });

    // Step A: before masking
    const prepA = await session.prepareRequest(HEADER, undefined, {
      autoCompact: false,
    });
    expect(prepA.status).toBe("ready");
    if (prepA.status === "ready") {
      assertProjectionStructuralIntegrity(prepA.projection);
    }

    // Step B: Stage-1 masks u1, u2, and p2 while preserving p1 verbatim (all tool_use/tool_result pairs remain 1-to-1)
    const s1 = await session.compactWorkingMaterial({
      runStage1: true,
      runStage2: false,
    });
    expect(s1.stage1MaskedCount).toBe(3);

    const prepB = await session.prepareRequest(HEADER, undefined, {
      autoCompact: false,
    });
    expect(prepB.status).toBe("ready");
    if (prepB.status === "ready") {
      assertProjectionStructuralIntegrity(prepB.projection);
      const mixedEntry = prepB.projection.zone4WorkingMaterial.find(
        (e) =>
          e.kind === "turn_group" && e.turnId === asTurnId("turn-mixed-pin"),
      );
      expect(mixedEntry?.kind).toBe("turn_group");
      if (
        mixedEntry?.kind === "turn_group" &&
        mixedEntry.turnGroup.kind === "tool_exchange"
      ) {
        expect(mixedEntry.turnGroup.toolResults[0]?.content).toBe(
          '{"order_id":"ord_123","tick_size":"0.01"}',
        );
        expect(mixedEntry.turnGroup.toolResults[1]?.content).toContain(
          "[Masked tool output",
        );
      }
    }

    // Step C: Stage-2 compacts unpinned turn-unpinned-tools while keeping turn-mixed-pin intact
    const s2 = await session.compactWorkingMaterial({
      runStage1: false,
      runStage2: true,
    });
    expect(s2.stage2SpansCompacted).toBe(1);
    const prepC = await session.prepareRequest(HEADER, undefined, {
      autoCompact: false,
    });
    expect(prepC.status).toBe("ready");
    if (prepC.status === "ready") {
      assertProjectionStructuralIntegrity(prepC.projection);
    }

    // Step D: closeTask promotes verbatim excerpt pin cleanly to Zone 3 without raw tool wrappers
    await session.closeTask({
      outcome: "completed",
      stubLine: "Task 1 finished",
    });
    await session.startTask("Task 2");
    const prepD = await session.prepareRequest(HEADER);
    expect(prepD.status).toBe("ready");
    if (prepD.status === "ready") {
      assertProjectionStructuralIntegrity(prepD.projection);
      expect(prepD.projection.zone3Survivors?.activePins[0]?.content).toBe(
        '{"order_id":"ord_123","tick_size":"0.01"}',
      );
    }

    // Step E: restore masked tool output p2 verbatim in Task 2 -> zero orphaned tool blocks
    await session.restore(
      makeArchiveRef(
        sessionId,
        task1Id,
        asTurnId("turn-mixed-pin"),
        asToolCallId("p2"),
      ),
    );
    const prepE = await session.prepareRequest(HEADER);
    expect(prepE.status).toBe("ready");
    if (prepE.status === "ready") {
      assertProjectionStructuralIntegrity(prepE.projection);
      const restored = prepE.projection.zone4WorkingMaterial[0];
      expect(restored?.kind).toBe("restored_span");
      if (restored?.kind === "restored_span") {
        expect(restored.content).toBe("L".repeat(2_000));
      }
    }
  });
});
