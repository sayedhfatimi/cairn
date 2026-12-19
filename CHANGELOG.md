# Changelog

All notable changes to `@sayedhfatimi/cairn` are documented in this file.

## 0.1.0 (2026-12-19)

Initial reference release of `cairn` — an embeddable, harness-agnostic hexagonal/DDD context manager for long-lived coding sessions.

### Core (`@sayedhfatimi/cairn` / `@sayedhfatimi/cairn/core`)

- **Two data planes & append-only event log:** Immutable `CanonicalEvent` stream (`CAIRN_SCHEMA_VERSION = 1`) folded deterministically into `CanonicalSessionState` separated from compiled, budget-bound `RequestProjection` views.
- **Four-zone KV-cache-aware Projection Compiler:** Deterministic Zone 1 (Harness Header), Zone 2 (versioned Living Plan), Zone 3 (Consolidated Survivors: Pins, token-capped Lessons, Task Stubs), explicit `primaryCacheBreakpoint`, and Zone 4 (Active Working Material) with pure ES2022 SHA-256 `prefixFingerprint`.
- **Two kinds of forgetting:**
  - Mid-task pressure relief: Stage-1 deterministic batch observation masking (pin-safe, recency-aware, gated by `minReclaimTokens`) followed by Stage-2 pin-safe & tool-group-safe span segmentation via `SummarizationPort`.
  - Task-boundary pruning (`closeTask`): zero-summarization reset of Zone 4 for `completed` and `abandoned` tasks, promoting active in-place mid-task pins cleanly into Zone 3 and leaving a restorable `TaskStub` (`ArchiveRef`).
- **Epistemic authority & overflow guardrails:** `strict` and `provisional` (`[PROVISIONAL — UNAPPROVED]`) approval modes with zero silent promotion, Lesson token-cap refusal (`LessonCapExceededError`), explicit consolidation diff approval (`consolidatePins`), two-cause `BudgetConflict` (`protected_headroom_breached` and `working_material_overflow`), `ConsolidationSuggestedAdvisory` at `pinsSoftCap`, and Cold-Cache Pre-Flight Advisory / Confirmation guardrail.
- **Lean handoffs & async session orchestration:** `exportHandoff` / `ingestHandoff`, content-addressed per-model `TokenCache`, and `ContextSession` orchestrating all five driven ports (`SessionStore`, `ProviderAdapter`, `SummarizationPort`, `GovernancePort`, optional `PlanMirror`).
- **Zero runtime dependencies:** `src/core/**` is verified pure `ES2022` (`tsconfig.core.json` with `types: []`).

### Adapters

- `@sayedhfatimi/cairn/adapters/memory`: deterministic in-memory `SessionStore`, `MockProviderAdapter`, `DeterministicSummarizer`, `ScriptedGovernancePort`, `InMemoryPlanMirror`, and `ManualClock`.
- `@sayedhfatimi/cairn/adapters/jsonl`: append-only JSONL `SessionStore` with schema version header, optimistic concurrency enforcement, and path-traversal guards.
- `@sayedhfatimi/cairn/adapters/anthropic`: zero-dependency Anthropic Messages API wire serializer with `cache_control: { type: "ephemeral" }` breakpoints, strict alternation, and `tool_result` ordering validation.
- `@sayedhfatimi/cairn/adapters/openai`: zero-dependency OpenAI Responses API wire serializer with stable leading `developer` prefix items and `call_id` pairing validation.
- `@sayedhfatimi/cairn/adapters/gemini`: zero-dependency Gemini GenerateContent API wire serializer with ordered `systemInstruction.parts` and `functionCall`/`functionResponse` pairing validation.

### Verification

- End-to-end 6-property verification suite (ten-adapter multi-task continuity, byte-level prefix-cache stability, API structural integrity, authority & overflow safety, Thursday cold-cache resume + 10-task benchmark, and zero-harm progressive disclosure): 71 tests / 810 assertions passing.
