import { describe, expect, test } from "bun:test";
import {
  DeterministicSummarizer,
  InMemorySessionStore,
  ManualClock,
  MockProviderAdapter,
} from "../../src/adapters/memory/index.js";
import {
  asSessionId,
  asTurnId,
  ContextSession,
  DEFAULT_BUDGET_CONFIG,
  type HarnessHeader,
  InvariantViolationError,
  inspectSession,
} from "../../src/core/index.js";
import { createSequentialIdGenerator } from "../../src/core/ports/runtime.js";

const HEADER: HarnessHeader = { systemPrompt: "Runtime controls test" };

describe("Track 1: Runtime budget/policy controls & inspect() snapshot", () => {
  test("updateBudget resolves a BudgetConflict mid-session and rejects invalid negative budgets", async () => {
    const store = new InMemorySessionStore();
    const provider = new MockProviderAdapter({ maxContextWindow: 4_000 });
    const clock = new ManualClock(1_000);

    const session = await ContextSession.open({
      sessionId: asSessionId("rt-budget"),
      store,
      provider,
      summarizer: new DeterministicSummarizer(),
      clock,
      idGenerator: createSequentialIdGenerator(),
      budget: {
        ...DEFAULT_BUDGET_CONFIG,
        outputReserve: 500,
        minWorkingHeadroom: 2_500,
      },
    });

    await session.pin({ kind: "verbatim", content: "P".repeat(5_000) }); // 1,250 tokens
    await session.closeTask({ outcome: "completed", stubLine: "Task 1" });
    await session.startTask("Task 2");

    // 4000 - 500 - ~1280 = ~2220 < 2500 -> BudgetConflict
    const blocked = await session.prepareRequest(HEADER);
    expect(blocked.status).toBe("blocked");
    if (blocked.status === "blocked") {
      expect(blocked.reason.kind).toBe("BudgetConflict");
    }

    // Reject invalid budget patch without mutating state
    await expect(
      session.updateBudget({ minWorkingHeadroom: -10 }),
    ).rejects.toThrow(InvariantViolationError);

    // Lower minWorkingHeadroom explicitly -> now unblocked cleanly!
    const nextBudget = await session.updateBudget({
      minWorkingHeadroom: 1_500,
    });
    expect(nextBudget.minWorkingHeadroom).toBe(1_500);

    const ready = await session.prepareRequest(HEADER);
    expect(ready.status).toBe("ready");
  });

  test("setApprovalMode and setColdCacheMode switch session policies mid-session deterministically", async () => {
    const store = new InMemorySessionStore();
    const provider = new MockProviderAdapter({ cacheTTLMs: 60_000 });
    const clock = new ManualClock(1_000);

    const session = await ContextSession.open({
      sessionId: asSessionId("rt-policy"),
      store,
      provider,
      summarizer: new DeterministicSummarizer(),
      clock,
      idGenerator: createSequentialIdGenerator(),
      approvalMode: "strict",
      coldCacheMode: "advisory",
      budget: { ...DEFAULT_BUDGET_CONFIG, coldCacheThresholdTokens: 50 },
    });

    await session.proposePin({
      kind: "distilled",
      content: "Stepping away from desk rule",
    });

    // Strict mode: proposal hidden from Zone 4
    const strictPrep = await session.prepareRequest(HEADER);
    expect(strictPrep.status).toBe("ready");
    if (strictPrep.status === "ready") {
      expect(strictPrep.projection.zone4WorkingMaterial).toEqual([]);
    }

    // Switch to provisional mode (e.g. handing off to unattended cloud run)
    await session.setApprovalMode("provisional");
    expect(session.state.approvalMode).toBe("provisional");
    const provPrep = await session.prepareRequest(HEADER);
    expect(provPrep.status).toBe("ready");
    if (provPrep.status === "ready") {
      expect(provPrep.projection.zone4WorkingMaterial).toHaveLength(1);
      expect(provPrep.projection.zone4WorkingMaterial[0]?.kind).toBe(
        "provisional_proposal",
      );
    }

    // Add working material, switch to confirm cold-cache mode, advance clock past TTL -> blocks!
    await session.recordTurn({
      kind: "user_turn",
      turnId: asTurnId("u1"),
      content: [{ kind: "text", text: "W".repeat(400) }], // 100 tok >= 50
      timestamp: clock.advance(1_000),
    });
    await session.prepareRequest(HEADER);
    await session.setColdCacheMode("confirm");
    clock.advance(120_000);

    const blockedCold = await session.prepareRequest(HEADER);
    expect(blockedCold.status).toBe("blocked");
    if (blockedCold.status === "blocked") {
      expect(blockedCold.reason.kind).toBe("ColdCacheConfirmation");
    }
  });

  test("inspect() returns complete read-only HUD snapshot including separated consolidated/in-place pins and cumulative usage", async () => {
    const store = new InMemorySessionStore();
    const provider = new MockProviderAdapter({ modelId: "claude-sonnet" });
    const clock = new ManualClock(1_000);

    const session = await ContextSession.open({
      sessionId: asSessionId("rt-inspect"),
      store,
      provider,
      summarizer: new DeterministicSummarizer(),
      clock,
      idGenerator: createSequentialIdGenerator(),
      initialTaskTitle: "Task Alpha",
    });

    await session.updatePlan("Deliver HUD snapshot", "Observability");
    await session.pin({ kind: "verbatim", content: "Task 1 settled pin" });
    await session.addLesson("Always track cacheReadTokens");
    await session.recordResponse(
      {
        kind: "assistant_turn",
        turnId: asTurnId("a1"),
        content: [{ kind: "text", text: "Done alpha" }],
        timestamp: clock.advance(1_000),
      },
      {
        inputTokens: 1_000,
        outputTokens: 200,
        cacheReadTokens: 600,
        cacheWriteTokens: 400,
      },
    );
    await session.closeTask({ outcome: "completed", stubLine: "Alpha done" });

    await session.startTask("Task Beta");
    await session.pin({ kind: "distilled", content: "Task 2 in-place pin" });
    await session.proposePin({
      kind: "distilled",
      content: "Pending proposal",
    });
    await session.recordResponse(
      {
        kind: "assistant_turn",
        turnId: asTurnId("a2"),
        content: [{ kind: "text", text: "Working on beta" }],
        timestamp: clock.advance(1_000),
      },
      {
        inputTokens: 800,
        outputTokens: 150,
        cacheReadTokens: 500,
      },
    );
    await session.prepareRequest(HEADER);

    const snap = session.inspect();
    expect(snap).toEqual(inspectSession(session.state));
    expect(snap.sessionId).toBe(asSessionId("rt-inspect"));
    expect(snap.activeTask?.title).toBe("Task Beta");
    expect(snap.taskCount).toBe(2);
    expect(snap.livingPlan?.revision).toBe(1);
    expect(snap.consolidatedPins).toHaveLength(1);
    expect(snap.inPlacePins).toHaveLength(1);
    expect(snap.activeLessons).toHaveLength(1);
    expect(snap.activeStubs).toHaveLength(1);
    expect(snap.pendingProposals).toHaveLength(1);
    expect(snap.lastModelId).toBe("claude-sonnet");
    expect(snap.lastPrefixFingerprint).not.toBeNull();
    expect(snap.cumulativeUsage).toEqual({
      inputTokens: 1_800,
      outputTokens: 350,
      cacheReadTokens: 1_100,
      cacheWriteTokens: 400,
      recordedTurnCount: 2,
    });
  });
});

describe("R2-04: switchProvider returns a handle sharing the original's queue and state", () => {
  async function openSwitchable() {
    const clock = new ManualClock(1_000);
    const session = await ContextSession.open({
      sessionId: asSessionId("rt-switch"),
      store: new InMemorySessionStore(),
      provider: new MockProviderAdapter({ modelId: "first" }),
      summarizer: new DeterministicSummarizer(),
      clock,
      idGenerator: createSequentialIdGenerator(),
    });
    return { session, clock };
  }

  test("a switch while a recordTurn is still in flight leaves both handles writable and consistent", async () => {
    const { session, clock } = await openSwitchable();
    const pending = session.recordTurn({
      kind: "user_turn",
      turnId: asTurnId("u1"),
      content: [{ kind: "text", text: "not awaited" }],
      timestamp: clock.advance(10),
    });
    const switched = session.switchProvider(
      new MockProviderAdapter({ modelId: "second" }),
    );
    await switched.recordTurn({
      kind: "assistant_turn",
      turnId: asTurnId("a1"),
      content: [{ kind: "text", text: "after switch" }],
      timestamp: clock.advance(10),
    });
    await pending;
    expect((await switched.prepareRequest(HEADER)).status).toBe("ready");
    expect(switched.state).toBe(session.state);
    expect([...switched.state.turns.keys()]).toEqual([
      asTurnId("u1"),
      asTurnId("a1"),
    ]);

    // The original handle stays writable and serialised with the new one.
    await Promise.all([
      session.recordTurn({
        kind: "user_turn",
        turnId: asTurnId("u2"),
        content: [{ kind: "text", text: "old handle" }],
        timestamp: clock.advance(10),
      }),
      switched.recordTurn({
        kind: "assistant_turn",
        turnId: asTurnId("a2"),
        content: [{ kind: "text", text: "new handle" }],
        timestamp: clock.advance(10),
      }),
    ]);
    expect(session.state.turns.size).toBe(4);
    expect(switched.state).toBe(session.state);
  });
});
