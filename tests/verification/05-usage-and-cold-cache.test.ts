import { describe, expect, test } from "bun:test";
import {
  DeterministicSummarizer,
  InMemorySessionStore,
  ManualClock,
  MockProviderAdapter,
} from "../../src/adapters/memory/index.js";
import {
  asSessionId,
  asToolCallId,
  asTurnId,
  ContextSession,
  DEFAULT_BUDGET_CONFIG,
  type HarnessHeader,
} from "../../src/core/index.js";
import { createSequentialIdGenerator } from "../../src/core/ports/runtime.js";

const HEADER: HarnessHeader = {
  systemPrompt:
    "You are a coding assistant working across a 10-task engineering sprint.",
  standingRules: ["Follow strict hexagonal architecture and TDD."],
};

describe("Verification Criterion 5: Usage & cold-cache economics (Thursday cliff + 10-task benchmark)", () => {
  test("detects Thursday cold-cache resume after idleTime > cacheTTL (non-blocking advisory by default, blocking guardrail when opt-in confirm enabled)", async () => {
    const cacheTTLMs = 10 * 60 * 1_000; // 10 minutes
    const tuesdayToThursdayMs = 48 * 60 * 60 * 1_000; // 48 hours

    for (const coldCacheMode of ["advisory", "confirm"] as const) {
      const store = new InMemorySessionStore();
      const provider = new MockProviderAdapter({ cacheTTLMs });
      const clock = new ManualClock(1_000);

      const session = await ContextSession.open({
        sessionId: asSessionId(`cold-${coldCacheMode}`),
        store,
        provider,
        summarizer: new DeterministicSummarizer(),
        clock,
        idGenerator: createSequentialIdGenerator(),
        coldCacheMode,
        budget: {
          ...DEFAULT_BUDGET_CONFIG,
          coldCacheThresholdTokens: 1_000,
        },
      });

      // Tuesday: accumulate heavy working material and make a request
      await session.recordTurn({
        kind: "tool_exchange",
        turnId: asTurnId("tue-1"),
        toolUses: [
          {
            kind: "tool_use",
            toolCallId: asToolCallId("c1"),
            name: "read_file",
            input: { path: "large-module.ts" },
          },
        ],
        toolResults: [
          {
            kind: "tool_result",
            toolCallId: asToolCallId("c1"),
            content: "T".repeat(12_000), // 3,000 tokens
          },
        ],
        timestamp: clock.advance(1_000),
      });

      const tuesdayPrep = await session.prepareRequest(HEADER, [
        { kind: "text", text: "Continue Tuesday work" },
      ]);
      expect(tuesdayPrep.status).toBe("ready");
      expect(tuesdayPrep.telemetry.coldCacheDetected).toBe(false);

      // Thursday: resume after 48 hours idle (> 10 min cacheTTL)
      clock.advance(tuesdayToThursdayMs);

      const thursdayPrep = await session.prepareRequest(HEADER, [
        { kind: "text", text: "Hello, let's start the next task" },
      ]);

      if (coldCacheMode === "advisory") {
        expect(thursdayPrep.status).toBe("ready");
        expect(thursdayPrep.telemetry.coldCacheDetected).toBe(true);
        expect(
          thursdayPrep.advisories.some((a) => a.kind === "ColdCacheAdvisory"),
        ).toBe(true);
      } else {
        expect(thursdayPrep.status).toBe("blocked");
        if (thursdayPrep.status === "blocked") {
          expect(thursdayPrep.reason.kind).toBe("ColdCacheConfirmation");
        }

        // Pruning the stale task eliminates the cold-cache cliff cleanly!
        await session.closeTask({
          outcome: "completed",
          stubLine: "Tuesday task completed",
        });
        await session.startTask("Thursday task");

        const afterPrune = await session.prepareRequest(HEADER, [
          { kind: "text", text: "Hello, let's start the next task" },
        ]);
        expect(afterPrune.status).toBe("ready");
        expect(afterPrune.telemetry.coldCacheDetected).toBe(false);
        expect(afterPrune.telemetry.zoneTokens.zone4WorkingMaterial).toBe(0);
      }
    }
  });

  test("10-task simulated benchmark: cairn dramatically reduces cumulative input tokens and effective uncached cost vs unpruned and compaction-only baselines", async () => {
    const TASKS = 10;
    const TURNS_PER_TASK = 6;
    const TOOL_OUTPUT_CHARS = 6_000; // 1,500 tokens per tool output
    const PROSE_CHARS = 800; // 200 tokens per prose turn
    const CACHE_READ_MULTIPLIER = 0.1; // 90% KV cache read discount
    const CACHE_TTL_MS = 10 * 60 * 1_000;

    async function runWorkload(
      mode: "unpruned" | "compaction_only" | "cairn",
    ): Promise<{
      readonly totalInputTokens: number;
      readonly effectiveBilledTokens: number;
      readonly llmCompactionCalls: number;
    }> {
      const store = new InMemorySessionStore();
      const provider = new MockProviderAdapter({
        maxContextWindow: 500_000,
        cacheTTLMs: CACHE_TTL_MS,
      });
      const summarizer = new DeterministicSummarizer({
        onCompactSpan: (inp) => ({
          // Realistic ~600-char (~150-token) compaction summary
          summary: `Summary of ${inp.turnIds.length} turns: ${"S".repeat(560)}`,
        }),
      });
      const clock = new ManualClock(1_000);

      const session = await ContextSession.open({
        sessionId: asSessionId(`bench-${mode}`),
        store,
        provider,
        summarizer,
        clock,
        idGenerator: createSequentialIdGenerator(),
        budget: {
          ...DEFAULT_BUDGET_CONFIG,
          // Unpruned disables compaction; compaction-only & cairn compact at 18k
          compactionThreshold: mode === "unpruned" ? 450_000 : 18_000,
          maskRecencyTurns: 2,
          minMaskTargetTokens: 400,
          minReclaimTokens: 1_500,
          compactionKeepRecentTurns: 2,
        },
      });

      await session.updatePlan(
        "Implement 10 protocol adapters cleanly.",
        "Sprint plan",
      );

      let totalInputTokens = 0;
      let effectiveBilledTokens = 0;
      let prevPrefixFingerprint: string | null = null;
      let prevRequestAt: number | null = null;

      for (let taskNum = 1; taskNum <= TASKS; taskNum += 1) {
        // Simulate two overnight breaks (before Task 4 and Task 8 -> cold cache!)
        if (taskNum === 4 || taskNum === 8) {
          clock.advance(24 * 60 * 60 * 1_000);
        }

        if (mode === "cairn" && taskNum > 1) {
          await session.startTask(`Adapter ${taskNum}`);
        }

        for (let step = 1; step <= TURNS_PER_TASK; step += 1) {
          const turnKey = `t${taskNum}-s${step}`;
          const now = clock.advance(10_000);

          const prep = await session.prepareRequest(
            HEADER,
            [{ kind: "text", text: `Work on task ${taskNum} step ${step}` }],
            { autoCompact: mode !== "unpruned" },
          );
          expect(prep.status).toBe("ready");
          if (prep.status !== "ready") throw new Error("Unexpected block");

          const z = prep.telemetry.zoneTokens;
          const prefixTokens =
            z.zone1Header + z.zone2LivingPlan + z.zone3Survivors;
          const cacheWarm =
            prevRequestAt !== null &&
            now - prevRequestAt <= CACHE_TTL_MS &&
            prevPrefixFingerprint === prep.projection.prefixFingerprint;

          const billed = cacheWarm
            ? prefixTokens * CACHE_READ_MULTIPLIER +
              (z.totalInput - prefixTokens)
            : z.totalInput;

          totalInputTokens += z.totalInput;
          effectiveBilledTokens += billed;
          prevPrefixFingerprint = prep.projection.prefixFingerprint;
          prevRequestAt = now;

          // Alternate large tool-read exchanges and assistant prose turns
          if (step % 2 === 1) {
            await session.recordTurn({
              kind: "tool_exchange",
              turnId: asTurnId(turnKey),
              toolUses: [
                {
                  kind: "tool_use",
                  toolCallId: asToolCallId(`call-${turnKey}`),
                  name: "read_file",
                  input: { path: `adapter-${taskNum}-part-${step}.ts` },
                },
              ],
              toolResults: [
                {
                  kind: "tool_result",
                  toolCallId: asToolCallId(`call-${turnKey}`),
                  content: "F".repeat(TOOL_OUTPUT_CHARS),
                },
              ],
              timestamp: clock.advance(1_000),
            });
          } else {
            await session.recordResponse({
              kind: "assistant_turn",
              turnId: asTurnId(turnKey),
              content: [{ kind: "text", text: "R".repeat(PROSE_CHARS) }],
              timestamp: clock.advance(1_000),
            });
          }
        }

        // One settled decision per task
        await session.pin({
          kind: "distilled",
          content: `Adapter ${taskNum} invariant: strict ISO timestamps`,
        });

        if (mode === "cairn") {
          await session.closeTask({
            outcome: "completed",
            stubLine: `Task ${taskNum}: adapter ${taskNum} complete`,
          });
        }
      }

      return {
        totalInputTokens,
        effectiveBilledTokens: Math.round(effectiveBilledTokens),
        llmCompactionCalls: summarizer.calls.filter(
          (c) => c.op === "compactSpan",
        ).length,
      };
    }

    const unpruned = await runWorkload("unpruned");
    const compactionOnly = await runWorkload("compaction_only");
    const cairn = await runWorkload("cairn");

    // cairn must drastically beat unpruned (avoiding O(N^2) blowup) AND beat compaction-only (resetting cleanly at boundaries with zero LLM compaction overhead!)
    expect(cairn.totalInputTokens).toBeLessThan(
      unpruned.totalInputTokens * 0.25,
    );
    expect(cairn.totalInputTokens).toBeLessThan(
      compactionOnly.totalInputTokens * 0.65,
    );
    expect(cairn.effectiveBilledTokens).toBeLessThan(
      compactionOnly.effectiveBilledTokens * 0.65,
    );
    expect(cairn.llmCompactionCalls).toBe(0);
  });
});
