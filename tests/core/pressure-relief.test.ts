/**
 * prepareRequest's automatic pressure relief (review 2026-12-22: R2-01, R2-02, R2-03).
 */
import { describe, expect, test } from "bun:test";
import {
  DeterministicSummarizer,
  type DeterministicSummarizerOptions,
  InMemorySessionStore,
  ManualClock,
  MockProviderAdapter,
} from "../../src/adapters/memory/index.js";
import { ContextSession } from "../../src/core/application/context-session.js";
import { TokenCache } from "../../src/core/application/token-cache.js";
import { DEFAULT_BUDGET_CONFIG } from "../../src/core/domain/budget.js";
import {
  asSessionId,
  asToolCallId,
  asTurnId,
} from "../../src/core/domain/ids.js";
import type { HarnessHeader } from "../../src/core/domain/types.js";
import { createSequentialIdGenerator } from "../../src/core/ports/runtime.js";

const HEADER: HarnessHeader = { systemPrompt: "Relief harness." };

async function proseSession(options: {
  readonly maxContextWindow?: number;
  readonly compactionThreshold: number;
  readonly summarizer?: DeterministicSummarizerOptions;
}) {
  const clock = new ManualClock(1_000);
  const summarizer = new DeterministicSummarizer(options.summarizer ?? {});
  const store = new InMemorySessionStore();
  const session = await ContextSession.open({
    sessionId: asSessionId("sess-relief"),
    store,
    provider: new MockProviderAdapter({
      maxContextWindow: options.maxContextWindow ?? 100_000,
    }),
    summarizer,
    clock,
    idGenerator: createSequentialIdGenerator(),
    budget: {
      ...DEFAULT_BUDGET_CONFIG,
      outputReserve: 1_000,
      minWorkingHeadroom: 1_000,
      compactionThreshold: options.compactionThreshold,
      compactionKeepRecentTurns: 1,
    },
  });
  return { session, clock, summarizer, store };
}

async function recordProse(
  session: ContextSession,
  clock: ManualClock,
  count: number,
  chars: number,
  prefix = "p",
): Promise<void> {
  for (let i = 1; i <= count; i += 1) {
    await session.recordTurn({
      kind: i % 2 === 1 ? "user_turn" : "assistant_turn",
      turnId: asTurnId(`${prefix}${i}`),
      content: [{ kind: "text", text: `${i}:${"P".repeat(chars)}` }],
      timestamp: clock.advance(10),
    });
  }
}

describe("R2-01: a Stage-2 summarizer failure", () => {
  const failing: DeterministicSummarizerOptions = {
    onCompactSpan: () => {
      throw new Error("summarizer API down");
    },
  };

  test("returns the compiled ready request plus an advisory when compaction was needed only for the threshold", async () => {
    const { session, clock } = await proseSession({
      compactionThreshold: 1_000,
      summarizer: failing,
    });
    await recordProse(session, clock, 4, 2_000); // ~2,000 tokens: over threshold, fits
    const lastSeq = session.state.lastSeq;

    const prepared = await session.prepareRequest(HEADER);
    expect(prepared.status).toBe("ready");
    const advisory = prepared.advisories.find(
      (a) => a.kind === "CompactionFailedAdvisory",
    );
    expect(advisory).toMatchObject({
      kind: "CompactionFailedAdvisory",
      error: "summarizer API down",
      compactionThreshold: 1_000,
    });
    expect(session.state.compactions).toHaveLength(0);
    // Only the request telemetry was committed.
    expect(session.state.lastSeq).toBe(lastSeq + 1);
  });

  test("still rejects when the request overflows the context window", async () => {
    const { session, clock } = await proseSession({
      maxContextWindow: 3_000,
      compactionThreshold: 1_000,
      summarizer: failing,
    });
    await recordProse(session, clock, 4, 2_000); // ~2,000 + 1,000 reserve + header > 3,000
    await expect(session.prepareRequest(HEADER)).rejects.toThrow(
      "summarizer API down",
    );
  });
});

describe("R2-01: only summarizer errors become an advisory", () => {
  test("a store failure while committing the compaction still rejects", async () => {
    const { session, clock, store } = await proseSession({
      compactionThreshold: 1_000,
    });
    await recordProse(session, clock, 4, 2_000);
    const append = store.appendEvents.bind(store);
    store.appendEvents = async (id, expectedSeq, events) => {
      if (events.some((e) => e.type === "CompactionRecorded")) {
        throw new Error("disk full");
      }
      return append(id, expectedSeq, events);
    };
    await expect(session.prepareRequest(HEADER)).rejects.toThrow("disk full");
  });

  test("compactWorkingMaterial still rejects with the summarizer's own error", async () => {
    const { session, clock } = await proseSession({
      compactionThreshold: 1_000,
      summarizer: {
        onCompactSpan: () => {
          throw new Error("summarizer API down");
        },
      },
    });
    await recordProse(session, clock, 4, 2_000);
    await expect(
      session.compactWorkingMaterial({ runStage1: false }),
    ).rejects.toThrow("summarizer API down");
  });
});

describe("R2-02: counts primed for a pass are handed to that pass", () => {
  async function sessionWithCache(
    id: string,
    tokenCache: TokenCache,
    budget: Partial<typeof DEFAULT_BUDGET_CONFIG> = {},
  ) {
    const clock = new ManualClock(1_000);
    const session = await ContextSession.open({
      sessionId: asSessionId(id),
      store: new InMemorySessionStore(),
      provider: new MockProviderAdapter(),
      summarizer: new DeterministicSummarizer(),
      clock,
      idGenerator: createSequentialIdGenerator(),
      tokenCache,
      budget: { ...DEFAULT_BUDGET_CONFIG, ...budget },
    });
    return { session, clock };
  }

  test("a pass needing more texts than the cache holds still compiles", async () => {
    const { session, clock } = await sessionWithCache(
      "sess-cap",
      new TokenCache({ maxEntriesPerModel: 5 }),
    );
    await recordProse(session, clock, 6, 40);
    const prepared = await session.prepareRequest(HEADER, [
      { kind: "text", text: "next" },
    ]);
    expect(prepared.status).toBe("ready");
  });

  test("Stage-1 masking with a tiny cache still plans and compiles", async () => {
    const { session, clock } = await sessionWithCache(
      "sess-cap-mask",
      new TokenCache({ maxEntriesPerModel: 2 }),
      {
        compactionThreshold: 500,
        minMaskTargetTokens: 10,
        minReclaimTokens: 10,
        maskRecencyTurns: 0,
      },
    );
    for (let i = 1; i <= 4; i += 1) {
      await session.recordTurn({
        kind: "tool_exchange",
        turnId: asTurnId(`t${i}`),
        toolUses: [
          {
            kind: "tool_use",
            toolCallId: asToolCallId(`c${i}`),
            name: "read_file",
            input: { i },
          },
        ],
        toolResults: [
          {
            kind: "tool_result",
            toolCallId: asToolCallId(`c${i}`),
            content: `${i}`.repeat(800),
          },
        ],
        timestamp: clock.advance(10),
      });
    }
    const prepared = await session.prepareRequest(HEADER);
    expect(prepared.status).toBe("ready");
    expect(session.state.maskBatches).toHaveLength(1);
  });

  test("two sessions sharing one cache prime concurrently without a TokenCache miss", async () => {
    const shared = new TokenCache({ maxEntriesPerModel: 50 });
    const a = await sessionWithCache("sess-a", shared);
    const b = await sessionWithCache("sess-b", shared);
    await recordProse(a.session, a.clock, 30, 20);
    await recordProse(b.session, b.clock, 30, 21);
    const results = await Promise.all([
      a.session.prepareRequest(HEADER),
      b.session.prepareRequest(HEADER),
      a.session.prepareRequest(HEADER, [{ kind: "text", text: "a" }]),
      b.session.prepareRequest(HEADER, [{ kind: "text", text: "b" }]),
    ]);
    expect(results.map((r) => r.status)).toEqual([
      "ready",
      "ready",
      "ready",
      "ready",
    ]);
  });
});

describe("R2-03: relief runs only when compaction can help", () => {
  test("a large pending paste does not compact small, unrelated prior turns", async () => {
    const clock = new ManualClock(1_000);
    const summarizer = new DeterministicSummarizer();
    const session = await ContextSession.open({
      sessionId: asSessionId("sess-paste"),
      store: new InMemorySessionStore(),
      provider: new MockProviderAdapter({ maxContextWindow: 200_000 }),
      summarizer,
      clock,
      idGenerator: createSequentialIdGenerator(),
    });
    const short = ["Use bun, not npm.", "OK, bun it is.", "Run the tests."];
    for (const [i, text] of short.entries()) {
      await session.recordTurn({
        kind: i % 2 === 0 ? "user_turn" : "assistant_turn",
        turnId: asTurnId(`s${i}`),
        content: [{ kind: "text", text }],
        timestamp: clock.advance(10),
      });
    }
    const paste = [{ kind: "text" as const, text: "L".repeat(225_000) }]; // ~56K tokens
    const prepared = await session.prepareRequest(HEADER, paste);
    expect(prepared.status).toBe("ready");
    expect(summarizer.calls.filter((c) => c.op === "compactSpan")).toEqual([]);
    expect(session.state.compactions).toHaveLength(0);
    expect(session.state.maskBatches).toHaveLength(0);
  });

  test("Stage 2 is skipped when compacting every eligible span still leaves Zone 4 over the threshold", async () => {
    const { session, clock, summarizer } = await proseSession({
      compactionThreshold: 1_000,
    });
    // Three short turns, then one huge recent turn Stage 2 keeps (compactionKeepRecentTurns: 1).
    await recordProse(session, clock, 3, 20);
    await session.recordTurn({
      kind: "assistant_turn",
      turnId: asTurnId("big"),
      content: [{ kind: "text", text: "B".repeat(8_000) }],
      timestamp: clock.advance(10),
    });
    const prepared = await session.prepareRequest(HEADER);
    expect(prepared.status).toBe("ready");
    expect(summarizer.calls.filter((c) => c.op === "compactSpan")).toEqual([]);
  });

  test("a large paste recorded as a turn does not compact the small turns before it either", async () => {
    const clock = new ManualClock(1_000);
    const summarizer = new DeterministicSummarizer();
    const session = await ContextSession.open({
      sessionId: asSessionId("sess-paste-recorded"),
      store: new InMemorySessionStore(),
      provider: new MockProviderAdapter({ maxContextWindow: 200_000 }),
      summarizer,
      clock,
      idGenerator: createSequentialIdGenerator(),
    });
    const short = ["Use bun, not npm.", "OK, bun it is.", "Run the tests."];
    for (const [i, text] of short.entries()) {
      await session.recordTurn({
        kind: i % 2 === 0 ? "user_turn" : "assistant_turn",
        turnId: asTurnId(`s${i}`),
        content: [{ kind: "text", text }],
        timestamp: clock.advance(10),
      });
    }
    await session.recordTurn({
      kind: "user_turn",
      turnId: asTurnId("paste"),
      content: [{ kind: "text", text: "L".repeat(225_000) }],
      timestamp: clock.advance(10),
    });
    const prepared = await session.prepareRequest(HEADER);
    expect(prepared.status).toBe("ready");
    expect(summarizer.calls.filter((c) => c.op === "compactSpan")).toEqual([]);
    expect(session.state.compactions).toHaveLength(0);
  });

  test("Stage 2 is skipped when the summaries it would add cost more than the turns it removes", async () => {
    const { session, clock, summarizer } = await proseSession({
      compactionThreshold: 52,
    });
    // Tiny turns, each its own span (standalone in-place pins split them), then a recent turn.
    for (const [i, text] of ["OK", "Go", "Hm"].entries()) {
      await session.recordTurn({
        kind: "user_turn",
        turnId: asTurnId(`tiny${i}`),
        content: [{ kind: "text", text }],
        timestamp: clock.advance(10),
      });
      await session.pin({ kind: "verbatim", content: `Pin number ${i} here.` });
    }
    await session.recordTurn({
      kind: "assistant_turn",
      turnId: asTurnId("recent"),
      content: [{ kind: "text", text: "R".repeat(60) }],
      timestamp: clock.advance(10),
    });
    // Over the threshold, and removing the three tiny turns alone would get under it.
    const probe = await session.prepareRequest(HEADER, undefined, {
      autoCompact: false,
    });
    const zone4 = probe.telemetry.zoneTokens.zone4WorkingMaterial;
    expect(zone4).toBeGreaterThan(52);
    expect(zone4 - 3).toBeLessThan(52);

    const prepared = await session.prepareRequest(HEADER);
    expect(prepared.status).toBe("ready");
    expect(summarizer.calls.filter((c) => c.op === "compactSpan")).toEqual([]);
    expect(prepared.telemetry.zoneTokens.zone4WorkingMaterial).toBe(zone4);
  });

  test("Stage 2 still runs when compacting the eligible spans gets Zone 4 under the threshold", async () => {
    const { session, clock, summarizer } = await proseSession({
      compactionThreshold: 1_000,
    });
    await recordProse(session, clock, 4, 2_000);
    const prepared = await session.prepareRequest(HEADER);
    expect(prepared.status).toBe("ready");
    expect(
      summarizer.calls.filter((c) => c.op === "compactSpan").length,
    ).toBeGreaterThan(0);
  });

  test("an overflowing request still compacts even when it can't reach the threshold", async () => {
    const { session, clock, summarizer } = await proseSession({
      maxContextWindow: 4_000,
      compactionThreshold: 1_000,
    });
    await recordProse(session, clock, 3, 2_000);
    await session.recordTurn({
      kind: "assistant_turn",
      turnId: asTurnId("big"),
      content: [{ kind: "text", text: "B".repeat(8_000) }],
      timestamp: clock.advance(10),
    });
    const prepared = await session.prepareRequest(HEADER);
    expect(prepared.status).toBe("ready");
    expect(
      summarizer.calls.filter((c) => c.op === "compactSpan").length,
    ).toBeGreaterThan(0);
  });
});

describe("Stage-2 cooldown after a threshold-only summarizer failure", () => {
  const SECOND = 1_000;
  const MINUTE = 60 * SECOND;

  /** A summarizer that fails while `state.failing` is true, with its compactSpan call count. */
  function switchable() {
    const state = { failing: true, error: "summarizer API down" };
    const options: DeterministicSummarizerOptions = {
      onCompactSpan: (input) => {
        if (state.failing) {
          throw new Error(state.error);
        }
        return { summary: `Compacted ${input.turnIds.length} turn(s)` };
      },
    };
    return { state, options };
  }

  function compactCalls(summarizer: DeterministicSummarizer): number {
    return summarizer.calls.filter((c) => c.op === "compactSpan").length;
  }

  function failedAdvisory(prepared: {
    readonly advisories: readonly unknown[];
  }) {
    return prepared.advisories.find(
      (a) =>
        typeof a === "object" &&
        a !== null &&
        (a as { kind?: unknown }).kind === "CompactionFailedAdvisory",
    );
  }

  test("a threshold-only failure skips Stage 2 for 60 s, with the same advisory, then retries", async () => {
    const { state, options } = switchable();
    const { session, clock, summarizer } = await proseSession({
      compactionThreshold: 1_000,
      summarizer: options,
    });
    await recordProse(session, clock, 4, 2_000);

    const first = await session.prepareRequest(HEADER);
    expect(first.status).toBe("ready");
    expect(compactCalls(summarizer)).toBe(1);
    const firstAdvisory = failedAdvisory(first);
    expect(firstAdvisory).toMatchObject({ error: "summarizer API down" });

    // Cooling down: no retry, same advisory (fed the last failure).
    state.error = "a different error the summarizer would now give";
    clock.advance(MINUTE - 1);
    const cooling = await session.prepareRequest(HEADER);
    expect(cooling.status).toBe("ready");
    expect(compactCalls(summarizer)).toBe(1);
    expect(failedAdvisory(cooling)).toEqual(firstAdvisory);

    // The cooldown is over: Stage 2 is attempted again.
    clock.advance(1);
    const retried = await session.prepareRequest(HEADER);
    expect(retried.status).toBe("ready");
    expect(compactCalls(summarizer)).toBe(2);
    expect(failedAdvisory(retried)).toMatchObject({
      error: "a different error the summarizer would now give",
    });
  });

  test("the cooldown doubles on each consecutive failure, up to 15 minutes", async () => {
    const { options } = switchable();
    const { session, clock, summarizer } = await proseSession({
      compactionThreshold: 1_000,
      summarizer: options,
    });
    await recordProse(session, clock, 4, 2_000);

    await session.prepareRequest(HEADER);
    expect(compactCalls(summarizer)).toBe(1);
    const expectedGaps = [1, 2, 4, 8, 15, 15].map((m) => m * MINUTE);
    for (const [i, gap] of expectedGaps.entries()) {
      clock.advance(gap - 1);
      await session.prepareRequest(HEADER);
      expect(compactCalls(summarizer)).toBe(i + 1);
      clock.advance(1);
      await session.prepareRequest(HEADER);
      expect(compactCalls(summarizer)).toBe(i + 2);
    }
  });

  test("a successful Stage-2 run resets the backoff to 60 s", async () => {
    const { state, options } = switchable();
    const { session, clock, summarizer } = await proseSession({
      compactionThreshold: 1_000,
      summarizer: options,
    });
    await recordProse(session, clock, 4, 2_000);
    await session.prepareRequest(HEADER); // fail 1: 60 s
    clock.advance(MINUTE);
    await session.prepareRequest(HEADER); // fail 2: 120 s
    expect(compactCalls(summarizer)).toBe(2);

    state.failing = false;
    clock.advance(2 * MINUTE);
    const succeeded = await session.prepareRequest(HEADER);
    expect(succeeded.status).toBe("ready");
    expect(failedAdvisory(succeeded)).toBeUndefined();
    expect(session.state.compactions.length).toBeGreaterThan(0);
    const callsAfterSuccess = compactCalls(summarizer);

    // Over the threshold again and failing: the next cooldown is 60 s, not 240 s.
    state.failing = true;
    await recordProse(session, clock, 4, 2_000, "q");
    await session.prepareRequest(HEADER);
    expect(compactCalls(summarizer)).toBe(callsAfterSuccess + 1);
    clock.advance(MINUTE);
    await session.prepareRequest(HEADER);
    expect(compactCalls(summarizer)).toBe(callsAfterSuccess + 2);
  });

  test("an overflowing request attempts Stage 2 even while cooling down", async () => {
    const { state, options } = switchable();
    const { session, clock, summarizer } = await proseSession({
      maxContextWindow: 5_000,
      compactionThreshold: 1_000,
      summarizer: options,
    });
    await recordProse(session, clock, 4, 2_000); // fits, over the threshold
    const first = await session.prepareRequest(HEADER);
    expect(first.status).toBe("ready");
    expect(compactCalls(summarizer)).toBe(1);

    await recordProse(session, clock, 4, 2_000, "q"); // now overflows
    state.failing = false;
    const overflow = await session.prepareRequest(HEADER);
    expect(compactCalls(summarizer)).toBeGreaterThan(1);
    expect(overflow.status).toBe("ready");
    expect(session.state.compactions.length).toBeGreaterThan(0);
  });

  test("an overflowing request that fails while cooling down still rejects", async () => {
    const { options } = switchable();
    const { session, clock, summarizer } = await proseSession({
      maxContextWindow: 5_000,
      compactionThreshold: 1_000,
      summarizer: options,
    });
    await recordProse(session, clock, 4, 2_000);
    await session.prepareRequest(HEADER);
    await recordProse(session, clock, 4, 2_000, "q");
    await expect(session.prepareRequest(HEADER)).rejects.toThrow(
      "summarizer API down",
    );
    expect(compactCalls(summarizer)).toBe(2);
  });

  test("an explicit compactWorkingMaterial call is not held back by the cooldown", async () => {
    const { state, options } = switchable();
    const { session, clock, summarizer } = await proseSession({
      compactionThreshold: 1_000,
      summarizer: options,
    });
    await recordProse(session, clock, 4, 2_000);
    await session.prepareRequest(HEADER);
    expect(compactCalls(summarizer)).toBe(1);

    await expect(
      session.compactWorkingMaterial({ runStage1: false }),
    ).rejects.toThrow("summarizer API down");
    expect(compactCalls(summarizer)).toBe(2);

    state.failing = false;
    const result = await session.compactWorkingMaterial({ runStage1: false });
    expect(result.stage2SpansCompacted).toBeGreaterThan(0);
  });

  test("an explicit compaction that succeeds ends the cooldown", async () => {
    const { state, options } = switchable();
    const { session, clock, summarizer } = await proseSession({
      compactionThreshold: 1_000,
      summarizer: options,
    });
    await recordProse(session, clock, 4, 2_000);
    await session.prepareRequest(HEADER); // fail: cooling down for 60 s
    state.failing = false;
    await session.compactWorkingMaterial({ runStage1: false });
    const calls = compactCalls(summarizer);

    // Over the threshold again: prepareRequest runs Stage 2 at once.
    await recordProse(session, clock, 4, 2_000, "q");
    const prepared = await session.prepareRequest(HEADER);
    expect(compactCalls(summarizer)).toBeGreaterThan(calls);
    expect(failedAdvisory(prepared)).toBeUndefined();
  });

  test("a switchProvider handle shares the session's cooldown", async () => {
    const { options } = switchable();
    const { session, clock, summarizer } = await proseSession({
      compactionThreshold: 1_000,
      summarizer: options,
    });
    await recordProse(session, clock, 4, 2_000);
    await session.prepareRequest(HEADER);
    const other = session.switchProvider(
      new MockProviderAdapter({ maxContextWindow: 100_000 }),
    );
    const prepared = await other.prepareRequest(HEADER);
    expect(prepared.status).toBe("ready");
    expect(compactCalls(summarizer)).toBe(1);
    expect(failedAdvisory(prepared)).toMatchObject({
      error: "summarizer API down",
    });
  });

  test("no advisory while cooling down once Zone 4 is back under the threshold", async () => {
    const { options } = switchable();
    const { session, clock } = await proseSession({
      compactionThreshold: 1_000,
      summarizer: options,
    });
    await recordProse(session, clock, 4, 2_000);
    await session.prepareRequest(HEADER);
    await session.closeTask({ outcome: "completed", stubLine: "Done." });
    const prepared = await session.prepareRequest(HEADER);
    expect(prepared.status).toBe("ready");
    expect(failedAdvisory(prepared)).toBeUndefined();
  });
});
