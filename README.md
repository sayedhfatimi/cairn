# cairn

> Embeddable, harness-agnostic hexagonal/DDD context manager for long-lived coding sessions.

[![npm](https://img.shields.io/npm/v/@sayedhfatimi/cairn?logo=npm&color=cb3837)](https://www.npmjs.com/package/@sayedhfatimi/cairn)
[![CI](https://github.com/sayedhfatimi/cairn/actions/workflows/ci.yml/badge.svg)](https://github.com/sayedhfatimi/cairn/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Zero runtime dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](package.json)

`cairn` separates append-only **Canonical Session State** (everything that happened) from compiled, budget-bound, KV-cache-aware **Request Projections** (what the model sees on a single request). Pruning excludes stale working material from outbound prompts without ever deleting canonical history, so archived tasks and tool outputs stay restorable on demand.

Origin & background: [What the Summary Forgot: Context Pruning for Long-Lived Coding Sessions](https://valeon.blog/2026/12/10/what-the-summary-forgot-context-pruning-for-long-lived-coding-sessions) on [valeon.blog](https://valeon.blog).

## Why `cairn` Instead of Blanket Auto-Compaction

Auto-compaction (such as summarizing an entire session into a single recap around 400K / ~367K tokens) was a useful primitive for first-generation coding harnesses, but it solves context growth late and destructively. `cairn` hands context hygiene back to the model and user before windows ever bloat:

- **Record vs. View — with designed access back:** Blanket auto-compaction replaces the active view with a single lossy summary and leaves no designed path back to dropped details. `cairn` keeps the full canonical record locally and exposes a designed, filtered, read-only retrieval tool (`cairn_restore` / `readArchive`) so the model can pull exact error codes, contracts, or tool outputs back on demand without polluting the window.
- **Small reversible judgements vs. one late rewrite:** Instead of letting per-request context climb into a 367K sawtooth and summarizing everything at once under pressure, `cairn` makes small, lossless judgements at task boundaries — pinning settled facts (`cairn_pin`) and pruning finished phases (`cairn_close_task`) with zero LLM summarization. Per-request windows stay short, flat, and KV-cache-warm.

## Real-World Field Test (Autonomous Opus 5.5)

![Per-request context size: Autonomous cairn vs. Unpruned](docs/assets/opus-5-5-field-test-chart.png)

Measured on a real **132-step `anthropic/claude-opus-5-5` (high, 25:1 cache write:read ratio)** multi-agent orchestration on OpenCode (`opencode-cairn@0.6.0` / `cairn@0.8.0`, 21 sessions / 1,088 total steps) running in `controllerMode: "autonomous"` with **zero manual `/cairn` commands** and **zero compactions across all 21 sessions**:

- **Per-request window (parent orchestrator, OpenCode Zone 1 floor `10.9k` tok):** Peaked at **`96.6k`** (median **`54.7k`**, final **`64.5k`**) vs. **`329.2k`** exact-token unpruned counterfactual (**−70.6% peak**).
- **Cumulative parent input (summed across 132 requests):** **`7.01M`** vs. **`22.95M`** unpruned (**−69.5%**), holding a **`92.2%`** overall cache-read ratio (`100%` Zone 1 cache read across all 4 autonomous task closes).
- **5-minute cold-cache return (step 30, after a `311.9s` subagent wait past Anthropic's 5m TTL):** **`17.1k` cold cache write (`$0.089`)** vs. **`~81.8k` (`~$0.413`)** unpruned (**−79%**).
- **Parent session cost:** **`$5.76`** actual vs. **`~$9.26`** estimated unpruned (**−37.8%**; exact-token counterfactual with estimated 25:1 cache pricing).
- **Autonomous hygiene in action:** 4 autonomous `cairn_close_task` boundaries (`264.7k` net tokens pruned losslessly), 10 `[MODEL]` pins (including autonomous pin superseding), and automatic Stage-1 masking across 6 heavy subagents reclaiming `272.8k` tokens across 90 tool outputs.

## Window Anatomy (KV Prefix-Cache Layout)

`cairn` compiles every request into four strictly ordered zones from **most stable** to **most volatile**, keeping provider prompt caches warm across normal turns, mid-task pins, archive restores, and mid-task compaction:

```text
[ Zone 1: Harness Header ]         <- host system prompt, tool definitions, standing rules
[ Zone 2: Living Plan ]            <- versioned slot; mutates only via approved updatePlan
[ Zone 3: Consolidated Survivors ] <- stable-order Active Pins + capped Lessons + Task Stubs
----------- PRIMARY CACHE BREAKPOINT -----------
[ Zone 4: Active Working Material ] <- active task turns, atomic tool groups, in-place mid-task Pins,
                                       restored spans, and unpinned mid-task compaction summaries
```

## Quickstart

```bash
bun add @sayedhfatimi/cairn
# or
npm install @sayedhfatimi/cairn
```

```ts
import {
  asSessionId,
  asTurnId,
  ContextSession,
  type HarnessHeader,
} from "@sayedhfatimi/cairn/core";
import { AnthropicMessagesAdapter } from "@sayedhfatimi/cairn/adapters/anthropic";
import { JsonlSessionStore } from "@sayedhfatimi/cairn/adapters/jsonl";
import { DeterministicSummarizer } from "@sayedhfatimi/cairn/adapters/memory";

const store = new JsonlSessionStore({ directory: "./.cairn-sessions" });
const provider = new AnthropicMessagesAdapter({
  modelId: "claude-sonnet-5-5",
  maxTokens: 8_192,
});
// Replace with your real cheap/fast model summarizer for Stage-2 compaction & consolidation:
const summarizer = new DeterministicSummarizer();

const header: HarnessHeader = {
  systemPrompt: "You are a coding assistant.",
  standingRules: ["Follow strict hexagonal boundaries and TDD."],
};

const session = await ContextSession.open({
  sessionId: asSessionId("sprint-1"),
  store,
  provider,
  summarizer,
  coldCacheMode: "confirm", // opt-in guardrail against cold-cache resume spikes
});

await session.updatePlan("Implement protocol adapters 1–10", "Initial scope");

// Compile a cache-aware provider wire request
const req = await session.prepareRequest(header, [
  { kind: "text", text: "Implement adapter 1 using signed webhooks." },
]);
if (req.status === "ready") {
  // Send `req.serialized` directly to the Anthropic Messages API
  console.log("Prefix fingerprint:", req.telemetry.prefixFingerprint);
}

// Record the turn deterministically (zero hidden LLM calls)
await session.recordTurn({
  kind: "user_turn",
  turnId: asTurnId("t1-u1"),
  content: [
    { kind: "text", text: "Implement adapter 1 using signed webhooks." },
  ],
  timestamp: Date.now(),
});

// Pin a settled decision mid-task (stays in Zone 4 in-place -> zero prefix invalidation)
await session.pin({
  kind: "verbatim",
  content: "All webhook payloads verify HMAC-SHA256 before parsing.",
});

// Close the task boundary: zero summarization, promotes mid-task pins to Zone 3, resets Zone 4
await session.closeTask({
  outcome: "completed",
  stubLine: "Task 1: adapter 1 implemented with HMAC-SHA256 verification",
});

// Inspect read-only session HUD snapshot at any point
console.log(session.inspect());
```

## 10-Task Benchmark (`bun run bench`)

Reproducible simulation of a 10-task engineering sprint (10 tasks × 6 turns, alternating large file reads and prose replies, 1 settled pin per task, and 2 overnight cold-cache resumes past `cacheTTL`):

| Strategy                          | Cumulative Input Tokens | Effective Billed Tokens (90% prefix cache hit) | Cold-Cache First-Turn Tokens (2 breaks) | LLM Compaction Calls | Savings vs. Unpruned |
| --------------------------------- | ----------------------: | ---------------------------------------------: | --------------------------------------: | -------------------: | -------------------: |
| Unpruned baseline                 |               1,550,829 |                                      1,548,521 |                                  51,912 |                    0 |                    — |
| Compaction-only baseline          |                 623,054 |                                        620,746 |                                  25,362 |                    0 |                59.8% |
| **cairn (task-boundary pruning)** |             **163,389** |                                    **152,791** |                                 **525** |                **0** |            **89.5%** |

Against compaction-only, `cairn` uses **73.8% fewer cumulative input tokens** and cuts overnight cold-cache resume writes by **97.9%**. Run `bun run bench` locally to reproduce, or read [docs/benchmarks.md](docs/benchmarks.md) for methodology, parameters, and full findings.

## Core Design Guarantees

- **Two data planes:** Pruning never deletes canonical history; archived tasks, turns, and masked tool outputs stay restorable via `ArchiveRef` (`cairn://<session>/<task>[/<turn>[/<toolCall>]]`), including pure read-only filtered lookups via `session.readArchive(ref, { query, contextLines, maxChars })`.
- **Two kinds of forgetting:** Mid-task pressure relief runs deterministic, cache-economics-aware Stage-1 batch observation masking (pin-safe, recency-aware, gated by `minReclaimTokens` and provider `cacheWriteToReadRatio` amortization, with optional adapter-supplied `maskableTurnClassifier` for host-specific synthetic `user_turn` envelopes) before Stage-2 pin/tool-safe LLM compaction; `closeTask` performs zero-summarization boundary pruning.
- **Epistemic authority & 3-tier controller modes:** Core `ContextSession` defaults to `controllerMode: "human"` (zero extra tool schemas; model proposals via `proposePin`, `proposeDistilledPin`, `proposeLesson`, `proposePlanUpdate`, `ingestHandoff` stay `derived`), while official coding harnesses (`pi-cairn >= 0.6.0`, `opencode-cairn >= 0.7.0`) default to `"autonomous"` for zero-config context hygiene. Hosts can select `"human"`, `"reversible"` (model-invoked `closeTask` / `abandonTask`), or `"autonomous"` (adding `[MODEL]`-tagged `pin` / `unpin` / `supersedePin`), while `fold()` strictly forbids `model_autonomous` from unpinning or superseding human-authored Pins.
- **Deterministic Zone 4 pressure nudges (`budget.zone4NudgeThreshold`):** When Zone 4 working tokens reach `budget.zone4NudgeThreshold` (defaults to **75% of `compactionThreshold`**, i.e. `36,000` tokens; set to `0` to disable), `prepareRequest()` emits a non-blocking `Zone4PressureAdvisory` in `"reversible"` and `"autonomous"` modes (never in `"human"` mode) so harnesses can inject a KV-cache-safe in-loop nudge prompting the model to close finished phases before Zone 4 bloats.
- **Overflow & cold-cache safety:** Protected zones breaching `minWorkingHeadroom` always return `BudgetConflict` (never silently evicting Pins or Lessons); resuming after `idleTime > cacheTTL` emits a non-blocking `ColdCacheAdvisory` by default or blocks with `ColdCacheConfirmation` when `coldCacheMode: "confirm"` is enabled.
- **Runtime controls, observability & fast resume:** Adjust `updateBudget(...)`, `setApprovalMode(...)`, `setControllerMode(...)`, `setColdCacheMode(...)`, or `switchProvider(...)` mid-session, inspect full state via `session.inspect()`, and enable optional `SessionStore` snapshot checkpoints (`snapshotIntervalEvents` / `session.saveSnapshot()`) for O(delta) `resume()` with automatic fallback to canonical event replay.
- **Zero-harm progressive disclosure:** Sessions using no power-user features omit Zones 2–3 cleanly and pass through with zero blocking prompts.

## Package Subpath Exports

| Subpath                                            | Contents                                                                                                                                                                                                                                                                                                                                  |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@sayedhfatimi/cairn` / `@sayedhfatimi/cairn/core` | Pure `ES2022` zero-dependency domain model, `fold()`, `createStateSnapshot`/`restoreStateFromSnapshot`, projection compiler, Stage-1/Stage-2 planners, `inspectSession()`, `TokenCache`, and `ContextSession`                                                                                                                             |
| `@sayedhfatimi/cairn/adapters/memory`              | Deterministic in-memory `SessionStore` (with snapshot support), `MockProviderAdapter`, `DeterministicSummarizer`, `ScriptedGovernancePort`, `InMemoryPlanMirror`, `ManualClock`                                                                                                                                                           |
| `@sayedhfatimi/cairn/adapters/jsonl`               | Append-only JSONL `SessionStore` with schema header, `listSessions()`, opt-in truncated-tail recovery, `.lock` write serialization, and atomic `.snapshot.json` sidecar checkpoints                                                                                                                                                       |
| `@sayedhfatimi/cairn/adapters/sqlite`              | Driver-agnostic SQLite `SessionStore` (`createSyncSqliteExecutor` accepts `bun:sqlite`, `better-sqlite3`, or `node:sqlite` — imports no driver itself) with atomic `BEGIN IMMEDIATE` concurrency, `cairn_snapshots` checkpoints, and indexed `WHERE seq > ?` tail loads                                                                   |
| `@sayedhfatimi/cairn/adapters/anthropic`           | Anthropic Messages API serializer + pure `parseAnthropicResponse` with `cache_control: { type: "ephemeral" }` breakpoints (Zones 1–3 in `system`, plus a rolling one on the last message block), tool-round thinking blocks replayed while the history before them is unchanged, strict alternation, and `tool_result` ordering validator |
| `@sayedhfatimi/cairn/adapters/openai`              | OpenAI Responses API serializer + pure `parseOpenAIResponsesResponse` with stable leading `developer` prefix items, `promptCacheKey`, and `call_id` pairing validator                                                                                                                                                                     |
| `@sayedhfatimi/cairn/adapters/openai-chat`         | OpenAI Chat Completions (`/v1/chat/completions`) serializer + pure `parseOpenAIChatResponse` for OpenAI-compatible servers (OpenRouter, LiteLLM, Ollama, vLLM, LM Studio)                                                                                                                                                                 |
| `@sayedhfatimi/cairn/adapters/gemini`              | Gemini GenerateContent API serializer + pure `parseGeminiResponse` (capturing Gemini 3.x `thoughtSignature`) with a Zone 1-only `systemInstruction` (Zones 2–3 lead the user content, so task boundaries never rewrite it) and `functionCall`/`functionResponse` validator                                                                |
| `@sayedhfatimi/cairn/adapters/summarizers`         | Zero-dependency `LlmSummarizer` + fetch-backed `SummarizationPort` factories (`createAnthropicSummarizer`, `createOpenAIResponsesSummarizer`, `createOpenAIChatSummarizer`, `createGeminiSummarizer`) for Stage-2 compaction, pin distillation, and `consolidatePins`                                                                     |

> **Runtime compatibility:** `@sayedhfatimi/cairn` targets `ES2022` and requires **Node.js `>=18.0.0`** (or Bun, Deno, or Electron). `@sayedhfatimi/cairn/adapters/sqlite` does **not** import `node:sqlite` or any SQLite driver itself — callers pass their own database handle: `better-sqlite3` works on Node 18+, `bun:sqlite` works on Bun, and Node's built-in `node:sqlite` requires **Node.js 22.5+** (unflagged by default in **Node.js 22.13+ / 23.4+**).

## Live Provider Verification

Every wire adapter, inbound `parseResponse()` parser, and fetch-backed `SummarizationPort` summarizer has been verified live against real endpoints across a 6-turn coding loop (baseline cache seed → paired `tool_use`/`tool_result` + mid-task in-place Pin → Stage-1 batch masking + archive restore → **real LLM Stage-2 mid-task compaction** → `closeTask` pruning + Zone 3 pin survival → **real LLM `consolidatePins`** over Zone 3 pins and task stubs). See [docs/verified-live.md](docs/verified-live.md) for full per-turn tables, reproduction steps, and provider-specific cache/schema findings:

- **Anthropic Messages (`claude-sonnet-5-5`):** 6/6 HTTP 200; **100% prefix cache hit (`8,291 / 8,291` cache-read tokens)** across tool exchange, mid-task pin, Stage-1 masking, archive restore, and real LLM Stage-2 compaction (`2` spans); Zones 1–2 remained 100% cache-warm (`6,522` cache-read) across both `closeTask` and real LLM `consolidatePins` (`pins 3→2, stubs 2→1`).
- **OpenAI Responses (`gpt-4o-mini` + `promptCacheKey`):** 6/6 HTTP 200; **`3,968`–`4,096` cached tokens read** across Turns 1–5 (including real LLM Stage-2 compaction) and `2,816` cached tokens after real LLM `consolidatePins` reduced total prompt size (`4,210 → 3,828`).
- **OpenAI Chat Completions (`gpt-4o-mini`):** 6/6 HTTP 200; **`3,968`–`4,096` cached tokens read** on all 6 turns including real LLM Stage-2 compaction and real LLM `consolidatePins`.
- **Gemini GenerateContent (`gemini-3.5-flash-lite`):** 6/6 HTTP 200 (with Gemini 3.x `thoughtSignature` round-trip); **`2,158`–`2,375` cached tokens read** across Turns 1–3 & `2,280` on Turn 5, plus clean real LLM Stage-2 compaction and `consolidatePins` recall.

## Host SDK Integration Examples

Embedding `cairn` directly into a custom agent loop? See [examples/sdk/README.md](examples/sdk/README.md) for runnable, strictly typed, zero-dependency integration patterns covering streaming deltas, multi-step atomic tool execution, `parseResponse()`, and usage telemetry across:

- **Anthropic SDK (`@anthropic-ai/sdk`)** — [`examples/sdk/anthropic-sdk.ts`](examples/sdk/anthropic-sdk.ts) (`messages.stream()` + `finalMessage()` + `parseAnthropicResponse` + `toToolExchange`)
- **OpenAI SDK (`openai` Responses API)** — [`examples/sdk/openai-sdk.ts`](examples/sdk/openai-sdk.ts) (`responses.create({ stream: true })` + `parseOpenAIResponsesResponse` + `toToolExchange`)
- **Vercel AI SDK (`ai`)** — [`examples/sdk/vercel-ai-sdk.ts`](examples/sdk/vercel-ai-sdk.ts) (`VercelAiProjectionAdapter` + `generateText` / `streamText` with tool step capture)

## Harness Integrations

- **[`@sayedhfatimi/pi-cairn`](https://github.com/sayedhfatimi/pi-cairn)** — Official [Pi](https://pi.dev) coding agent package (`pi install npm:@sayedhfatimi/pi-cairn`). Defaults to zero-config **`controllerMode: "autonomous"`** (with KV-cache-safe Zone 4 pressure nudges and `/cairn controller human` opt-in for manual control), persists `cairn` state branch-natively on Pi's JSONL session tree (`/fork`, `/clone`, `/tree`, `/resume`) with universal Zone 1 cache immutability, `/cairn` tab autocomplete, footer HUD, and serialized RPC control. Live-benchmarked on `pi v1.10.0` across Anthropic (`claude-sonnet-5-5`, 25:1 cache write:read: **`−71.1%` input / `−16.5%` USD cost** in harness-driven mode and **`−75.5%` input / `−10.7%` USD cost** with **zero `/cairn` commands** in `autonomous` mode, both at **100/100** deterministic output quality on the 10-task adversarial Policy Engine suite; **`−66.9%` input / `−4.1%` cost** on Bench A), OpenAI (`gpt-5.4-mini`: **`−69.1%` input / `−35.7%` cost** on Bench B), and Gemini (`gemini-3.5-flash-lite`: **`−64.4%` input / `−3.7%` cost** on Bench B).
- **[`@sayedhfatimi/opencode-cairn`](https://github.com/sayedhfatimi/opencode-cairn)** — Official OpenCode V2 plugin (`opencode plugin add @sayedhfatimi/opencode-cairn`; also works inside T3 Code via OpenCode). Defaults to zero-config **`controllerMode: "autonomous"`** (with KV-cache-safe Zone 4 pressure nudges, `/cairn controller human` opt-in, read-only parent → child Zone 2–3 inheritance + cross-session `cairn_restore`, and Stage-1 `<background-result>` observation masking). Field-tested autonomously on a real 132-step / 21-session Opus 5.5 orchestration (**`96.6k` peak vs. `329.2k` unpruned**, **`−69.5%` cumulative parent input**, **`92.2%` cache-read ratio**, **`0` compactions**), and live-benchmarked on `opencode v2.6.4` across Anthropic (`claude-sonnet-5-5`, 25:1 cache write:read: **`−69.5%` input / `−12.6%` USD cost / `−4.4%` latency** at **100/100** deterministic output quality on the 10-task adversarial Policy Engine suite; **`−69.8%` input / `−15.5%` cost** on Bench A; **`−46.1%` input / `−7.7%` cost** on Bench B), OpenAI (`−58.5%` / `−42.6%` on Bench B), and Gemini (`−72.2%` / `−18.4%` on Bench A) with `6/6` recall and lossless `cairn_restore` recovery.

## Development & Reference CLI

```bash
bun install
bun run check      # Biome + strict tsc (including tsconfig.core.json purity check) + bun test
bun run build      # Emit ESM JS + .d.ts + sourcemaps to dist/
bun run bench      # Run reproducible 10-task token/cache benchmark
bun run cli:demo   # Interactive terminal demo in mock mode (/plan, /pin, /sleep, /close, /compact, /inspect)
```

The reference CLI (`examples/cli.ts`) also supports all four live providers plus local OpenAI-compatible servers (Ollama, vLLM, LM Studio, OpenRouter, LiteLLM) using `parseResponse()` and the real fetch-backed summarizers:

```bash
bun run examples/cli.ts --provider=anthropic --model=claude-sonnet-5-5
bun run examples/cli.ts --provider=openai --model=gpt-4o-mini
bun run examples/cli.ts --provider=gemini --model=gemini-3.5-flash-lite
bun run examples/cli.ts --provider=openai-chat --base-url=http://localhost:11434/v1 --model=qwen2.5-coder:7b
```

## License

Apache-2.0 — see [LICENSE](LICENSE).
