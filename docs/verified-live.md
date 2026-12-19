# Live Provider Verification (`@sayedhfatimi/cairn`)

**Verified date:** 2026-12-19
**Harness script:** [scripts/live-verify.ts](../scripts/live-verify.ts)
**Companion doc:** [10-Task Benchmarks & Findings](benchmarks.md)

Every wire adapter shipped in `@sayedhfatimi/cairn` was executed end-to-end against real provider endpoints across a 4-turn coding-session sequence to verify both wire-schema acceptance and live KV prompt-cache prefix stability.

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

## Verification Scenario (4 Turns)

1. **Turn 1 — Baseline:** Zone 1 (Harness Header + `read_file` tool schema), Zone 2 (Living Plan), Zone 3 (Active Pins + Lesson + Task 1 Stub) sized > 4,000 tokens to clear every provider's prompt-cache minimum.
2. **Turn 2 — Tool exchange + mid-task in-place Pin:** Appends a paired `tool_use` / `tool_result` exchange and an in-place mid-task Pin (`LIVE_PIN_MARKER: All retries cap at 3 attempts.`) into Zone 4 without mutating Zones 1–3 (`prefixFingerprint` identical to Turn 1).
3. **Turn 3 — Stage-1 batch observation masking + archive restore:** Masks the Turn 2 tool payload into a restorable `ArchiveRef` placeholder and restores Task 1's archive span into Zone 4 (`prefixFingerprint` still identical to Turn 1).
4. **Turn 4 — Post-`closeTask` boundary pruning:** Closes Task 2 with zero summarization, promotes `LIVE_PIN_MARKER` into Zone 3, resets Zone 4 to empty, and asserts that the model recalls the promoted pin in Task 3.

## Cross-Provider Summary (2026-12-19)

| Adapter                 | Model                   | HTTP 200 | Turns 2–3 Prefix Cache Read | Post-`closeTask` Cache Behavior                      | Promoted Pin Recalled |
| ----------------------- | ----------------------- | -------: | --------------------------: | ---------------------------------------------------- | --------------------: |
| Anthropic Messages      | `claude-sonnet-4-6`     |      4/4 |    **5,055 / 5,055 (100%)** | Zones 1–2 stayed warm (`4,031` read), Zone 3 rewrote |                   yes |
| OpenAI Responses        | `gpt-4o-mini`           |      4/4 |           **4,096 / 4,096** | `3,968` cached tokens read                           |                   yes |
| OpenAI Chat Completions | `gpt-4o-mini`           |      4/4 |           **4,736 / 4,096** | `4,096` cached tokens read                           |                   yes |
| Gemini GenerateContent  | `gemini-3.5-flash-lite` |      4/4 |           **2,149 / 2,142** | `0` on boundary turn (single expected prefix shift)  |                   yes |

## Per-Adapter Measurements

### Anthropic Messages (`claude-sonnet-4-6`) — PASS (4/4 HTTP 200)

| Turn                                      | HTTP | Prefix FP      |  Same Prefix? | Input Tok | Cache Read | Cache Write | Output Tok |
| ----------------------------------------- | ---: | -------------- | ------------: | --------: | ---------: | ----------: | ---------: |
| 1. Baseline (cold seed run)               |  200 | `1ef1514e126f` |           yes |       341 |          0 |       5,055 |         28 |
| 2. Tool exchange + mid-task Pin           |  200 | `1ef1514e126f` |           yes |     1,239 |  **5,055** |           0 |         22 |
| 3. Stage-1 mask + archive restore         |  200 | `1ef1514e126f` |           yes |       609 |  **5,055** |           0 |         15 |
| 4. Post-`closeTask` (cold Zone 3 rebuild) |  200 | `aff63056a20b` | no (expected) |       349 |  **4,031** |       1,094 |         23 |

- **100% prefix cache hit (`5,055 / 5,055`, `0` cache write)** across Turn 2 (tool exchange + mid-task pin) and Turn 3 (Stage-1 masking + archive restore).
- At `closeTask` (Turn 4), Zones 1–2 remained **100% cache-warm (`4,031` cache read)** while only the updated Zone 3 rewrote (`1,094` cache write).

### OpenAI Responses (`gpt-4o-mini` with `promptCacheKey`) — PASS (4/4 HTTP 200)

| Turn                                | HTTP | Prefix FP      |  Same Prefix? | Input Tok | Cache Read | Output Tok |
| ----------------------------------- | ---: | -------------- | ------------: | --------: | ---------: | ---------: |
| 1. Baseline                         |  200 | `3b86ce3fce3a` |           yes |     4,093 |  **3,968** |         14 |
| 2. Tool exchange + mid-task Pin     |  200 | `3b86ce3fce3a` |           yes |     4,804 |  **4,096** |         15 |
| 3. Stage-1 mask + archive restore   |  200 | `3b86ce3fce3a` |           yes |     4,287 |  **4,096** |         14 |
| 4. Post-`closeTask` (Zone 4 pruned) |  200 | `31c6a506230e` | no (expected) |     4,152 |  **3,968** |         10 |

### OpenAI Chat Completions (`gpt-4o-mini`) — PASS (4/4 HTTP 200)

| Turn                                | HTTP | Prefix FP      |  Same Prefix? | Input Tok | Cache Read | Output Tok |
| ----------------------------------- | ---: | -------------- | ------------: | --------: | ---------: | ---------: |
| 1. Baseline                         |  200 | `a3d01a0564c9` |           yes |     4,096 |  **3,968** |         10 |
| 2. Tool exchange + mid-task Pin     |  200 | `a3d01a0564c9` |           yes |     4,803 |  **4,736** |         11 |
| 3. Stage-1 mask + archive restore   |  200 | `a3d01a0564c9` |           yes |     4,285 |  **4,096** |         14 |
| 4. Post-`closeTask` (Zone 4 pruned) |  200 | `64f6d62ddc82` | no (expected) |     4,156 |  **4,096** |          9 |

### Gemini GenerateContent (`gemini-3.5-flash-lite`) — PASS (4/4 HTTP 200)

| Turn                                | HTTP | Prefix FP      |  Same Prefix? | Input Tok | Cache Read | Output Tok |
| ----------------------------------- | ---: | -------------- | ------------: | --------: | ---------: | ---------: |
| 1. Baseline                         |  200 | `9455d92b616f` |           yes |     4,184 |  **2,148** |         10 |
| 2. Tool exchange + mid-task Pin     |  200 | `9455d92b616f` |           yes |     4,899 |  **2,149** |          9 |
| 3. Stage-1 mask + archive restore   |  200 | `9455d92b616f` |           yes |     4,375 |  **2,142** |         11 |
| 4. Post-`closeTask` (Zone 4 pruned) |  200 | `dc1cab34fe46` | no (expected) |     4,253 |          0 |         16 |

## Live Engineering Findings

1. **Anthropic dual-breakpoint isolation works as designed:** Placing `cache_control: { type: "ephemeral" }` breakpoints at Zone 2 and Zone 3 allowed Turn 4 (`closeTask`) to rewrite Zone 3 (`1,094` tokens) without invalidating Zones 1–2 (`4,031` tokens read directly from cache).
2. **OpenAI Responses benefits materially from `prompt_cache_key`:** Without `prompt_cache_key`, Turn 2 and Turn 3 on `gpt-4o-mini` routed to cold shards (`0` cached tokens read) despite byte-identical prefixes. Passing `promptCacheKey` on `OpenAIResponsesAdapter` produced sticky `4,096`-token cache hits across Turns 2 and 3.
3. **Gemini 3.x requires `thoughtSignature` on `functionCall` parts:** Live execution against `gemini-3.5-flash-lite` rejected replayed `functionCall` parts that lacked `thoughtSignature` (HTTP 400). `ToolUseBlock` now supports an optional vendor-agnostic `providerMetadata?: Readonly<Record<string, unknown>>`, and `GeminiGenerateContentAdapter` round-trips `providerMetadata.thoughtSignature` with Google's documented `"skip_thought_signature_validator"` fallback (configurable via `defaultThoughtSignature`).

## Scope & What Was Not Tested Live

- Stage-2 LLM compaction and `consolidatePins` merge drafts (verified deterministically in `tests/verification/` using `DeterministicSummarizer`).
- Streaming SSE response handling (wire adapters serialize request payloads only; transport and streaming remain the responsibility of the host harness).
