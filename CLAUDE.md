# cairn

Embeddable, harness-agnostic hexagonal/DDD context manager for long-lived coding sessions.

## Durable design memory

Specs, plans, decisions, trackers, and session logs live in `dev-vault` under `projects/cairn/`:

- Project home: `~/Projects/dev-vault/projects/cairn/cairn.md`
- Design spec: `~/Projects/dev-vault/projects/cairn/specs/2026-12-18-embeddable-context-manager.md`
- Active implementation plan: `~/Projects/dev-vault/projects/cairn/plans/2026-12-19-cairn-v1.md`
- Standing rules: `~/Projects/dev-vault/_shared/working-rules.md`

## Tooling & quality gate

- Use **`bun`** exclusively (`bun install`, `bun test`, `bun run check`, `bun run build`). Never use npm/pnpm/yarn.
- Lint/format with **Biome** (`bun run lint`, `bun run lint:fix`).
- Before committing, `bun run check` (`biome check`, `tsc --noEmit` across root and `tsconfig.core.json`, and `bun test`) and `bun run build` must be green.

## Architectural boundaries

- **`src/core/**` is strictly pure and runtime-agnostic:** zero external runtime dependencies, zero `node:*` / `bun` / DOM globals, and zero imports from `src/adapters/**`. Enforced at compile time by `tsconfig.core.json` (`types: []`, `lib: ["ES2022"]`).
- **Adapters isolate vendor and storage details:** wire schemas (Anthropic, OpenAI, Gemini) and filesystem I/O (JSONL) live strictly under `src/adapters/**`.
- **Generic primitive:** no coupling to any specific host harness, vault, skill suite, or downstream adopter.
