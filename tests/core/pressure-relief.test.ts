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
import { DEFAULT_BUDGET_CONFIG } from "../../src/core/domain/budget.js";
import { asSessionId, asTurnId } from "../../src/core/domain/ids.js";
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
): Promise<void> {
  for (let i = 1; i <= count; i += 1) {
    await session.recordTurn({
      kind: i % 2 === 1 ? "user_turn" : "assistant_turn",
      turnId: asTurnId(`p${i}`),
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
