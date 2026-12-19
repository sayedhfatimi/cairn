import {
  DeterministicSummarizer,
  InMemorySessionStore,
  ManualClock,
  MockProviderAdapter,
} from "../src/adapters/memory/index.js";
import {
  asSessionId,
  asToolCallId,
  asTurnId,
  ContextSession,
  createSequentialIdGenerator,
  DEFAULT_BUDGET_CONFIG,
  type HarnessHeader,
} from "../src/core/index.js";

const TASKS = 10;
const TURNS_PER_TASK = 6;
const TOOL_OUTPUT_CHARS = 6_000; // ~1,500 tokens per tool read
const PROSE_CHARS = 800; // ~200 tokens per assistant reply
const CACHE_READ_MULTIPLIER = 0.1; // 90% KV cache read discount
const CACHE_TTL_MS = 10 * 60 * 1_000;

const HEADER: HarnessHeader = {
  systemPrompt:
    "You are a coding assistant working across a 10-task engineering sprint.",
  standingRules: ["Follow strict hexagonal architecture and TDD."],
};

interface BenchResult {
  readonly label: string;
  readonly totalInputTokens: number;
  readonly effectiveBilledTokens: number;
  readonly coldCacheResumeTokens: number;
  readonly llmCompactionCalls: number;
}

async function runMode(
  mode: "unpruned" | "compaction_only" | "cairn",
): Promise<BenchResult> {
  const store = new InMemorySessionStore();
  const provider = new MockProviderAdapter({
    maxContextWindow: 500_000,
    cacheTTLMs: CACHE_TTL_MS,
  });
  const summarizer = new DeterministicSummarizer({
    onCompactSpan: (inp) => ({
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
  let coldCacheResumeTokens = 0;
  let prevPrefixFingerprint: string | null = null;
  let prevRequestAt: number | null = null;

  for (let taskNum = 1; taskNum <= TASKS; taskNum += 1) {
    const isColdResume = taskNum === 4 || taskNum === 8;
    if (isColdResume) {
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
      if (prep.status !== "ready") {
        throw new Error(`Unexpected prepareRequest block in mode ${mode}`);
      }

      const z = prep.telemetry.zoneTokens;
      const prefixTokens = z.zone1Header + z.zone2LivingPlan + z.zone3Survivors;
      const cacheWarm =
        prevRequestAt !== null &&
        now - prevRequestAt <= CACHE_TTL_MS &&
        prevPrefixFingerprint === prep.projection.prefixFingerprint;

      const billed = cacheWarm
        ? prefixTokens * CACHE_READ_MULTIPLIER + (z.totalInput - prefixTokens)
        : z.totalInput;

      totalInputTokens += z.totalInput;
      effectiveBilledTokens += billed;
      if (isColdResume && step === 1) {
        coldCacheResumeTokens += z.totalInput;
      }

      prevPrefixFingerprint = prep.projection.prefixFingerprint;
      prevRequestAt = now;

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
    label:
      mode === "unpruned"
        ? "Unpruned baseline"
        : mode === "compaction_only"
          ? "Compaction-only baseline"
          : "cairn (task-boundary pruning)",
    totalInputTokens,
    effectiveBilledTokens: Math.round(effectiveBilledTokens),
    coldCacheResumeTokens,
    llmCompactionCalls: summarizer.calls.filter((c) => c.op === "compactSpan")
      .length,
  };
}

function fmt(n: number): string {
  return n.toLocaleString("en-US");
}

function pctReduction(baseline: number, current: number): string {
  const pct = ((baseline - current) / baseline) * 100;
  return `${pct.toFixed(1)}%`;
}

const unpruned = await runMode("unpruned");
const compactionOnly = await runMode("compaction_only");
const cairn = await runMode("cairn");

console.log(
  `# cairn 10-Task Benchmark (${TASKS} tasks × ${TURNS_PER_TASK} turns, 2 overnight cold-cache resumes)\n`,
);
console.log(
  "| Strategy | Cumulative Input Tokens | Effective Billed Tokens (90% prefix cache hit) | Cold-Cache First-Turn Tokens (2 breaks) | LLM Compaction Calls | Savings vs. Unpruned |",
);
console.log("|---|---:|---:|---:|---:|---:|");
for (const row of [unpruned, compactionOnly, cairn]) {
  const savings =
    row.label === unpruned.label
      ? "—"
      : pctReduction(unpruned.totalInputTokens, row.totalInputTokens);
  console.log(
    `| ${row.label} | ${fmt(row.totalInputTokens)} | ${fmt(row.effectiveBilledTokens)} | ${fmt(row.coldCacheResumeTokens)} | ${row.llmCompactionCalls} | ${savings} |`,
  );
}
console.log(
  `\nvs. Compaction-only: ${pctReduction(compactionOnly.totalInputTokens, cairn.totalInputTokens)} fewer cumulative input tokens, ${pctReduction(compactionOnly.coldCacheResumeTokens, cairn.coldCacheResumeTokens)} smaller cold-cache resume writes.`,
);
