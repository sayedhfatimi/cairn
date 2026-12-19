# cairn

> Embeddable, harness-agnostic hexagonal/DDD context manager for long-lived coding sessions.

`cairn` separates append-only **Canonical Session State** (everything that happened) from compiled, budget-bound, KV-cache-aware **Request Projections** (what the model sees on a single request).

## Key Principles

- **Two data planes:** Pruning excludes material from a compiled request projection without ever deleting canonical history; archived tasks and spans remain restorable on demand.
- **Four-zone prefix-cache layout:** Harness Header -> Living Plan -> Consolidated Survivors (Pins, token-capped Lessons, Task Stubs) -> Primary Cache Breakpoint -> Active Working Material.
- **Two kinds of forgetting:** Mid-task pressure relief (deterministic batch observation masking first, pin-safe LLM compaction second) and zero-summarization task-boundary pruning (`closeTask`).
- **Epistemic authority:** Model proposals never silently promote into authoritative Pins, Lessons, or Living Plan revisions; protected zones never silently evict under budget overflow (`BudgetConflict`).
- **Cold-cache resume guardrails:** Detects resuming stale sessions after provider `cacheTTL` expires and surfaces an advisory (or optional confirmation gate) before paying a cold-cache write.
- **Zero-harm progressive disclosure:** Sessions that use no power-user features pass through transparently until natural context pressure.

## Package Subpath Exports

- `@sayedhfatimi/cairn` / `@sayedhfatimi/cairn/core` — pure, zero-dependency domain core, projection compiler, ports, and `ContextSession` service
- `@sayedhfatimi/cairn/adapters/memory` — deterministic in-memory adapters for testing and simulation
- `@sayedhfatimi/cairn/adapters/jsonl` — append-only JSONL `SessionStore`
- `@sayedhfatimi/cairn/adapters/anthropic` — Anthropic Messages API wire-format `ProviderAdapter`
- `@sayedhfatimi/cairn/adapters/openai` — OpenAI Responses API wire-format `ProviderAdapter`
- `@sayedhfatimi/cairn/adapters/gemini` — Gemini GenerateContent API wire-format `ProviderAdapter`

## Development

```bash
bun install
bun run check
bun run build
```

## License

Apache-2.0 — see [LICENSE](LICENSE).
