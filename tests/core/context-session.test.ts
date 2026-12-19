import { describe, expect, test } from "bun:test";
import {
  DeterministicSummarizer,
  InMemoryPlanMirror,
  InMemorySessionStore,
  ManualClock,
  MockProviderAdapter,
  ScriptedGovernancePort,
} from "../../src/adapters/memory/index.js";
import { ContextSession } from "../../src/core/application/context-session.js";
import { DEFAULT_BUDGET_CONFIG } from "../../src/core/domain/budget.js";
import {
  asSessionId,
  asToolCallId,
  asTurnId,
  makeArchiveRef,
} from "../../src/core/domain/ids.js";
import {
  ConcurrencyConflictError,
  type HarnessHeader,
  LessonCapExceededError,
} from "../../src/core/domain/types.js";
import { createSequentialIdGenerator } from "../../src/core/ports/runtime.js";

const HEADER: HarnessHeader = {
  systemPrompt: "You are a coding harness assistant.",
};

describe("ContextSession driving interface", () => {
  test("opens, persists, resumes, and rejects stale optimistic concurrency writes", async () => {
    const store = new InMemorySessionStore();
    const provider = new MockProviderAdapter();
    const summarizer = new DeterministicSummarizer();
    const clock = new ManualClock(1_000);
    const sessionId = asSessionId("sess-1");

    const s1 = await ContextSession.open({
      sessionId,
      store,
      provider,
      summarizer,
      clock,
      idGenerator: createSequentialIdGenerator(),
    });

    await s1.recordTurn({
      kind: "user_turn",
      turnId: asTurnId("u1"),
      content: [{ kind: "text", text: "Hello" }],
      timestamp: clock.advance(100),
    });

    // Resume into a second handle
    const s2 = await ContextSession.resume({
      sessionId,
      store,
      provider,
      summarizer,
      clock,
      idGenerator: createSequentialIdGenerator(100),
    });

    expect(s2.state.lastSeq).toBe(s1.state.lastSeq);
    expect(s2.state.turns.has(asTurnId("u1"))).toBe(true);

    // Advance s2, then stale write on s1 must throw ConcurrencyConflictError
    await s2.recordResponse({
      kind: "assistant_turn",
      turnId: asTurnId("a1"),
      content: [{ kind: "text", text: "Hi!" }],
      timestamp: clock.advance(100),
    });

    await expect(
      s1.recordResponse({
        kind: "assistant_turn",
        turnId: asTurnId("a-stale"),
        content: [{ kind: "text", text: "Stale write" }],
        timestamp: clock.advance(100),
      }),
    ).rejects.toThrow(ConcurrencyConflictError);

    // Zero LLM summarization calls during recordResponse
    expect(summarizer.calls).toHaveLength(0);
  });

  test("orchestrates Stage-1 batch masking before Stage-2 compaction inside prepareRequest and caches token counts", async () => {
    const store = new InMemorySessionStore();
    const provider = new MockProviderAdapter({ maxContextWindow: 50_000 });
    const summarizer = new DeterministicSummarizer();
    const clock = new ManualClock(1_000);

    const session = await ContextSession.open({
      sessionId: asSessionId("sess-compact"),
      store,
      provider,
      summarizer,
      clock,
      idGenerator: createSequentialIdGenerator(),
      budget: {
        ...DEFAULT_BUDGET_CONFIG,
        compactionThreshold: 1_500,
        minMaskTargetTokens: 300,
        minReclaimTokens: 500,
        maskRecencyTurns: 1,
        compactionKeepRecentTurns: 1,
      },
    });

    // Record 3 turns with large tool outputs (each ~1000 tokens -> 3000 > 1500 threshold)
    for (let i = 1; i <= 3; i += 1) {
      await session.recordTurn({
        kind: "tool_exchange",
        turnId: asTurnId(`t${i}`),
        toolUses: [
          {
            kind: "tool_use",
            toolCallId: asToolCallId(`c${i}`),
            name: "read_file",
            input: { path: `file${i}.ts` },
          },
        ],
        toolResults: [
          {
            kind: "tool_result",
            toolCallId: asToolCallId(`c${i}`),
            content: "X".repeat(4_000),
          },
        ],
        timestamp: clock.advance(1_000),
      });
    }

    // Stage-1 alone reclaims ~2000 tokens (t1 & t2), dropping Zone 4 below 1500 -> ZERO Stage-2 LLM calls!
    const prep1 = await session.prepareRequest(HEADER, [
      { kind: "text", text: "Next step" },
    ]);
    expect(prep1.status).toBe("ready");
    expect(session.state.maskBatches).toHaveLength(1);
    expect(session.state.compactions).toHaveLength(0);
    expect(summarizer.calls).toHaveLength(0);

    // Now add large plain prose turns so Stage-1 cannot reclaim enough -> Stage-2 MUST fire
    for (let i = 4; i <= 6; i += 1) {
      await session.recordTurn({
        kind: "assistant_turn",
        turnId: asTurnId(`t${i}`),
        content: [{ kind: "text", text: "P".repeat(3_200) }], // 800 tokens each
        timestamp: clock.advance(1_000),
      });
    }

    const prep2 = await session.prepareRequest(HEADER, [
      { kind: "text", text: "Continue" },
    ]);
    expect(prep2.status).toBe("ready");
    expect(session.state.compactions.length).toBeGreaterThanOrEqual(1);
    expect(summarizer.calls.some((c) => c.op === "compactSpan")).toBe(true);

    // Calling prepareRequest again with no new content hits TokenCache without recounting everything
    const countBefore = provider.countCalls;
    const prep3 = await session.prepareRequest(HEADER, [
      { kind: "text", text: "Continue" },
    ]);
    expect(prep3.status).toBe("ready");
    expect(provider.countCalls).toBe(countBefore);
  });

  test("handles governance operations, PlanMirror write-through without silent overwrite, and consolidation approval gate", async () => {
    const store = new InMemorySessionStore();
    const provider = new MockProviderAdapter();
    const summarizer = new DeterministicSummarizer();
    const mirror = new InMemoryPlanMirror("External file content before open");
    const rejectGov = new ScriptedGovernancePort({
      approveConsolidation: false,
    });
    const clock = new ManualClock(1_000);

    const session = await ContextSession.open({
      sessionId: asSessionId("sess-gov"),
      store,
      provider,
      summarizer,
      governance: rejectGov,
      planMirror: mirror,
      clock,
      idGenerator: createSequentialIdGenerator(),
      budget: { ...DEFAULT_BUDGET_CONFIG, lessonsCap: 40, pinsSoftCap: 10 },
    });

    // PlanMirror.read() NEVER silently overwrites Living Plan on open
    expect(session.state.livingPlan).toBeNull();

    // Explicit updatePlan writes through to PlanMirror
    await session.updatePlan("Plan v1", "Initial architecture");
    expect(session.state.livingPlan?.revision).toBe(1);
    expect(await mirror.read()).toBe("Plan v1");
    expect(mirror.writes).toHaveLength(1);

    // Model-proposed distilled pin stays derived until approved
    const propId = await session.proposeDistilledPin({
      sourceText: "Always validate schema versions at the store boundary.",
    });
    expect(session.state.pins.size).toBe(0);
    expect(session.state.proposals.get(propId)?.status).toBe("proposed");

    await session.approveProposal(propId);
    expect(session.state.pins.size).toBe(1);

    // Add second user pin and close task -> both promote to Zone 3
    await session.pin({
      kind: "verbatim",
      content: "Use UTC epoch milliseconds for all timestamps.",
    });
    const closeResult = await session.closeTask({
      outcome: "completed",
      stubLine: "Task 1 done",
    });
    expect(closeResult.promotedPinIds).toHaveLength(2);
    // closeTask MUST NEVER invoke SummarizationPort
    expect(summarizer.calls.filter((c) => c.op === "compactSpan")).toHaveLength(
      0,
    );

    // Consolidation soft-cap advisory appears on prepareRequest
    await session.startTask("Task 2");
    const prep = await session.prepareRequest(HEADER);
    expect(prep.status).toBe("ready");
    expect(
      prep.advisories.some((a) => a.kind === "ConsolidationSuggestedAdvisory"),
    ).toBe(true);

    // consolidatePins respects rejection from GovernancePort (zero mutation)
    const rejectedCons = await session.consolidatePins();
    expect(rejectedCons.committed).toBe(false);
    expect(rejectGov.presentedDiffs).toHaveLength(1);
    expect(
      [...session.state.pins.values()].filter((p) => p.status === "active"),
    ).toHaveLength(2);

    // Explicit approval commits consolidation
    const approvedCons = await session.consolidatePins({ approved: true });
    expect(approvedCons.committed).toBe(true);
    expect(
      [...session.state.pins.values()].filter((p) => p.status === "active"),
    ).toHaveLength(1);

    // Lesson cap blocks silent eviction
    await session.addLesson("A".repeat(120)); // 30 tokens <= 40
    await expect(session.addLesson("B".repeat(120))).rejects.toThrow(
      LessonCapExceededError,
    );
  });

  test("handles model switch mid-session (surfacing BudgetConflict if smaller window fails headroom) and lean handoff round-trip", async () => {
    const store = new InMemorySessionStore();
    const bigProvider = new MockProviderAdapter({
      modelId: "big-model",
      maxContextWindow: 100_000,
    });
    const smallProvider = new MockProviderAdapter({
      modelId: "tiny-model",
      maxContextWindow: 2_500,
    });
    const summarizer = new DeterministicSummarizer();
    const clock = new ManualClock(1_000);

    const child = await ContextSession.open({
      sessionId: asSessionId("child-1"),
      store,
      provider: bigProvider,
      summarizer,
      clock,
      idGenerator: createSequentialIdGenerator(),
      budget: {
        ...DEFAULT_BUDGET_CONFIG,
        outputReserve: 500,
        minWorkingHeadroom: 1_000,
      },
    });

    await child.updatePlan("Deliver module X", "Scope");
    await child.pin({ kind: "verbatim", content: "P".repeat(5_000) }); // 1250 tokens
    await child.closeTask({ outcome: "completed", stubLine: "Module X built" });

    // Switch to tiny-model -> 2500 - 500 - ~1260 < 1000 minWorkingHeadroom -> BudgetConflict!
    const switched = child.switchProvider(smallProvider);
    const blocked = await switched.prepareRequest(HEADER);
    expect(blocked.status).toBe("blocked");
    if (blocked.status === "blocked") {
      expect(blocked.reason.kind).toBe("BudgetConflict");
    }

    // Export lean handoff and ingest into a parent session
    const bundle = child.exportHandoff({ summaryLine: "Child finished X" });
    const parent = await ContextSession.open({
      sessionId: asSessionId("parent-1"),
      store,
      provider: bigProvider,
      summarizer,
      clock,
      idGenerator: createSequentialIdGenerator(500),
    });

    const ingested = await parent.ingestHandoff(bundle);
    expect(ingested.proposalIds).toHaveLength(1);
    expect(parent.state.pins.size).toBe(0); // Still requires approval!
    expect(parent.state.stubs.size).toBe(1);

    // Restore archived task into child's next task
    const nextTaskId = await child.startTask("Follow-up");
    expect(nextTaskId).toBeTruthy();
    const archivedTaskId = child.state.taskOrder[0];
    expect(archivedTaskId).toBeDefined();
    if (archivedTaskId !== undefined) {
      await child.recordTurn({
        kind: "user_turn",
        turnId: asTurnId("follow-u1"),
        content: [{ kind: "text", text: "Check" }],
        timestamp: clock.advance(100),
      });
      // Record a turn in task 1 wasn't present, so restore works when turns exist — verify error on empty archived task
      await expect(
        child.restore(makeArchiveRef(asSessionId("child-1"), archivedTaskId)),
      ).rejects.toThrow();
    }
  });
});
