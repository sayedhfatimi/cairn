# Live Provider Verification (`@sayedhfatimi/cairn`)

**Verified date:** 2026-12-20; the `anthropic-thinking` and `openai-chat-reasoning` scenarios on 2026-12-23; `openai-responses-reasoning` and `anthropic-thinking` again on 2026-12-24
**Harness script:** [scripts/live-verify.ts](../scripts/live-verify.ts)
**Companion doc:** [10-Task Benchmarks & Findings](benchmarks.md)

Every wire adapter and fetch-backed LLM summarizer shipped in `@sayedhfatimi/cairn` was executed end-to-end against real provider endpoints across a 6-turn coding-session sequence to verify outbound serialization, inbound `parseResponse()` decoding, live KV prompt-cache prefix stability, real LLM Stage-2 mid-task compaction, and real LLM Zone 3 `consolidatePins`.

## Reproducing Locally

The live harness is opt-in and never runs during `bun test`. Supply one or more provider API keys in your environment and run:

```bash
CAIRN_LIVE_TEST=1 \
ANTHROPIC_API_KEY=... \
OPENAI_API_KEY=... \
GEMINI_API_KEY=... \
bun run live:verify
```

Optional model overrides: `CAIRN_ANTHROPIC_MODEL`, `CAIRN_OPENAI_MODEL`, `CAIRN_GEMINI_MODEL`.

Three more scenarios cover thinking and reasoning models:

- **`anthropic-thinking`** (`ANTHROPIC_API_KEY`): adaptive thinking with `prefix_mismatch_behavior: "error"` (beta `thinking-binding-controls-2026-08-01`), so any thinking block replayed after a history edit fails with HTTP 400. Seven tool rounds with a Stage-1 mask after the third and a real Stage-2 compaction after the fifth; each question names its file only by a counting puzzle, so the model reasons before every `read_file` call (the reply where the scenario looks for thinking), and each run's system prompt carries a fresh run id, so a rerun starts with a cold cache. Every request must return HTTP 200 with no `input_transformations`; on each request that only appends to the previous one, the replayed thinking runs on unbroken (every round replayed before is replayed again, plus each new round whose reply thought) and cache reads grow; after each edit the replayed thinking drops, then builds up again. Overrides: `CAIRN_ANTHROPIC_THINKING_MODEL`, `CAIRN_ANTHROPIC_SUMMARIZER_MODEL`, `CAIRN_ANTHROPIC_THINKING_EFFORT` (default `high`).
- **`openai-responses-reasoning`** (`OPENAI_API_KEY`): OpenAI Responses with a reasoning model (`CAIRN_OPENAI_REASONING_MODEL`, default `gpt-5.4-mini`) at `reasoning.effort` `CAIRN_OPENAI_REASONING_EFFORT` (default `medium`; the adapter sends no `reasoning`, and current reasoning models default to none). Five function-call rounds with a Stage-1 mask after the third; the model says one sentence before each call, so each round's `reasoning` items go back around a text preamble in the reply's order. Every request must return HTTP 200 and not be `incomplete`; no round may go back with reasoning its reply did not have; on append-only requests the replayed rounds grow, and after the mask they drop.
- **`openai-chat-reasoning`** (`OPENAI_API_KEY`): the 6-turn scenario below on OpenAI Chat Completions with a reasoning model (`CAIRN_OPENAI_REASONING_MODEL`); every request must carry `max_completion_tokens` and no `max_tokens`, and a reply cut off at the budget (`finish_reason: "length"`) fails the run.

`CAIRN_LIVE_SCENARIOS` (comma-separated: `anthropic`, `anthropic-thinking`, `openai-responses`, `openai-responses-reasoning`, `openai-chat`, `openai-chat-reasoning`, `gemini`) runs only the scenarios named; unset, every scenario whose key is set runs.

## Verification Scenario (6 Turns)

1. **Turn 1 — Baseline (cache seed):** Zone 1 (Harness Header + `read_file` tool schema), Zone 2 (Living Plan), Zone 3 (Active Pins + Lesson + Task 1 Stub) sized > 4,000 tokens to clear every provider's prompt-cache minimum.
2. **Turn 2 — Tool exchange + mid-task in-place Pin:** Appends a paired `tool_use` / `tool_result` exchange (`src/retry-policy.ts`) and an in-place mid-task Pin (`LIVE_PIN_MARKER (retry policy): All retries cap at 3 attempts.`) into Zone 4 without mutating Zones 1–3 (`prefixFingerprint` identical to Turn 1).
3. **Turn 3 — Stage-1 batch observation masking + archive restore:** Masks the Turn 2 tool payload into a restorable `ArchiveRef` placeholder and restores Task 1's archive span into Zone 4 (`prefixFingerprint` still identical to Turn 1).
4. **Turn 4 — Real LLM Stage-2 compaction (mid-task, Zone 4 only):** Compacts earlier Task 2 working spans (`2` spans) via the matching fetch-backed `SummarizationPort` (`@sayedhfatimi/cairn/adapters/summarizers`) while keeping `prefixFingerprint` byte-identical to Turn 1, and verifies `LIVE_PIN_MARKER` recall. Adds a second related in-place Pin (`LIVE_BACKOFF_MARKER: Initial backoff is 250ms...`) before closing Task 2.
5. **Turn 5 — Post-`closeTask` boundary pruning:** Closes Task 2 with zero summarization, promotes both retry-policy pins into Zone 3, resets Zone 4 to empty, and asserts that the model recalls `LIVE_PIN_MARKER` in Task 3.
6. **Turn 6 — Real LLM `consolidatePins` (Zone 3 consolidation):** Runs `session.consolidatePins({ includeStubs: true, approved: true })` via the real provider LLM (`pins 3→2, stubs 2→1`), sanitizes and commits the merge draft, and asserts that the model recalls **both** `3` retry attempts and `250ms` initial backoff from the consolidated Zone 3 pin.

## Cross-Provider Summary (2026-12-20)

| Adapter                 | Model                   | HTTP 200 | Turns 2–4 Prefix Cache Read (incl. Stage-2) | Real LLM Stage-2 | Real LLM `consolidatePins` | Post-Consolidation Recall (`3` & `250ms`) |
| ----------------------- | ----------------------- | -------: | ------------------------------------------: | ---------------: | -------------------------: | ----------------------------------------: |
| Anthropic Messages      | `claude-sonnet-5-5`     |      6/6 |                    **8,291 / 8,291 (100%)** |        `2` spans |      `pins 3→2, stubs 2→1` |                                       yes |
| OpenAI Responses        | `gpt-4o-mini`           |      6/6 |                           **3,968 / 3,968** |        `2` spans |      `pins 3→2, stubs 2→1` |                                       yes |
| OpenAI Chat Completions | `gpt-4o-mini`           |      6/6 |                     **3,968–4,096 / 4,096** |        `2` spans |      `pins 3→2, stubs 2→1` |                                       yes |
| Gemini GenerateContent  | `gemini-3.5-flash-lite` |      6/6 |                     **2,158–2,375** (T1–T3) |        `2` spans |      `pins 3→2, stubs 2→1` |                                       yes |

## Per-Adapter Measurements

### Anthropic Messages (`claude-sonnet-5-5`) — PASS (6/6 HTTP 200)

| Turn                                                    | HTTP | Prefix FP      |  Same Prefix? | Input Tok | Cache Read | Cache Write | Output Tok |
| ------------------------------------------------------- | ---: | -------------- | ------------: | --------: | ---------: | ----------: | ---------: |
| 1. Baseline (cold seed run)                             |  200 | `039be6d2367f` |           yes |       103 |          0 |       8,291 |         28 |
| 2. Tool exchange + mid-task Pin                         |  200 | `039be6d2367f` |           yes |     1,352 |  **8,291** |           0 |         88 |
| 3. Stage-1 mask + archive restore                       |  200 | `039be6d2367f` |           yes |       421 |  **8,291** |           0 |         96 |
| 4. Real LLM Stage-2 compact (`2` spans)                 |  200 | `039be6d2367f` |           yes |       840 |  **8,291** |           0 |         68 |
| 5. Post-`closeTask` (cold Zone 3 rebuild)               |  200 | `37f2d12c3811` | no (expected) |       114 |  **6,522** |       1,952 |         15 |
| 6. Real LLM `consolidatePins` (`3→2` pins, `2→1` stubs) |  200 | `6e385cdf4c1b` | no (expected) |       115 |  **6,522** |       1,993 |         39 |

- **100% prefix cache hit (`8,291 / 8,291`, `0` cache write)** across Turn 2 (tool exchange + mid-task pin), Turn 3 (Stage-1 masking + archive restore), **and Turn 4 (real LLM Stage-2 mid-task compaction)**.
- On both Turn 5 (`closeTask`) and Turn 6 (real LLM `consolidatePins`), Zones 1–2 remained **100% cache-warm (`6,522` cache read)** while only the compacted Zone 3 block rewrote (`1,952` / `1,993` cache write). _(Re-verified on 2026-12-20 on `claude-sonnet-5-5` after `claude-sonnet-4-6` was deprecated; `claude-sonnet-4-6` previously passed 6/6 with `5,070 / 5,070` cache-read tokens and `4,046` Zones 1–2 cache-read.)_

### OpenAI Responses (`gpt-4o-mini` with `promptCacheKey`) — PASS (6/6 HTTP 200)

| Turn                                                    | HTTP | Prefix FP      |  Same Prefix? | Input Tok | Cache Read | Output Tok |
| ------------------------------------------------------- | ---: | -------------- | ------------: | --------: | ---------: | ---------: |
| 1. Baseline                                             |  200 | `0086663d54ad` |           yes |     4,104 |  **3,968** |         12 |
| 2. Tool exchange + mid-task Pin                         |  200 | `0086663d54ad` |           yes |     4,826 |  **3,968** |         10 |
| 3. Stage-1 mask + archive restore                       |  200 | `0086663d54ad` |           yes |     4,294 |  **3,968** |         13 |
| 4. Real LLM Stage-2 compact (`2` spans)                 |  200 | `0086663d54ad` |           yes |     4,291 |  **3,968** |         14 |
| 5. Post-`closeTask` (Zone 4 pruned)                     |  200 | `b65d4d1c6322` | no (expected) |     4,210 |  **4,096** |         12 |
| 6. Real LLM `consolidatePins` (`3→2` pins, `2→1` stubs) |  200 | `7461a38b69f0` | no (expected) |     3,828 |  **2,816** |         17 |

### OpenAI Chat Completions (`gpt-4o-mini`) — PASS (6/6 HTTP 200)

| Turn                                                    | HTTP | Prefix FP      |  Same Prefix? | Input Tok | Cache Read | Output Tok |
| ------------------------------------------------------- | ---: | -------------- | ------------: | --------: | ---------: | ---------: |
| 1. Baseline                                             |  200 | `9ead2c4f8d4a` |           yes |     4,107 |  **3,968** |         11 |
| 2. Tool exchange + mid-task Pin                         |  200 | `9ead2c4f8d4a` |           yes |     4,828 |  **4,096** |          9 |
| 3. Stage-1 mask + archive restore                       |  200 | `9ead2c4f8d4a` |           yes |     4,298 |  **4,096** |         13 |
| 4. Real LLM Stage-2 compact (`2` spans)                 |  200 | `9ead2c4f8d4a` |           yes |     4,294 |  **3,968** |         13 |
| 5. Post-`closeTask` (Zone 4 pruned)                     |  200 | `ea9fe9637d51` | no (expected) |     4,214 |  **4,096** |         14 |
| 6. Real LLM `consolidatePins` (`3→2` pins, `2→1` stubs) |  200 | `e091f969ebc6` | no (expected) |     4,179 |  **4,096** |         16 |

### Gemini GenerateContent (`gemini-3.5-flash-lite`) — PASS (6/6 HTTP 200)

| Turn                                                    | HTTP | Prefix FP      |  Same Prefix? | Input Tok | Cache Read | Output Tok |
| ------------------------------------------------------- | ---: | -------------- | ------------: | --------: | ---------: | ---------: |
| 1. Baseline                                             |  200 | `1f49f1993441` |           yes |     4,194 |  **2,158** |         10 |
| 2. Tool exchange + mid-task Pin                         |  200 | `1f49f1993441` |           yes |     4,927 |  **2,375** |          9 |
| 3. Stage-1 mask + archive restore                       |  200 | `1f49f1993441` |           yes |     4,388 |  **2,367** |         11 |
| 4. Real LLM Stage-2 compact (`2` spans)                 |  200 | `1f49f1993441` |           yes |     4,379 |          0 |          9 |
| 5. Post-`closeTask` (Zone 4 pruned)                     |  200 | `183c0982be3d` | no (expected) |     4,317 |  **2,280** |         17 |
| 6. Real LLM `consolidatePins` (`3→2` pins, `2→1` stubs) |  200 | `bf9840a7f8eb` | no (expected) |     4,285 |          0 |         18 |

## Thinking and Reasoning Scenarios (2026-12-23)

### Anthropic Messages, adaptive thinking, effort `high` (`claude-sonnet-5-6`, summarizer `claude-haiku-5-5`) — PASS (14/14 HTTP 200)

| Request                                   | HTTP | Stop     | Tool rounds | With thinking | Cache Read | Cache Write | Output Tok | input_transformations |
| ----------------------------------------- | ---: | -------- | ----------: | ------------: | ---------: | ----------: | ---------: | --------------------: |
| round 1: question                         |  200 | tool_use |           0 |             0 |          0 |       8,462 |        132 |                     0 |
| round 1: after tool result 1              |  200 | end_turn |           1 |             1 |      8,462 |       1,425 |         46 |                     0 |
| round 2: question                         |  200 | tool_use |           1 |             1 |      9,887 |         102 |         99 |                     0 |
| round 2: after tool result 1              |  200 | end_turn |           2 |             2 |      9,989 |       1,392 |         37 |                     0 |
| round 3: question                         |  200 | tool_use |           2 |             2 |     11,381 |         103 |         95 |                     0 |
| round 3: after tool result 1              |  200 | end_turn |           3 |             3 |     11,484 |       1,388 |         37 |                     0 |
| round 4: question (after Stage-1 mask)    |  200 | tool_use |           3 |             1 |      8,462 |         781 |        103 |                     0 |
| round 4: after tool result 1              |  200 | end_turn |           4 |             2 |      9,243 |       1,396 |         37 |                     0 |
| round 5: question                         |  200 | tool_use |           4 |             2 |     10,639 |         103 |         96 |                     0 |
| round 5: after tool result 1              |  200 | end_turn |           5 |             3 |     10,742 |       1,389 |         37 |                     0 |
| round 6: question (after Stage-2, 1 span) |  200 | tool_use |           1 |             0 |      8,326 |       2,265 |        102 |                     0 |
| round 6: after tool result 1              |  200 | end_turn |           2 |             1 |     10,591 |       1,395 |         48 |                     0 |
| round 7: question                         |  200 | tool_use |           2 |             1 |     11,986 |         103 |         98 |                     0 |
| round 7: after tool result 1              |  200 | end_turn |           3 |             2 |     12,089 |       1,391 |         37 |                     0 |

- With `prefix_mismatch_behavior: "error"`, no request was rejected and none carried `input_transformations`: every replayed thinking block matched its history. Every round thought before its tool call; on append-only requests the replayed thinking grew by one round each time and cache reads grew; after the Stage-1 mask and after Stage-2 compaction the replayed thinking dropped to the rounds after the edit, then built up again.
- Earlier attempts the same day, before the scenario's question was changed, failed without any HTTP error: when the question named the file outright, adaptive thinking skipped it (no thinking at `high`, one round at `max`), and a rerun within the cache lifetime read the previous run's cache, so the cache-growth check failed.

### OpenAI Chat Completions, reasoning model (`gpt-5.4-mini`) — PASS (6/6 HTTP 200)

| Turn                                                    | HTTP | Prefix FP      |  Same Prefix? | Input Tok | Cache Read | Cache Write | Output Tok |
| ------------------------------------------------------- | ---: | -------------- | ------------: | --------: | ---------: | ----------: | ---------: |
| 1. Baseline (cache seed)                                |  200 | `9ead2c4f8d4a` |           yes |     4,191 |          0 |           0 |         12 |
| 2. Tool exchange + mid-task Pin                         |  200 | `9ead2c4f8d4a` |           yes |     4,922 |  **4,096** |           0 |          9 |
| 3. Stage-1 mask + archive restore                       |  200 | `9ead2c4f8d4a` |           yes |     4,392 |  **4,096** |           0 |         13 |
| 4. Real LLM Stage-2 compact (`2` spans)                 |  200 | `9ead2c4f8d4a` |           yes |     4,468 |  **4,096** |           0 |          8 |
| 5. Post-`closeTask` (Zone 4 pruned)                     |  200 | `ea9fe9637d51` | no (expected) |     4,298 |  **2,560** |           0 |         11 |
| 6. Real LLM `consolidatePins` (`3→2` pins, `2→1` stubs) |  200 | `c83a0892955c` | no (expected) |     4,281 |  **2,560** |           0 |         15 |

- Every request carried `max_completion_tokens` and no `max_tokens`, and no reply was cut off at the budget.

## Reasoning Replay Scenarios (2026-12-24)

Run before the 0.13.0 release (Zone 4 replay counting, OpenAI Responses reasoning replay).

### OpenAI Responses, reasoning items, effort `medium` (`gpt-5.4-mini`) — PASS (10/10 HTTP 200)

| Request                                | HTTP | Status    | Tool rounds | With reasoning | Cache Read | Output Tok |
| -------------------------------------- | ---: | --------- | ----------: | -------------: | ---------: | ---------: |
| round 1: question                      |  200 | completed |           0 |              0 |          0 |        232 |
| round 1: after tool result 1           |  200 | completed |           1 |              1 |      3,200 |         65 |
| round 2: question                      |  200 | completed |           1 |              1 |      3,200 |        168 |
| round 2: after tool result 1           |  200 | completed |           2 |              2 |      4,224 |         30 |
| round 3: question                      |  200 | completed |           2 |              2 |      4,224 |        170 |
| round 3: after tool result 1           |  200 | completed |           3 |              3 |      5,120 |         30 |
| round 4: question (after Stage-1 mask) |  200 | completed |           3 |              1 |      3,200 |        160 |
| round 4: after tool result 1           |  200 | completed |           4 |              2 |      3,840 |         51 |
| round 5: question                      |  200 | completed |           4 |              2 |      3,840 |        280 |
| round 5: after tool result 1           |  200 | completed |           5 |              3 |      4,736 |        267 |

- OpenAI accepted every request with replayed `reasoning` items placed around the reply's text preamble in the reply's order (no `include`, default `store`). On append-only requests the replayed rounds grew by one each time; after the Stage-1 mask they dropped to the rounds after the edit, then built up again.
- A first attempt the same day sent no `reasoning` parameter: `gpt-5.4-mini` then did not reason at all (every request HTTP 200, no `reasoning` items, so nothing to replay), and the run failed its "two or more rounds replayed" check. The scenario now asks for an effort.

### Anthropic Messages, adaptive thinking, effort `high` (`claude-sonnet-5-6`, summarizer `claude-haiku-5-5`) — PASS (14/14 HTTP 200)

| Request                                   | HTTP | Stop     | Tool rounds | With thinking | Cache Read | Cache Write | Output Tok | input_transformations |
| ----------------------------------------- | ---: | -------- | ----------: | ------------: | ---------: | ----------: | ---------: | --------------------: |
| round 1: question                         |  200 | tool_use |           0 |             0 |          0 |       8,460 |        114 |                     0 |
| round 1: after tool result 1              |  200 | end_turn |           1 |             1 |      8,460 |       1,407 |         32 |                     0 |
| round 2: question                         |  200 | tool_use |           1 |             1 |      9,867 |          98 |         87 |                     0 |
| round 2: after tool result 1              |  200 | end_turn |           2 |             2 |      9,965 |       1,380 |         33 |                     0 |
| round 3: question                         |  200 | tool_use |           2 |             2 |     11,345 |          99 |         83 |                     0 |
| round 3: after tool result 1              |  200 | end_turn |           3 |             3 |     11,444 |       1,376 |         42 |                     0 |
| round 4: question (after Stage-1 mask)    |  200 | tool_use |           3 |             1 |      8,460 |         751 |         99 |                     0 |
| round 4: after tool result 1              |  200 | end_turn |           4 |             2 |      9,211 |       1,392 |         33 |                     0 |
| round 5: question                         |  200 | tool_use |           4 |             2 |     10,603 |          99 |         97 |                     0 |
| round 5: after tool result 1              |  200 | end_turn |           5 |             3 |     10,702 |       1,390 |         33 |                     0 |
| round 6: question (after Stage-2, 1 span) |  200 | tool_use |           1 |             0 |      8,324 |       2,392 |        125 |                     0 |
| round 6: after tool result 1              |  200 | end_turn |           2 |             1 |     10,716 |       1,418 |         37 |                     0 |
| round 7: question                         |  200 | tool_use |           2 |             1 |     12,134 |         103 |         97 |                     0 |
| round 7: after tool result 1              |  200 | end_turn |           3 |             2 |     12,237 |       1,390 |         37 |                     0 |

- Same result as on 2026-12-23: counting the replayed thinking in Zone 4 (`replayTexts`) changes the budget, not the wire.

## Live Engineering Findings

1. **Anthropic dual-breakpoint isolation works across both `closeTask` and `consolidatePins`:** Placing `cache_control: { type: "ephemeral" }` breakpoints at Zone 2 and Zone 3 allowed both Turn 5 (`closeTask`) and Turn 6 (`consolidatePins`) to rewrite Zone 3 (`1,952` / `1,993` tokens on `claude-sonnet-5-5`) without invalidating Zones 1–2 (`6,522` tokens read directly from cache), while mid-task Stage-2 compaction stayed **100% cache-hit (`8,291 / 8,291`)**.
2. **OpenAI Responses benefits materially from `prompt_cache_key`:** Without `prompt_cache_key`, Turn 2 and Turn 3 on `gpt-4o-mini` routed to cold shards (`0` cached tokens read) despite byte-identical prefixes. Passing `promptCacheKey` on `OpenAIResponsesAdapter` produced sticky `3,968`–`4,096` cache hits across Turns 1–5 and preserved `2,816` cached prefix tokens after Zone 3 consolidation reduced total prompt size (`4,210 → 3,828`).
3. **Gemini 3.x requires `thoughtSignature` on `functionCall` parts:** Live execution against `gemini-3.5-flash-lite` rejected replayed `functionCall` parts that lacked `thoughtSignature` (HTTP 400). `ToolUseBlock` supports vendor-agnostic `providerMetadata?: Readonly<Record<string, unknown>>`, `parseGeminiResponse` captures inbound `thoughtSignature` automatically, and `GeminiGenerateContentAdapter` round-trips it with Google's documented `"skip_thought_signature_validator"` fallback (configurable via `defaultThoughtSignature`).
4. **Zero-dependency `LlmSummarizer` JSON sanitization is rock-solid across all 4 providers:** Every tested model (`claude-sonnet-5-5`, `gpt-4o-mini`, `gemini-3.5-flash-lite`) produced valid consolidation drafts merging the two overlapping retry-policy pins (`pins 3→2`) and rolling up the two completed task stubs (`stubs 2→1`) without losing either numeric constraint (`3` retries, `250ms` initial backoff).

## Scope & What Was Not Tested Live

- Streaming SSE chunk reassembly (wire adapters provide pure outbound `serialize()` and pure inbound `parseResponse()` over complete response payloads; HTTP transport and streaming remain the responsibility of the host harness).
