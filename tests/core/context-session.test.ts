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
  ConcurrencyConflictError,
  LessonCapExceededError,
} from "../../src/core/domain/errors.js";
import type { PinSupersededEvent } from "../../src/core/domain/events.js";
import {
  asSessionId,
  asToolCallId,
  asTurnId,
  type LessonId,
  makeArchiveRef,
  type TurnId,
} from "../../src/core/domain/ids.js";
import { restoreStateFromSnapshot } from "../../src/core/domain/snapshot.js";
import type { HarnessHeader } from "../../src/core/domain/types.js";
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

  test("readArchive performs pure read-only lookup (zero events appended, works without active task)", async () => {
    const store = new InMemorySessionStore();
    const provider = new MockProviderAdapter();
    const summarizer = new DeterministicSummarizer();
    const clock = new ManualClock(1_000);
    const sessionId = asSessionId("sess-readonly");

    const session = await ContextSession.open({
      sessionId,
      store,
      provider,
      summarizer,
      clock,
      idGenerator: createSequentialIdGenerator(),
    });
    const taskId = session.state.activeTaskId;
    if (taskId === null) throw new Error("expected active task");

    await session.recordResponse({
      kind: "assistant_turn",
      turnId: asTurnId("t1"),
      content: [{ kind: "text", text: "ALPHA_KEY=42\nBETA_KEY=99" }],
      timestamp: clock.advance(100),
    });
    await session.closeTask({
      outcome: "completed",
      stubLine: "Finished alpha/beta",
    });

    // No active task right now, and eventCount must not change on readArchive
    expect(session.state.activeTaskId).toBeNull();
    const seqBefore = session.state.lastSeq;
    const resolved = session.readArchive(makeArchiveRef(sessionId, taskId), {
      query: "BETA_KEY",
    });
    expect(resolved.content).toContain("BETA_KEY=99");
    expect(session.state.lastSeq).toBe(seqBefore);
    expect(session.inspect().restoredSpanCount).toBe(0);
  });

  test("prepareRequest does not escalate to Stage-2 LLM compaction when Stage-1 skips solely for cache_write_unamortized (with async countTokens)", async () => {
    const store = new InMemorySessionStore();
    const summarizer = new DeterministicSummarizer();
    const baseProvider = new MockProviderAdapter({
      maxContextWindow: 40_000,
    });
    const async25xProvider: typeof baseProvider = Object.assign(
      Object.create(Object.getPrototypeOf(baseProvider)),
      baseProvider,
      {
        capabilities: {
          ...baseProvider.capabilities,
          cacheWriteToReadRatio: 25,
        },
        async countTokens(text: string): Promise<number> {
          await Promise.resolve();
          return Math.ceil(text.length / 4);
        },
      },
    );
    const clock = new ManualClock(1_000);
    const session = await ContextSession.open({
      sessionId: asSessionId("sess-no-stage2-escalation"),
      store,
      provider: async25xProvider,
      summarizer,
      clock,
      idGenerator: createSequentialIdGenerator(),
      budget: {
        ...DEFAULT_BUDGET_CONFIG,
        compactionThreshold: 6_000,
        maskRecencyTurns: 1,
        minMaskTargetTokens: 200,
        minReclaimTokens: 500,
        compactionKeepRecentTurns: 1,
      },
    });

    // Turn 1 (stale): 4,000 tok reclaimable
    await session.recordResponse({
      kind: "tool_exchange",
      turnId: asTurnId("t1"),
      toolUses: [
        {
          kind: "tool_use",
          toolCallId: asToolCallId("c1"),
          name: "read_file",
          input: { path: "a.ts" },
        },
      ],
      toolResults: [
        {
          kind: "tool_result",
          toolCallId: asToolCallId("c1"),
          content: "A".repeat(16_000),
        },
      ],
      timestamp: clock.advance(100),
    });
    // Turn 2 (recency suffix): 3,000 tok -> 3,000 * 24 = 72,000 > 4,000 * 4 = 16,000 -> Stage-1 unamortized!
    // Total working = ~7,000 tok > 0.3 * 20,000 (6,000) triggers voluntary compaction (NOT hard overflow)
    await session.recordResponse({
      kind: "tool_exchange",
      turnId: asTurnId("t2"),
      toolUses: [
        {
          kind: "tool_use",
          toolCallId: asToolCallId("c2"),
          name: "read_file",
          input: { path: "b.ts" },
        },
      ],
      toolResults: [
        {
          kind: "tool_result",
          toolCallId: asToolCallId("c2"),
          content: "B".repeat(12_000),
        },
      ],
      timestamp: clock.advance(100),
    });

    const prepared = await session.prepareRequest(HEADER, undefined, {
      autoCompact: true,
    });
    expect(prepared.status).toBe("ready");
    // Neither Stage-1 nor Stage-2 should have fired!
    expect(session.inspect().maskBatchCount).toBe(0);
    expect(session.inspect().compactionCount).toBe(0);
    expect(summarizer.calls.length).toBe(0);
  });

  test("prepareRequest does not invoke Stage-2 LLM compaction when forced Stage-1 completely resolves hard working_material_overflow", async () => {
    const store = new InMemorySessionStore();
    const summarizer = new DeterministicSummarizer();
    const provider = new MockProviderAdapter({
      maxContextWindow: 12_000,
    });
    const clock = new ManualClock(1_000);
    const session = await ContextSession.open({
      sessionId: asSessionId("sess-stage1-resolves-hard-overflow"),
      store,
      provider,
      summarizer,
      clock,
      idGenerator: createSequentialIdGenerator(),
      budget: {
        ...DEFAULT_BUDGET_CONFIG,
        compactionThreshold: 5_000,
        minWorkingHeadroom: 1_000,
        maskRecencyTurns: 1,
        minMaskTargetTokens: 200,
        minReclaimTokens: 500,
        compactionKeepRecentTurns: 1,
      },
    });

    // Turn 1 (stale): huge 14,000-tok tool result -> exceeds 12,000 window (hard working_material_overflow)
    await session.recordResponse({
      kind: "tool_exchange",
      turnId: asTurnId("t1"),
      toolUses: [
        {
          kind: "tool_use",
          toolCallId: asToolCallId("c1"),
          name: "read_file",
          input: { path: "giant.log" },
        },
      ],
      toolResults: [
        {
          kind: "tool_result",
          toolCallId: asToolCallId("c1"),
          content: "L".repeat(56_000),
        },
      ],
      timestamp: clock.advance(100),
    });
    // Turn 2 (recency): small 500-tok turn so after masking Turn 1, working tokens are well below compactionThreshold (5,000)
    await session.recordResponse({
      kind: "assistant_turn",
      turnId: asTurnId("t2"),
      content: [{ kind: "text", text: "Analyzed log." }],
      timestamp: clock.advance(100),
    });

    const prepared = await session.prepareRequest(HEADER, undefined, {
      autoCompact: true,
    });
    expect(prepared.status).toBe("ready");
    // Stage-1 resolved the hard overflow cleanly — Stage-2 must NOT fire!
    expect(session.inspect().maskBatchCount).toBe(1);
    expect(session.inspect().compactionCount).toBe(0);
    expect(summarizer.calls.length).toBe(0);
  });

  test("supersedePin keeps a caller-supplied excerptRange through the event, replay and a snapshot reload", async () => {
    const store = new InMemorySessionStore();
    const provider = new MockProviderAdapter();
    const summarizer = new DeterministicSummarizer();
    const clock = new ManualClock(1_000);
    const sessionId = asSessionId("sess-supersede-range");
    const excerptRange = { start: 3, end: 9 };

    const session = await ContextSession.open({
      sessionId,
      store,
      provider,
      summarizer,
      clock,
      idGenerator: createSequentialIdGenerator(),
    });
    const oldPinId = await session.pin({
      kind: "verbatim",
      content: "tick_size is 0.01",
    });
    const newPinId = await session.supersedePin(oldPinId, {
      kind: "verbatim",
      content: "tick_size is 0.05",
      provenance: {
        sourceTurnId: asTurnId("u-range"),
        toolCallId: asToolCallId("tc-range"),
        excerptRange,
      },
      reason: "tick size changed",
    });

    // Persisted event carries the range.
    const events = await store.loadEvents(sessionId);
    const superseded = events.find(
      (e): e is PinSupersededEvent => e.type === "PinSuperseded",
    );
    expect(superseded?.provenance.excerptRange).toEqual(excerptRange);

    // Live state: the new pin carries it.
    const sourceTaskId = session.state.activeTaskId;
    if (sourceTaskId === null) throw new Error("expected an active task");
    expect(session.state.pins.get(newPinId)?.provenance).toEqual({
      sourceTaskId,
      sourceTurnId: asTurnId("u-range"),
      toolCallId: asToolCallId("tc-range"),
      excerptRange,
    });

    // Replay only (no snapshot saved yet).
    expect(await store.loadSnapshot(sessionId)).toBeNull();
    const replayed = await ContextSession.resume({
      sessionId,
      store,
      provider,
      summarizer,
      clock,
      idGenerator: createSequentialIdGenerator(100),
    });
    expect(replayed.state.pins.get(newPinId)?.provenance.excerptRange).toEqual(
      excerptRange,
    );

    // Snapshot reload: restore from a JSON round-trip of the saved snapshot, and resume
    // through the store (which now loads that snapshot with no tail events to fold).
    const snapshot = await session.saveSnapshot();
    if (snapshot === null) throw new Error("snapshot unsupported");
    const restored = restoreStateFromSnapshot(
      JSON.parse(JSON.stringify(snapshot)),
    );
    expect(restored.pins.get(newPinId)?.provenance.excerptRange).toEqual(
      excerptRange,
    );
    const fromSnapshot = await ContextSession.resume({
      sessionId,
      store,
      provider,
      summarizer,
      clock,
      idGenerator: createSequentialIdGenerator(200),
    });
    expect(fromSnapshot.state.lastSeq).toBe(snapshot.seq);
    expect(
      fromSnapshot.state.pins.get(newPinId)?.provenance.excerptRange,
    ).toEqual(excerptRange);

    // Without a caller range the event stays as before: no excerptRange key at all.
    const thirdPinId = await session.supersedePin(newPinId, {
      kind: "verbatim",
      content: "tick_size is 0.10",
    });
    const latest = (await store.loadEvents(sessionId)).find(
      (e): e is PinSupersededEvent =>
        e.type === "PinSuperseded" && e.newPinId === thirdPinId,
    );
    expect(latest).toBeDefined();
    expect(Object.hasOwn(latest?.provenance ?? {}, "excerptRange")).toBe(false);
  });

  test("addLesson copies the caller's provenance: mutating it afterwards leaves state and replay unchanged", async () => {
    const store = new InMemorySessionStore();
    const provider = new MockProviderAdapter();
    const summarizer = new DeterministicSummarizer();
    const clock = new ManualClock(1_000);
    const sessionId = asSessionId("sess-lesson-provenance");

    const session = await ContextSession.open({
      sessionId,
      store,
      provider,
      summarizer,
      clock,
      idGenerator: createSequentialIdGenerator(),
    });
    const provenance: { sourceTurnId?: TurnId } = {
      sourceTurnId: asTurnId("u1"),
    };
    const lessonId = await session.addLesson("Prefer bun over npm", {
      provenance,
    });

    provenance.sourceTurnId = asTurnId("u-mutated");

    expect(session.state.lessons.get(lessonId)?.provenance).toEqual({
      sourceTurnId: asTurnId("u1"),
    });
    const resumed = await ContextSession.resume({
      sessionId,
      store,
      provider,
      summarizer,
      clock,
      idGenerator: createSequentialIdGenerator(100),
    });
    expect(resumed.state.lessons.get(lessonId)).toEqual(
      session.state.lessons.get(lessonId),
    );
  });

  test("lesson events are built from copies: a caller mutating its arguments while the store is still writing leaves live state equal to replay", async () => {
    // Fold happens before the store serialises; this store lets the caller act in between.
    class PausingStore extends InMemorySessionStore {
      beforeNextAppend: (() => void) | undefined;
      override async appendEvents(
        ...args: Parameters<InMemorySessionStore["appendEvents"]>
      ): Promise<void> {
        const hook = this.beforeNextAppend;
        this.beforeNextAppend = undefined;
        hook?.();
        await new Promise((wake) => setTimeout(wake, 20));
        return super.appendEvents(...args);
      }
    }
    const store = new PausingStore();
    const provider = new MockProviderAdapter();
    const summarizer = new DeterministicSummarizer();
    const clock = new ManualClock(1_000);
    const sessionId = asSessionId("sess-lesson-in-flight");
    const session = await ContextSession.open({
      sessionId,
      store,
      provider,
      summarizer,
      clock,
      idGenerator: createSequentialIdGenerator(),
    });
    const l1 = await session.addLesson("Lesson one");
    const l2 = await session.addLesson("Lesson two");

    // addLesson: provenance and replacesLessonIds.
    const provenance: { sourceTurnId?: TurnId } = {
      sourceTurnId: asTurnId("u1"),
    };
    const replaces: LessonId[] = [l1];
    store.beforeNextAppend = () => {
      provenance.sourceTurnId = asTurnId("u2");
      replaces[0] = l2;
    };
    const l3 = await session.addLesson("Lesson three", {
      provenance,
      replacesLessonIds: replaces,
    });

    // proposeLesson: the payload's replacesLessonIds.
    const proposed: LessonId[] = [l2];
    store.beforeNextAppend = () => {
      proposed[0] = l3;
    };
    const propA = await session.proposeLesson("Lesson four", {
      replacesLessonIds: proposed,
    });
    await session.approveProposal(propA);

    // approveProposal: the edits' replacesLessonIds.
    const propB = await session.proposeLesson("Lesson five");
    const edited: LessonId[] = [l3];
    store.beforeNextAppend = () => {
      edited[0] = l1;
    };
    await session.approveProposal(propB, { replacesLessonIds: edited });

    expect(session.state.lessons.get(l3)?.provenance).toEqual({
      sourceTurnId: asTurnId("u1"),
    });
    expect(
      [...session.state.lessons.values()].map((l) => [l.lessonId, l.status]),
    ).toEqual([
      [l1, "replaced"],
      [l2, "replaced"],
      [l3, "replaced"],
      [expect.any(String), "active"],
      [expect.any(String), "active"],
    ]);
    const resumed = await ContextSession.resume({
      sessionId,
      store,
      provider,
      summarizer,
      clock,
      idGenerator: createSequentialIdGenerator(100),
    });
    expect([...resumed.state.lessons.values()]).toEqual([
      ...session.state.lessons.values(),
    ]);
    expect([...resumed.state.proposals.values()]).toEqual([
      ...session.state.proposals.values(),
    ]);
  });
});

describe("R2-06: a PlanMirror write is best-effort after the commit", () => {
  class FailingMirror {
    writes = 0;
    async read(): Promise<string | null> {
      return null;
    }
    async write(): Promise<void> {
      this.writes += 1;
      throw new Error("mirror disk full");
    }
  }

  test("updatePlan, open and a plan approval resolve; the failure is reported once as an advisory", async () => {
    const store = new InMemorySessionStore();
    const mirror = new FailingMirror();
    const clock = new ManualClock(1_000);
    const session = await ContextSession.open({
      sessionId: asSessionId("sess-mirror-fail"),
      store,
      provider: new MockProviderAdapter(),
      summarizer: new DeterministicSummarizer(),
      clock,
      idGenerator: createSequentialIdGenerator(),
      planMirror: mirror,
      initialPlan: { content: "Plan 1", reason: "start" },
    });

    await session.updatePlan("Plan 2", "scope grew");
    const proposalId = await session.proposePlanUpdate("Plan 3", "approved");
    await session.approveProposal(proposalId);
    // Three revisions, plus retries of the failed one before later operations
    // (updatePlan, proposePlanUpdate; approveProposal falls in the backoff gap).
    expect(mirror.writes).toBe(5);

    const events = await store.loadEvents(asSessionId("sess-mirror-fail"));
    const planEvents = events.filter((e) => e.type === "PlanUpdated");
    expect(planEvents).toHaveLength(1);
    expect("mirrorSynced" in (planEvents[0] ?? {})).toBe(false);
    expect(session.state.livingPlan?.revision).toBe(3);

    const first = await session.prepareRequest(HEADER);
    const failures = first.advisories.filter(
      (a) => a.kind === "PlanMirrorWriteFailedAdvisory",
    );
    expect(
      failures.map(
        (a) => a.kind === "PlanMirrorWriteFailedAdvisory" && a.revision,
      ),
    ).toEqual([1, 2, 3]);
    expect(failures[0]).toMatchObject({ error: "mirror disk full" });

    const second = await session.prepareRequest(HEADER);
    expect(
      second.advisories.some((a) => a.kind === "PlanMirrorWriteFailedAdvisory"),
    ).toBe(false);
  });

  test("a working mirror still receives every revision and no advisory appears", async () => {
    const mirror = new InMemoryPlanMirror();
    const session = await ContextSession.open({
      sessionId: asSessionId("sess-mirror-ok"),
      store: new InMemorySessionStore(),
      provider: new MockProviderAdapter(),
      summarizer: new DeterministicSummarizer(),
      clock: new ManualClock(1_000),
      idGenerator: createSequentialIdGenerator(),
      planMirror: mirror,
    });
    await session.updatePlan("Plan A", "start");
    expect(mirror.writes.at(-1)?.content).toBe("Plan A");
    const prepared = await session.prepareRequest(HEADER);
    expect(
      prepared.advisories.some(
        (a) => a.kind === "PlanMirrorWriteFailedAdvisory",
      ),
    ).toBe(false);
  });
});

describe("R2-07: caller-owned payloads are copied into events", () => {
  class PausingStore extends InMemorySessionStore {
    beforeNextAppend: (() => void) | undefined;
    override async appendEvents(
      ...args: Parameters<InMemorySessionStore["appendEvents"]>
    ): Promise<void> {
      const hook = this.beforeNextAppend;
      this.beforeNextAppend = undefined;
      hook?.();
      await new Promise((wake) => setTimeout(wake, 5));
      return super.appendEvents(...args);
    }
  }

  test("a host mutating its turn group, usage telemetry or pin excerptRange mid-append leaves live state equal to replay", async () => {
    const store = new PausingStore();
    const provider = new MockProviderAdapter();
    const summarizer = new DeterministicSummarizer();
    const clock = new ManualClock(1_000);
    const sessionId = asSessionId("sess-r2-07");
    const session = await ContextSession.open({
      sessionId,
      store,
      provider,
      summarizer,
      clock,
      idGenerator: createSequentialIdGenerator(),
      controllerMode: "autonomous",
    });

    const message = {
      kind: "user_turn" as const,
      turnId: asTurnId("u1"),
      content: [{ kind: "text" as const, text: "original" }],
      timestamp: clock.advance(10),
    };
    const usage = { inputTokens: 10, outputTokens: 5 };
    store.beforeNextAppend = () => {
      message.content[0] = { kind: "text", text: "mutated after recordTurn" };
      usage.inputTokens = 999;
    };
    await session.recordTurn(message, usage);

    const tool = {
      kind: "tool_exchange" as const,
      turnId: asTurnId("t1"),
      toolUses: [
        {
          kind: "tool_use" as const,
          toolCallId: asToolCallId("c1"),
          name: "edit",
          input: { path: "a.ts" },
        },
      ],
      toolResults: [
        {
          kind: "tool_result" as const,
          toolCallId: asToolCallId("c1"),
          content: "ok",
        },
      ],
      timestamp: clock.advance(10),
    };
    store.beforeNextAppend = () => {
      (tool.toolUses[0]?.input as { path: string }).path = "b.ts";
    };
    await session.recordTurn(tool);

    const range = { start: 0, end: 4 };
    store.beforeNextAppend = () => {
      range.end = 99;
    };
    const pinId = await session.pin({
      kind: "verbatim",
      content: "pinned",
      provenance: { sourceTurnId: asTurnId("u1"), excerptRange: range },
    });
    range.end = 4;
    store.beforeNextAppend = () => {
      range.start = 7;
    };
    const proposalId = await session.proposePin({
      kind: "verbatim",
      content: "proposed",
      provenance: { excerptRange: range },
    });
    range.start = 0;
    store.beforeNextAppend = () => {
      range.end = 42;
    };
    const newPinId = await session.supersedePin(pinId, {
      kind: "verbatim",
      content: "superseded",
      provenance: { excerptRange: range },
    });

    expect(session.state.turns.get(asTurnId("u1"))?.turnGroup).toMatchObject({
      content: [{ kind: "text", text: "original" }],
    });
    expect(session.state.turns.get(asTurnId("u1"))?.usageTelemetry).toEqual({
      inputTokens: 10,
      outputTokens: 5,
    });
    expect(session.state.pins.get(pinId)?.provenance.excerptRange).toEqual({
      start: 0,
      end: 4,
    });

    const resumed = await ContextSession.resume({
      sessionId,
      store,
      provider,
      summarizer,
      clock,
      idGenerator: createSequentialIdGenerator(100),
    });
    expect([...resumed.state.turns.values()]).toEqual([
      ...session.state.turns.values(),
    ]);
    expect([...resumed.state.pins.values()]).toEqual([
      ...session.state.pins.values(),
    ]);
    expect(resumed.state.proposals.get(proposalId)).toEqual(
      session.state.proposals.get(proposalId),
    );
    expect(resumed.state.pins.get(newPinId)).toEqual(
      session.state.pins.get(newPinId),
    );
  });
});

describe("R2-07: copies are taken when the call is made", () => {
  test("a turn group mutated while recordTurn starts a task is stored as it was validated", async () => {
    class PausingStore extends InMemorySessionStore {
      beforeNextAppend: (() => void) | undefined;
      override async appendEvents(
        ...args: Parameters<InMemorySessionStore["appendEvents"]>
      ): Promise<void> {
        const hook = this.beforeNextAppend;
        this.beforeNextAppend = undefined;
        hook?.();
        await new Promise((wake) => setTimeout(wake, 5));
        return super.appendEvents(...args);
      }
    }
    const store = new PausingStore();
    const sessionId = asSessionId("sess-r2-07-task");
    const session = await ContextSession.open({
      sessionId,
      store,
      provider: new MockProviderAdapter(),
      summarizer: new DeterministicSummarizer(),
      clock: new ManualClock(1_000),
      idGenerator: createSequentialIdGenerator(),
      startInitialTask: false,
    });
    const group = {
      kind: "user_turn" as const,
      turnId: asTurnId("u1"),
      content: [{ kind: "text" as const, text: "valid" }],
      timestamp: 2_000,
    };
    store.beforeNextAppend = () => {
      // During the TaskStarted append that recordTurn makes first.
      (group as { turnId: string }).turnId = "  ";
      group.timestamp = Number.NaN;
    };
    await session.recordTurn(group);
    const stored = (await store.loadEvents(sessionId)).find(
      (e) => e.type === "TurnRecorded",
    );
    expect(stored).toMatchObject({
      turnGroup: { turnId: "u1", timestamp: 2_000 },
    });
    expect(session.state.turns.has(asTurnId("u1"))).toBe(true);
  });

  test("approveProposal counts and stores the same lesson edits", async () => {
    let release: () => void = () => undefined;
    const provider = new MockProviderAdapter({
      countTokens: async (text) => {
        await new Promise<void>((wake) => {
          release = wake;
        });
        return Math.ceil(text.length / 4);
      },
    });
    const session = await ContextSession.open({
      sessionId: asSessionId("sess-r2-07-edits"),
      store: new InMemorySessionStore(),
      provider,
      summarizer: new DeterministicSummarizer(),
      clock: new ManualClock(1_000),
      idGenerator: createSequentialIdGenerator(),
    });
    const proposalId = await session.proposeLesson("original lesson");
    const edits = { editedContent: "short" };
    const approval = session.approveProposal(proposalId, edits);
    await new Promise((wake) => setTimeout(wake, 5));
    edits.editedContent = "L".repeat(4_000);
    release();
    await approval;
    const lesson = [...session.state.lessons.values()][0];
    expect(lesson).toMatchObject({ content: "short", tokenCount: 2 });
  });
});

describe("R2-10: the consolidation diff keeps the summarizer's rationale", () => {
  test.each([false, true])(
    "includeStubs %p: rationale reaches the diff; rangeStub only with stubs",
    async (includeStubs) => {
      const summarizer = new DeterministicSummarizer({
        onDraftConsolidation: (input) => ({
          mergedPins: [
            {
              content: "merged",
              mergedFrom: input.activePins.map((p) => p.pinId),
            },
          ],
          rangeStub: {
            summaryLine: "rolled",
            rolledUpStubIds: (input.taskStubs ?? []).map((s) => s.stubId),
          },
          rationale: "Both pins state the retry budget.",
        }),
      });
      const governance = new ScriptedGovernancePort();
      const session = await ContextSession.open({
        sessionId: asSessionId("sess-rationale"),
        store: new InMemorySessionStore(),
        provider: new MockProviderAdapter(),
        summarizer,
        governance,
        clock: new ManualClock(1_000),
        idGenerator: createSequentialIdGenerator(),
      });
      await session.pin({ kind: "verbatim", content: "Retry 3 times." });
      await session.pin({ kind: "verbatim", content: "Retry budget is 3." });
      await session.closeTask({ outcome: "completed" });

      const result = await session.consolidatePins({ includeStubs });
      expect(result.committed).toBe(false);
      expect(result.diff.draft.rationale).toBe(
        "Both pins state the retry budget.",
      );
      expect(governance.presentedDiffs[0]?.draft.rationale).toBe(
        "Both pins state the retry budget.",
      );
      expect(result.diff.draft.rangeStub !== undefined).toBe(includeStubs);
    },
  );
});

describe("R2-07 (review L1): every caller object is copied when the call is made", () => {
  test("provenance and id lists mutated while the call waits in the queue are stored as passed", async () => {
    class GatedStore extends InMemorySessionStore {
      gate: Promise<void> | undefined;
      override async appendEvents(
        ...args: Parameters<InMemorySessionStore["appendEvents"]>
      ): Promise<void> {
        const gate = this.gate;
        this.gate = undefined;
        if (gate !== undefined) await gate;
        return super.appendEvents(...args);
      }
    }
    const store = new GatedStore();
    const clock = new ManualClock(1_000);
    const session = await ContextSession.open({
      sessionId: asSessionId("sess-l1"),
      store,
      provider: new MockProviderAdapter(),
      summarizer: new DeterministicSummarizer(),
      clock,
      idGenerator: createSequentialIdGenerator(),
    });
    const oldPin = await session.pin({ kind: "verbatim", content: "old" });
    const lesson = await session.addLesson("lesson");

    let open: () => void = () => undefined;
    store.gate = new Promise<void>((wake) => {
      open = wake;
    });
    const holder = session.recordTurn({
      kind: "user_turn",
      turnId: asTurnId("u1"),
      content: [{ kind: "text", text: "hold the queue" }],
      timestamp: clock.advance(10),
    });

    const pinRange = { start: 1, end: 2 };
    const proposeRange = { start: 3, end: 4 };
    const supersedeRange = { start: 5, end: 6 };
    const replaces = [lesson];
    const calls = Promise.all([
      session.pin({
        kind: "verbatim",
        content: "pinned",
        provenance: { excerptRange: pinRange },
      }),
      session.proposePin({
        kind: "verbatim",
        content: "proposed",
        provenance: { excerptRange: proposeRange },
      }),
      session.supersedePin(oldPin, {
        kind: "verbatim",
        content: "superseded",
        provenance: { excerptRange: supersedeRange },
      }),
      session.proposeLesson("new lesson", { replacesLessonIds: replaces }),
    ]);
    pinRange.start = 99;
    proposeRange.start = 99;
    supersedeRange.start = 99;
    replaces[0] = "lesson-x" as LessonId;
    open();
    await holder;
    const [pinId, proposalId, newPinId, lessonProposal] = await calls;

    expect(session.state.pins.get(pinId)?.provenance.excerptRange).toEqual({
      start: 1,
      end: 2,
    });
    expect(
      session.state.proposals.get(proposalId)?.provenance.excerptRange,
    ).toEqual({ start: 3, end: 4 });
    expect(session.state.pins.get(newPinId)?.provenance.excerptRange).toEqual({
      start: 5,
      end: 6,
    });
    expect(session.state.proposals.get(lessonProposal)?.payload).toMatchObject({
      replacesLessonIds: [lesson],
    });
  });
});

describe("R2-06: a failed PlanMirror write is retried on the next operation", () => {
  class FlakyMirror {
    failuresLeft: number;
    attempts = 0;
    written: number[] = [];
    constructor(failures: number) {
      this.failuresLeft = failures;
    }
    async read(): Promise<string | null> {
      return null;
    }
    async write(plan: { readonly revision: number }): Promise<void> {
      this.attempts += 1;
      if (this.failuresLeft > 0) {
        this.failuresLeft -= 1;
        throw new Error("mirror busy");
      }
      this.written.push(plan.revision);
    }
  }

  async function openWithMirror(mirror: FlakyMirror) {
    const clock = new ManualClock(1_000);
    const session = await ContextSession.open({
      sessionId: asSessionId("sess-mirror-retry"),
      store: new InMemorySessionStore(),
      provider: new MockProviderAdapter(),
      summarizer: new DeterministicSummarizer(),
      clock,
      idGenerator: createSequentialIdGenerator(),
      planMirror: mirror,
    });
    return { session, clock };
  }

  async function op(session: ContextSession, clock: ManualClock, id: string) {
    await session.recordTurn({
      kind: "user_turn",
      turnId: asTurnId(id),
      content: [{ kind: "text", text: "op" }],
      timestamp: clock.advance(10),
    });
  }
  const failures = (r: { readonly advisories: readonly { kind: string }[] }) =>
    r.advisories.filter((a) => a.kind === "PlanMirrorWriteFailedAdvisory")
      .length;

  test("the next operation writes the committed plan, and a resolved failure is not reported", async () => {
    const mirror = new FlakyMirror(1);
    const { session, clock } = await openWithMirror(mirror);
    await session.updatePlan("Plan 1", "start");
    expect(mirror.written).toEqual([]);
    await op(session, clock, "u1");
    expect(mirror.written).toEqual([1]);
    expect(failures(await session.prepareRequest(HEADER))).toBe(0);
  });

  test("a failure still unresolved at the next prepareRequest is reported once", async () => {
    const mirror = new FlakyMirror(2);
    const { session } = await openWithMirror(mirror);
    await session.updatePlan("Plan 1", "start");
    // The retry at the start of this prepareRequest fails too.
    expect(failures(await session.prepareRequest(HEADER))).toBe(1);
    expect(failures(await session.prepareRequest(HEADER))).toBe(0);
  });

  test("a mirror that keeps failing is retried with doubling gaps and reported once", async () => {
    const mirror = new FlakyMirror(1_000);
    const { session, clock } = await openWithMirror(mirror);
    await session.updatePlan("Plan 1", "start");
    for (let i = 1; i <= 15; i += 1) {
      await op(session, clock, `u${i}`);
    }
    // 1 write + retries before operations 1, 3, 7 and 15 (gaps 1, 2, 4, 8).
    expect(mirror.attempts).toBe(5);
    expect(failures(await session.prepareRequest(HEADER))).toBe(1);
  });

  test("a new revision is written at once and resets the retry gap", async () => {
    const mirror = new FlakyMirror(1_000);
    const { session, clock } = await openWithMirror(mirror);
    await session.updatePlan("Plan 1", "start");
    await op(session, clock, "u1"); // retry, fails
    mirror.failuresLeft = 0;
    await session.updatePlan("Plan 2", "next"); // gap: no retry first, then write rev 2
    expect(mirror.written).toEqual([2]);
  });
});

describe("R2-07 (review F1/T1): call-time copies for every session method", () => {
  class GatedStore extends InMemorySessionStore {
    gate: Promise<void> | undefined;
    override async appendEvents(
      ...args: Parameters<InMemorySessionStore["appendEvents"]>
    ): Promise<void> {
      const gate = this.gate;
      this.gate = undefined;
      if (gate !== undefined) await gate;
      return super.appendEvents(...args);
    }
  }

  async function heldSession(
    extra: { readonly controllerMode?: "autonomous" } = {},
  ) {
    const store = new GatedStore();
    const clock = new ManualClock(1_000);
    const session = await ContextSession.open({
      sessionId: asSessionId("sess-f1"),
      store,
      provider: new MockProviderAdapter(),
      summarizer: new DeterministicSummarizer(),
      clock,
      idGenerator: createSequentialIdGenerator(),
      ...extra,
    });
    let turn = 0;
    /** Holds the op queue behind a paused append; returns the release. */
    const hold = () => {
      let open: () => void = () => undefined;
      store.gate = new Promise<void>((wake) => {
        open = wake;
      });
      turn += 1;
      const holder = session.recordTurn({
        kind: "user_turn",
        turnId: asTurnId(`hold${turn}`),
        content: [{ kind: "text", text: "hold the queue" }],
        timestamp: clock.advance(10),
      });
      return async () => {
        open();
        await holder;
      };
    };
    return { session, store, clock, hold };
  }

  test("closeTask stores the options as passed", async () => {
    const { session, hold } = await heldSession();
    const release = hold();
    const options: {
      outcome: "completed" | "abandoned";
      stubLine: string;
    } = { outcome: "completed", stubLine: "original stub" };
    const closing = session.closeTask(options);
    options.outcome = "abandoned";
    options.stubLine = "MUTATED";
    await release();
    const { stubId } = await closing;
    expect(session.state.stubs.get(stubId)).toMatchObject({
      outcome: "completed",
      summaryLine: "original stub",
    });
  });

  test("prepareRequest compiles the header and pending input as passed", async () => {
    const { session, hold } = await heldSession();
    const release = hold();
    const header = { systemPrompt: "original system" };
    const pending = [{ kind: "text" as const, text: "original pending" }];
    const preparing = session.prepareRequest(header, pending);
    header.systemPrompt = "MUTATED";
    pending[0] = { kind: "text", text: "MUTATED" };
    await release();
    const prepared = await preparing;
    if (prepared.status !== "ready") throw new Error("expected ready");
    expect(prepared.projection.zone1Header.systemPrompt).toBe(
      "original system",
    );
    expect(prepared.projection.zone4WorkingMaterial.at(-1)).toMatchObject({
      kind: "pending_input",
      content: [{ text: "original pending" }],
    });
  });

  test("restore uses its options as passed", async () => {
    const { session, clock, hold } = await heldSession();
    await session.recordTurn({
      kind: "user_turn",
      turnId: asTurnId("u1"),
      content: [{ kind: "text", text: "alpha line\nbeta line" }],
      timestamp: clock.advance(10),
    });
    const taskId = session.state.activeTaskId;
    await session.closeTask({ outcome: "completed" });
    await session.startTask();
    const release = hold();
    const options = { query: "alpha" };
    const restoring = session.restore(
      makeArchiveRef(asSessionId("sess-f1"), taskId as never),
      options,
    );
    options.query = "beta";
    await release();
    const restoreId = await restoring;
    const span = session.state.restoredSpans.find(
      (r) => r.restoreId === restoreId,
    );
    expect(span?.content).toContain('query="alpha"');
  });

  test("unpin uses its options as passed", async () => {
    const { session, hold } = await heldSession({
      controllerMode: "autonomous",
    });
    const pinId = await session.pin({ kind: "verbatim", content: "human pin" });
    const release = hold();
    const options: { actor: "human" | "model_autonomous" } = {
      actor: "human",
    };
    const unpinning = session.unpin(pinId, "done", options);
    options.actor = "model_autonomous"; // would be refused on a human pin
    await release();
    await unpinning;
    expect(session.state.pins.get(pinId)?.status).toBe("unpinned");
  });

  test("ingestHandoff uses its bundle and options as passed", async () => {
    const { session, hold } = await heldSession();
    await session.updatePlan("Plan", "start");
    await session.pin({ kind: "verbatim", content: "handed pin" });
    const bundle = session.exportHandoff();
    const release = hold();
    const options = { includePlanProposal: true };
    const pins = bundle.activePins as unknown as { content: string }[];
    const ingesting = session.ingestHandoff(bundle, options);
    options.includePlanProposal = false;
    if (pins[0] !== undefined) pins[0].content = "MUTATED";
    await release();
    const { proposalIds } = await ingesting;
    const payloads = proposalIds.map(
      (id) => session.state.proposals.get(id)?.payload,
    );
    expect(payloads.map((p) => p?.kind)).toContain("plan");
    expect(payloads.find((p) => p?.kind === "pin")?.content).toBe("handed pin");
  });
  test("addLesson and proposePlanUpdate store their objects as passed", async () => {
    const { session, hold } = await heldSession();
    const old = await session.addLesson("old lesson");
    const release = hold();
    const lessonOptions = {
      replacesLessonIds: [old],
      provenance: { sourceTurnId: asTurnId("u-orig") },
    };
    const planProvenance = { sourceTurnId: asTurnId("u-orig") };
    const adding = session.addLesson("new lesson", lessonOptions);
    const proposing = session.proposePlanUpdate("plan", "why", planProvenance);
    lessonOptions.replacesLessonIds = [];
    lessonOptions.provenance.sourceTurnId = asTurnId("u-mut");
    planProvenance.sourceTurnId = asTurnId("u-mut");
    await release();
    const lessonId = await adding;
    const proposalId = await proposing;
    expect(session.state.lessons.get(old)?.status).toBe("replaced");
    expect(session.state.lessons.get(lessonId)?.provenance).toEqual({
      sourceTurnId: asTurnId("u-orig"),
    });
    expect(session.state.proposals.get(proposalId)?.provenance).toMatchObject({
      sourceTurnId: asTurnId("u-orig"),
    });
  });

  test("compactWorkingMaterial uses its options as passed", async () => {
    const { session, clock, hold } = await heldSession();
    await session.updateBudget({
      compactionKeepRecentTurns: 0,
      maskRecencyTurns: 0,
    });
    await session.recordTurn({
      kind: "assistant_turn",
      turnId: asTurnId("a1"),
      content: [{ kind: "text", text: "P".repeat(400) }],
      timestamp: clock.advance(10),
    });
    const release = hold();
    const options = { runStage1: false, runStage2: false };
    const compacting = session.compactWorkingMaterial(options);
    options.runStage2 = true;
    await release();
    expect((await compacting).stage2SpansCompacted).toBe(0);
    expect(session.state.compactions).toHaveLength(0);
  });
});
