# Benchmarks & Findings (`@sayedhfatimi/cairn`)

**Benchmark script:** [scripts/bench.ts](../scripts/bench.ts) (`bun run bench`)
**Companion doc:** [Live Provider Verification (KV prompt-cache & wire telemetry)](verified-live.md)

This document details the reproducible 10-task session benchmark shipped in `@sayedhfatimi/cairn`, how the three context-management strategies compare, and the practical findings behind task-boundary pruning.

## Workload & Methodology

`scripts/bench.ts` runs three identical 10-task engineering sessions through the same `ContextSession` runtime (`InMemorySessionStore`, `MockProviderAdapter`, `ManualClock`, `DeterministicSummarizer`) so every difference comes strictly from context lifecycle policy:

- **Session shape:** 10 sequential tasks × 6 turns per task (60 requests total).
- **Turn mix:** Alternating tool exchanges (`read_file` returning 6,000 characters, ~1,500 tokens) and assistant prose replies (800 characters, ~200 tokens), plus 1 settled distilled Pin recorded at the end of each task.
- **Overnight cold-cache breaks:** Before Task 4 and Task 8, `ManualClock` advances 24 hours past `cacheTTL` (`10 minutes`), forcing a full uncached prompt write on the first turn back.
- **Billing model:** Warm prefix reads (Zones 1–3 when `prefixFingerprint` matches the prior request and elapsed time is within `cacheTTL`) are billed at `0.1×` (90% KV cache read discount); Zone 4 working material and cold-cache requests are billed at `1.0×`.
- **Budget settings:** `compactionThreshold = 18,000` tokens (`450,000` for unpruned), `maskRecencyTurns = 2`, `minMaskTargetTokens = 400`, `minReclaimTokens = 1,500`, `compactionKeepRecentTurns = 2`.

### Three Compared Strategies

1. **Unpruned baseline:** Append-only conversation with `autoCompact: false` and no task-boundary pruning.
2. **Compaction-only baseline:** Mid-task pressure relief enabled (`autoCompact: true` — deterministic Stage-1 batch observation masking followed by Stage-2 LLM compaction if needed), but no `closeTask` boundary pruning.
3. **`cairn` (task-boundary pruning):** Same `autoCompact: true` safety net plus explicit `closeTask` at each task boundary (promoting mid-task Pins into Zone 3, appending a one-line Task Stub, and resetting Zone 4 to empty while keeping full canonical history restorable via `ArchiveRef`).

## Measured Results

Run `bun run bench` to reproduce these exact numbers locally:

| Strategy                          | Cumulative Input Tokens | Effective Billed Tokens (90% prefix cache hit) | Cold-Cache First-Turn Tokens (2 breaks) | LLM Compaction Calls | Savings vs. Unpruned |
| --------------------------------- | ----------------------: | ---------------------------------------------: | --------------------------------------: | -------------------: | -------------------: |
| Unpruned baseline                 |               1,550,829 |                                      1,548,521 |                                  51,912 |                    0 |                    — |
| Compaction-only baseline          |                 623,054 |                                        620,746 |                                  25,362 |                    0 |                59.8% |
| **cairn (task-boundary pruning)** |             **163,389** |                                    **152,791** |                                 **525** |                **0** |            **89.5%** |

### Headline Comparisons

- **vs. Unpruned:** **89.5% fewer cumulative input tokens** (`163,389` vs. `1,550,829`), **90.1% fewer effective billed tokens**, and **99.0% smaller cold-cache resume writes** (`525` vs. `51,912`).
- **vs. Compaction-only:** **73.8% fewer cumulative input tokens** (`163,389` vs. `623,054`), **75.4% fewer effective billed tokens**, and **97.9% smaller cold-cache resume writes** (`525` vs. `25,362`).

## Key Findings

### 1. Boundary pruning breaks quadratic token growth without lossy summaries

In an unpruned session, every completed task's file reads and dead ends are re-sent on every subsequent turn, causing cumulative input tokens to grow quadratically with task count. Compaction-only reduces that growth (59.8% savings here) by masking older tool payloads once `compactionThreshold` is crossed, yet still carries all masked placeholders, prose turns, and prior task residue across the rest of the sprint.

Explicit `closeTask` boundaries reset Zone 4 cleanly at the end of each task while preserving settled Pins, capped Lessons, and one-line Task Stubs in Zone 3. Because each task starts with an empty Zone 4, per-task token cost stays nearly flat from Task 1 through Task 10.

### 2. Cold-cache resumes expose hidden context weight

Warm prompt caches hide how large an active session has grown — until a developer steps away past `cacheTTL` (lunch, meetings, overnight). The first message back pays full uncached input rates for the entire outbound prompt.

Across the two overnight breaks in this benchmark:

- **Unpruned** re-wrote `51,912` uncached tokens.
- **Compaction-only** still re-wrote `25,362` uncached tokens.
- **`cairn`** re-wrote **`525` uncached tokens** (Zones 1–3 only), cutting the cold-cache resume cliff by **97.9%** relative to compaction-only.

### 3. Deterministic masking handles mid-task pressure with zero LLM summarization calls

Both the compaction-only baseline and `cairn` logged `0` Stage-2 LLM compaction calls in this workload:

- Under `cairn`, tasks finish before Zone 4 ever hits `compactionThreshold`.
- Even under compaction-only, Stage-1 batch observation masking reclaims large tool outputs deterministically before Stage-2 LLM summarization is needed.

And unlike destructive truncation, nothing is lost: every archived task, turn, and masked tool output remains addressable on demand via `ArchiveRef` (`cairn://<session>/<task>[/<turn>[/<toolCall>]]`).

## Scope & Caveats

- **Deterministic estimator:** `scripts/bench.ts` uses `MockProviderAdapter`'s default character-ratio token estimator (`Math.ceil(chars / 4)`) rather than a provider tokenizer; exact token counts vary slightly by model tokenizer, though relative ratios across strategies remain consistent.
- **Synthetic workload:** Real sessions with very large single tasks (exceeding `compactionThreshold` before `closeTask`) will exercise Stage-1 masking and, if needed, Stage-2 LLM compaction mid-task. Those paths are verified in `tests/verification/`.
- **Real provider cache telemetry:** Simulated cache-read billing is a model of provider behavior. For measured live HTTP telemetry across Anthropic Messages, OpenAI Responses, OpenAI Chat Completions, and Gemini GenerateContent, see [docs/verified-live.md](verified-live.md).
