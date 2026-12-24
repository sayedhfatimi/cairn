# Changelog

All notable changes to `@sayedhfatimi/cairn` are documented in this file.

## 0.13.0 (2026-12-24)

Sweep of the 2026-12-24 review. **Model-visible bytes change:** a Zone 4 restored span renders its header on its own line and every line of its content fenced with `"| "`, so the first request after upgrading rewrites the cache from the first restored span on. With the Anthropic adapter, replayed thinking now counts toward the budget, so relief and Stage 2 fire earlier in reasoning-heavy tasks; the OpenAI Responses request bytes change for reasoning models.

### Core (`@sayedhfatimi/cairn` / `@sayedhfatimi/cairn/core`)

- **Changed (model-visible): restored spans are fenced.** A Zone 4 restored span renders its `[Restored Archive <ref>]:` header on its own line and every line of its content as `"| " + line`, so archived text can't pass for a cairn line. The core wire goldens change accordingly, and the span's token count grows slightly.
- **Changed (model-visible): Zone 4 entries made during a tool round are anchored to it.** A pin, restored span or provisional proposal made while a tool round was open (no request prepared between its creation and the recording of that tool exchange) now sorts right after that exchange instead of before it. Proposals count only in provisional mode. Snapshots gain `unsentZone4EntrySeq` (optional, written only while set) and a tool exchange's `zone4AnchorFromSeq`.
- **Upgrade note:** a session resumed from a snapshot written by cairn 0.12.0 or earlier keeps its old Zone 4 order for entries made before that snapshot, while a full replay of the same log computes the new order; a host that switches between the two (for example after losing the snapshot) pays one cache rewrite from the first such entry on.
- **Known limit (L1):** withdrawing the tool exchange an entry is anchored to and recording it again identically moves that tool-created entry once (one cache rewrite). The plugins render these entries in their own envelope and are unaffected.
- **Changed (budget): replayed thinking counts in Zone 4.** New optional `ProviderAdapter.replayTexts` lists the texts an adapter sends with a recorded turn beyond what core renders; `compileProjection` (`CompileProjectionInput.replayTexts`) and `ContextSession` count them. The Anthropic adapter implements it, so threshold relief, Stage 2 and the overflow check fire earlier than before in reasoning-heavy tasks. Adapters without it count as before.
- **Fixed: a non-string task title no longer blocks `closeTask`.** `startTask` and `open` reject a non-string title with `InvariantViolationError`; a log or snapshot from 0.12.0 or earlier that holds one replays it as no title.
- **New: shared primitives for the plugins.** `fenceLines(text)`, `ReconcileOptions.compacted` with `compactedTurnIds(state)` (reconcile never lists a compacted turn as withdrawable), and `ABORTED_TOOL_RESULT_TEXT`.
- **Fixed: a long line's restore query window** is placed around the match itself, even when lower-casing lengthens the text before it.

### Adapters: OpenAI Responses (`@sayedhfatimi/cairn/adapters/openai`)

- **Changed (wire bytes): reasoning items are kept and replayed.** A reply's `reasoning` items are stored in its first function call's turn metadata (`providerMetadata.openaiReasoning`, including any `encrypted_content`, so they persist in the session log) and sent back in the reply's order, around any text preamble, while the history is append-only. The adapter still sends neither `store` nor `include`: with `store: false`, ask for `include: ["reasoning.encrypted_content"]` yourself.
- **Type change:** `OpenAIInputItem` gains `OpenAIReasoningItem` (code that switches over the union exhaustively needs a case for it).

### Adapters: summarizers (`@sayedhfatimi/cairn/adapters/summarizers`)

- **Fixed: refused or filtered replies are rejected.** `compactSpan` and `distillPin` throw for a refusal or content-filter stop (Anthropic `refusal`, OpenAI Chat `content_filter`, Gemini `SAFETY`, `RECITATION`, `PROHIBITED_CONTENT`, `BLOCKLIST`, `SPII`), as they do for truncation, instead of accepting its text as a summary or pin.

### Adapters: JSONL (`@sayedhfatimi/cairn/adapters/jsonl`)

- **Fixed: the recovery rewrite is durable.** After a torn tail in recovery mode, the rewrite fsyncs its temp file before the rename (a failure leaves the log as it was) and the directory after it; an error from the directory fsync is ignored, since the log already holds the new events.

### Tooling

- **`scripts/live-verify.ts`** gains the `openai-responses-reasoning` scenario, which asks for `reasoning.effort` (`CAIRN_OPENAI_REASONING_EFFORT`, default `medium`, validated before any paid call). It and `anthropic-thinking` passed live on 2026-12-24 (`gpt-5.4-mini`, `claude-sonnet-5-6` at effort `high`); see `docs/verified-live.md`.

## 0.12.0 (2026-12-23)

Sweep of open tracker items. **Model-visible bytes change:** compaction summaries and consolidated pins now render on one line, so the first request after upgrading rewrites the cache from the first such block on.

### Core (`@sayedhfatimi/cairn` / `@sayedhfatimi/cairn/core`)

- **New: Stage-2 cooldown after a summarizer failure.** When an automatic (threshold-only) Stage-2 compaction fails, automatic Stage 2 pauses for 60 s, doubling on each further failure up to 15 min, and resets after a success. The cooldown is in memory only (no event, no option). Overflow relief always tries, and an explicit compaction is never held back.
- **Changed: more text renders on one line.** `toSingleLine` also collapses U+0085, `\v` and `\f`; compaction summaries and consolidated pins (`mergedFrom`) are rendered on one line, as model-written lessons would be (core does not set `Lesson.authority` yet).

### Adapters: summarizers (`@sayedhfatimi/cairn/adapters/summarizers`)

- **Changed: the consolidation prompt** puts model-written pins, merged pins and stub lines on one line, and keeps human pins exactly as written.

### Adapters: JSONL (`@sayedhfatimi/cairn/adapters/jsonl`)

- **Fixed: `loadEvents` no longer returns half of a multi-event append.** An unlocked read is trusted only when no `.lock` exists after it and the file size equals the bytes read; otherwise it re-reads under the lock, waiting at most a reader budget no longer than a writer's (about 100 ms with defaults: `min(ceil(N/5), N)` of the writer's `N` retries), then returns what it read. The guarantee holds only while a writer frees its lock within that budget; a stalled lease holder can still be reclaimed, as before.

### Tooling

- **`scripts/live-verify.ts`** gains the `anthropic-thinking` (adaptive thinking with `prefix_mismatch_behavior: "error"`) and `openai-chat-reasoning` scenarios, selectable with `CAIRN_LIVE_SCENARIOS`; the thinking effort is validated before any paid call. Each thinking run starts with a cold cache, and each question names its file by a puzzle so the model reasons before its tool call. Both scenarios passed live on 2026-12-23 (`claude-sonnet-5-6` at effort `high`, `gpt-5.4-mini`); see `docs/verified-live.md`.

## 0.11.0 (2026-12-23)

Review sweep, phase 2: history sync for harness plugins. **Downgrade note:** a log containing a `TurnsWithdrawn` event can't be replayed by cairn 0.10.0 or earlier, so an older reader fails open unless a snapshot written after the last withdrawal exists, which it loads silently: it then keeps shaping the session from that snapshot, counts the withdrawn turns in `inspect`, and can still restore a withdrawn turn by its ArchiveRef.

### Core (`@sayedhfatimi/cairn` / `@sayedhfatimi/cairn/core`)

- **New: withdrawing turns.** `ContextSession.withdrawTurns` records a `TurnsWithdrawn` event that removes turns of the active task from the working view, for hosts whose history was reverted or edited after cairn recorded it. Withdrawn turns stay in the log; a restored span that holds a withdrawn turn is skipped whole, and `inspect` keeps their usage tokens but no longer counts them as turns.
- **New: reconciling a host's history with the log.** `reconcileRecordedTurns` compares the turns a host is about to record with the ones already recorded and returns `outcome`, `matched`, `divergedAt`, `withdrawable` (the recorded turn ids from the divergence on) and `pendingTail` (a last tool exchange still waiting for its result, which the caller must not record yet). `turnGroupsEquivalent` compares two turn groups.
- **New: `ReconcileOptions { drift, looseShape }`** (both off by default). `drift` tolerates in-place rewrites by the host or other extensions: tool result content is not compared, and a user turn whose text changed still matches when the next recorded turn does. One consequence: a retyped prompt followed by a byte-identical reply (such as "Done.") counts as the same turn. `looseShape` compares turns recorded in another shape, such as a host's stored transcript.
- **New: `HarnessCursorBase.converterVersion`**, an optional cursor field a plugin can use to tell when its message converter changed.
- Comparisons are cached per turn group, so **a turn group must not be changed after it has been compared**.

## 0.10.0 (2026-12-23)

Review sweep, phase 1. **Downgrade note:** a log that contains a late in-place pin approval (see Core) can't be replayed by cairn 0.9.4 or earlier.

### Adapters: Anthropic (`@sayedhfatimi/cairn/adapters/anthropic`)

- **Changed (wire): a rolling `cache_control` breakpoint on the last message**, so each tool round reads the earlier Zone 4 turns from the cache instead of only Zones 1–3.
- **Changed (wire): thinking blocks are kept and replayed.** They are persisted as `providerMetadata.anthropicThinking`, replayed append-only, and dropped from any turn a history edit (masking, compaction, restore) touches, so a request never carries a thinking block the API would reject. **Use one adapter instance per session**: an instance shared across sessions, or a fresh one mid-session, can't tell which thinking blocks are still valid.

### Adapters: Gemini (`@sayedhfatimi/cairn/adapters/gemini`)

- **Changed (wire): Zones 2–3 moved from `systemInstruction` into a leading user block wrapped in `<cairn_session_context>`.** `systemInstruction` now carries Zone 1 only, so it stays byte-stable across tasks.

### Adapters: OpenAI Chat (`@sayedhfatimi/cairn/adapters/openai-chat`)

- **Changed (wire): sends `max_completion_tokens` instead of `max_tokens`.** For a compatible server that still needs the old field, set `maxTokensParameter: "max_tokens"`.

### Adapters: all providers

- `UsageTelemetry` input tokens now include cache reads and writes, and output tokens include thinking/reasoning tokens.

### Adapters: summarizers (`@sayedhfatimi/cairn/adapters/summarizers`)

- Default request timeout of 120 s.
- A truncated or empty reply now throws instead of being stored as a summary, pin or merge draft.
- Roomier output budgets (compaction 2048, pin distillation 1024, consolidation 4096 tokens). The length asked for in the prompt is unchanged.
- Anthropic models that accept `output_config.effort` without a beta header get `effort: "low"` by default (option `effort`, `false` to omit it).
- `LlmCompleteFn` may return `{ text, stopReason }` as well as a string, so a custom transport can report truncation.

### Adapters: JSONL (`@sayedhfatimi/cairn/adapters/jsonl`)

- Session ids too long for a file name keep working; an existing `<id>.jsonl` is never renamed.
- A log whose header line was truncated recovers instead of failing to open.
- Faster appends.

### Core (`@sayedhfatimi/cairn` / `@sayedhfatimi/cairn/core`)

- **Fix: unknown enum values in old logs map to their defaults on replay**, so snapshots work again for sessions that had stored one. Validation is stricter at the entry points only; logs that replayed before still replay.
- **New: `toSingleLine`** collapses line breaks in stub lines, model-authored pins and provisional proposals.
- A Stage-2 compaction that fails only because the threshold was crossed now returns the request with a `CompactionFailedAdvisory` instead of throwing.
- PlanMirror writes are best-effort and retried; a failure surfaces as `PlanMirrorWriteFailedAdvisory`.
- Handles returned by `switchProvider` share one session.
- Governance callbacks run outside the op queue.
- New `StaleConsolidationError` when a consolidation draft no longer matches the pins and stubs it was built from.
- A pin approved late goes in place under the task that is active when it is approved.
- Call-time arguments are copied before they are stored.
- Ports marked `@deprecated` where a replacement exists.

## 0.9.4 (2026-12-22)

### Adapters (`@sayedhfatimi/cairn/adapters/jsonl`)

- **Fix: `loadEvents` could throw `Corrupt JSONL event` when it read while another process was appending.** When the last line is half-written it now re-reads under the file lock and applies the strict and `recoverTruncatedTail` rules to that read, falling back to today's handling if the lock can't be taken.
  - After a crash that left both a half-written line and a fresh lock, each read now waits for the lock timeout until the lock goes stale.
  - A reader can briefly hold the lock, so a writer with `lockMaxRetries: 0` can time out against it.

### Core (`@sayedhfatimi/cairn` / `@sayedhfatimi/cairn/core`)

- **Fix: lesson events and state are built from copies of the caller's `provenance` and `replacesLessonIds`** (`addLesson`, `proposeLesson`, `approveProposal` edits). Before, changing them while a write was in flight could leave a log that `resume` refused to replay.
- **Changed: a `SpanRestored` whose `restoreId` is already in the log is rejected**, as duplicate batch and compaction ids already were. A host that restarts `createSequentialIdGenerator` on resume could have written such a log, and a full replay of it now fails.
- Internal: `ApproveProposalEdits` is declared once (no public change).

## 0.9.3 (2026-12-22)

### Core (`@sayedhfatimi/cairn` / `@sayedhfatimi/cairn/core`)

- **Fix: `supersedePin` keeps a caller-supplied `provenance.excerptRange`** on the `PinSuperseded` event and the new pin, as `pin()` and `proposePin` already did. Persisted events gain `excerptRange` only when a caller supplies one.

### Docs

- Corrected the type name in the 0.6.0 notes: `PlanStage1MaskOptions` → `PlanStage1MaskInput`.

### Tests

- The golden model-text completeness check no longer depends on test order, and a failure names the missing keys.

## 0.9.2 (2026-12-22)

### Adapters (`@sayedhfatimi/cairn/adapters/jsonl`)

- **Fix: a leftover `.lock.reclaim` guard no longer wedges the JSONL store.** A process that crashed between creating the stale-lock reclaim guard and removing it (or whose guard `close()` failed) left `<file>.lock.reclaim` behind for good; every later append and snapshot then timed out with "Timed out acquiring JSONL advisory lock" until the file was deleted by hand.
  - A guard older than `lockStaleMs` is now treated as abandoned: it is captured under a private temp name, its age is judged on the captured file (a fresh guard captured by mistake is linked back), and the stale-lock reclaim proceeds.
  - A fresh guard (another process is reclaiming) is waited for with `lockRetryDelayMs` instead of a zero-delay spin; the guard carries the holder's token, and a guard that still carries our token is adopted or cleaned up.
  - On the stale-lock path only, the guard holder pauses `min(50 ms, lockStaleMs / 4)` before re-checking the lock, so a peer's in-flight mistaken capture lands first. This is a lease heuristic, as the lock itself is: a holder stalled for `lockStaleMs` or longer can still lose its lock, which only OS file locks would close.
  - `lockStaleMs <= 0` still disables stale reclaim; the free-lock and contended-lock paths are unchanged. No new option or export; a crash can leave a short-lived `<guard>.tmp.<pid>.<rand>` file, which blocks nothing.

## 0.9.1 (2026-12-21)

Refactor pass 1, internals (domain, compiler/application, adapters). No public API change: the runtime and type-level export lists of all 10 entry points are identical to 0.9.0, and model-visible text, wire bytes, persisted formats, error messages and id order are unchanged (pinned by golden and characterisation tests generated from 0.9.0).

### Core (`@sayedhfatimi/cairn` / `@sayedhfatimi/cairn/core`)

- `fold()` dispatches one handler per event type; `lastSeq` / `lastEventId` are set once per event. An event whose `type` is outside the known union now throws `TypeError('Unknown event type "…"')` instead of an engine-specific `TypeError` (invalid input only; same error class).
- `ContextSession` split into focused modules (session types, resume-state loading, compiler-side governance planners, token-priming enumerations shared with compilation, a single event-envelope helper); `context-session.ts` is down from ~1,800 to ~1,240 lines.
- Compiler: one active-task working view (compacted turns, Stage-1 masks, compaction anchor, in-place pins), `lifecycle.ts` split into archive / consolidation modules, `fingerprint.ts` split into SHA-256 / canonical JSON, shared selectors.
- `createParsedProviderResponse` now lives in the application layer and is exported through the application barrel; `ports/` holds contracts only. Same `./core` export.

### Adapters

- Wire adapters share internal helpers (`src/adapters/shared/`, not exported) for Zone 1–3 text, usage telemetry, tool arguments, role coalescing and a Zone 4 visitor with a compile-time exhaustiveness check.
- Summarizers split into `llm-summarizer` / `consolidation-draft` / `http` modules behind the same entry point; the four fetch factories share one builder. The memory fakes are split into one file each behind the same entry point.
- JSONL store lock and read paths split into named helpers with identical semantics; SQLite store reads go through `runSerialized`.
- Private member names in the emitted `.d.ts` of `JsonlSessionStore`, `SqliteSessionStore` and `GeminiGenerateContentAdapter` changed (only a subclass declaring a member of the same name would notice).

## 0.9.0 (2026-12-21)

### Core (`@sayedhfatimi/cairn` / `@sayedhfatimi/cairn/core`)

Refactor pass 1, public surface: additive exports for host harness plugins, named types and two renames with deprecated aliases. No behaviour change: model-visible text, persisted formats and id order are byte-identical (pinned by the new golden tests).

- **Harness primitives (`ids.ts`, `budget.ts`, `cache-pricing.ts`, `harness-cursor.ts`, `keyed-mutex.ts`, `passthrough-adapter.ts`):**
  - `sanitizeIdSegment(raw, fallback = "id")`: trims a host id and replaces `/` with `_` (falls back when empty).
  - `sanitizeBudgetPatch(raw)`: keeps only known `BudgetConfig` keys with finite values `>= 0` (integers for `maskRecencyTurns` / `compactionKeepRecentTurns`); `{}` for non-objects, arrays and `null`. It shares one key table with `validateBudgetConfig()`, whose check order and messages are unchanged.
  - `KeyedMutex` (`run(key, fn)`: FIFO per key, concurrent across keys, a rejection does not block the queue).
  - `inferCacheWriteToReadRatio(modelId)`: multi-vendor cache write/read pricing table (Claude 5.x 25, Claude 3.x/4.x 12.5, GPT-5/o3/o4 and Gemini Flash 10, GPT-4o 2, otherwise 4). `inferAnthropicCacheWriteToReadRatio` is unchanged.
  - `ProjectionPassthroughAdapter<TId>` and `ProjectionPassthroughAdapterOptions<TId>`: a `ProviderAdapter<RequestProjection>` for hosts that serialize themselves (identity `serialize()`, ~4 chars per token).
  - `HarnessCursorBase`, `isNonNegativeInt`, `readNonNegativeInt`, `hasValidNudgeAnchor`.
- **Model-visible constants (`model-text.ts`):**
  - `CAIRN_TOOL_NAMES` / `CairnToolName`: the ten `cairn_*` tool names, in plugin registration order.
  - `PROVISIONAL_MARKER` (`ProvisionalProposalWorkingEntry.marker` is typed from it).
  - `formatRestoreToolResult(ref, content)` (the `cairn_restore` result text, `(empty)` when there is no content) and `extractLegacyRestoreIds(text)`.
  - Restore-output labels recognised by `isRestoredArchiveOutput()`: `RESTORE_TOOL_RESULT_LABEL`, `RESTORE_TOOL_RESULT_READ_ONLY_TAG`, `LEGACY_RESTORE_ID_TAG`, `RESTORED_ARCHIVE_LABEL`, `FILTERED_ARCHIVE_LABEL`.
- **Renderers (`compiler/render.ts`):** `renderZone1Text`, `renderZone2Text`, `renderPinLine`, `renderLessonLine`, `renderStubLine`, `renderTurnGroupText`, `renderWorkingEntryText`. **Deprecated:** `formatZone1ForCounting`, `formatZone2ForCounting`, `formatPinForCounting`, `formatLessonForCounting`, `formatStubForCounting`, `formatTurnGroupForCounting`, `formatWorkingEntryForCounting` (the same functions under their old names).
- **Union tuples:** `APPROVAL_MODES`, `COLD_CACHE_MODES`, `CONTROLLER_MODES`, `EPISTEMIC_AUTHORITIES`, `PIN_KINDS`, `PIN_STATUSES`, `PIN_PLACEMENTS`, `LESSON_STATUSES`, `TASK_STATUSES`, `TASK_STUB_OUTCOMES`, `TASK_STUB_STATUSES`, `PROPOSAL_KINDS`, `PROPOSAL_STATUSES`, `MASK_TARGET_KINDS` (each union type is now derived from its tuple; members unchanged) and the guard `isOneOf(values, value)`.
- **Named types:**
  - `LessonStatus`, `TaskStubStatus`, `TaskCloseOutcome`, `ProposalResolution`.
  - `InitialPlanSpec`, `IngestedProposalSpec` (`HandoffIngestedEvent.stub` is now typed as the existing `RangeStubSpec`, same shape), `ColdCacheNotice` (base of `ColdCacheAdvisory` / `ColdCacheConfirmation`).
  - `SessionDependencies<TWireRequest>`, shared by `OpenSessionOptions` and `ResumeSessionOptions` (shapes unchanged).
  - `ContextSession` parameter types: `PinParams`, `ProposePinParams`, `ProposeDistilledPinParams`, `ProposeLessonOptions`, `ApproveProposalEdits`, `UnpinOptions`, `SupersedePinReplacement`, `AddLessonOptions`, `CompactWorkingMaterialOptions` (now a real exported type, as the 0.6.0 notes already named it), `CloseTaskOptions`, `ConsolidatePinsOptions`, `IngestHandoffSessionOptions`.
  - `SessionInspection` (the `inspect()` / `inspectSession()` result). **Deprecated:** `SessionSnapshot`, now a type alias of `SessionInspection` (so it can no longer be augmented as an interface).
- **Internal moves (no export added or removed):** projection types now live in `domain/projection.ts`, advisory and telemetry types in `domain/advisories.ts`; `domain/types.ts` no longer re-exports the error classes (import them from `./core` or `domain/errors.ts`).

### Adapters

- **`@sayedhfatimi/cairn/adapters/summarizers`:** `SummarizerBudgetOptions` (the four output/input budget options shared by `LlmSummarizerOptions` and `BaseFetchSummarizerOptions`).
- **`@sayedhfatimi/cairn/adapters/memory`:** `DeterministicSummarizer.calls` entries are now a union discriminated by `op` (`input` is `CompactSpanInput`, `DistillPinInput` or `ConsolidationDraftInput` instead of `unknown`).

### Tooling

- `prepublishOnly` runs `bun run build`.
- **Verification:** golden tests pin every wire adapter's `serialize()` output, the model-visible zone, advisory, restore and summarizer text, and the JSONL / snapshot / SQLite / handoff formats written by 0.8.1 (`tests/golden/`); 187 tests, Biome + `tsc` + `tsc.core` clean.

## 0.8.1 (2026-12-21)

### Core (`@sayedhfatimi/cairn` / `@sayedhfatimi/cairn/core`)

- **Rolling-progress `[MODEL]` pin hygiene in `Zone4PressureAdvisory` (`budget.ts`, `compile.ts`):**
  - Added optional `activeModelPinIds?: readonly PinId[]` (deterministically sorted by `createdSeq`, excluding human-authored pins) to `Zone4PressureAdvisory` for host telemetry and pin-hygiene inspection.
  - Updated the deterministic `"autonomous"` advisory text to recommend updating or removing rolling status pins via `cairn_supersede_pin` / `cairn_unpin` instead of stacking duplicate status pins across long sessions.
- **Verification:** `121/121` tests (`1,326` assertions), Biome + `tsc` + `tsc.core` clean.

## 0.8.0 (2026-12-20)

### Core (`@sayedhfatimi/cairn` / `@sayedhfatimi/cairn/core`)

- **In-loop Zone 4 pressure nudge (`budget.ts`, `compile.ts`):**
  - Added optional `BudgetConfig.zone4NudgeThreshold` and `resolveZone4NudgeThreshold(config)` (defaults to `Math.round(compactionThreshold * 0.75)` = `36,000` tokens at the default `48,000` `compactionThreshold`; setting `0` disables nudges explicitly). `validateBudgetConfig()` rejects negative or non-finite values while keeping v0.5–v0.7 snapshots 100% backward-compatible.
  - Added `Zone4PressureAdvisory` to `RequestAdvisory` (`kind`, `taskId`, `workingTokens`, `nudgeThreshold`, `compactionThreshold`, `controllerMode`, `message`).
  - `compileProjection()` emits `Zone4PressureAdvisory` **only** when `activeTaskId !== null`, `controllerMode` is `"reversible"` or `"autonomous"` (never in default `"human"` mode), `nudgeThreshold > 0`, and Zone 4 working tokens reach `nudgeThreshold`. Its `message` is deterministic (referencing `nudgeThreshold` and `compactionThreshold` rather than live `workingTokens`) so host harnesses can anchor it once per task without invalidating provider KV caches.
- **Verification:** Extended `tests/core/autonomous-controller.test.ts` covering default 75% scaling, `"human"` zero-harm silence, `"reversible"` vs. `"autonomous"` advisory hints, byte-identical message stability across growing turns, `activeTaskId === null` suppression, explicit `0` opt-out, and snapshot round-trip validation (**121/121 tests, 1,323 assertions passing**).

## 0.7.0 (2026-12-20)

### Core (`@sayedhfatimi/cairn` / `@sayedhfatimi/cairn/core`)

- **3-tier opt-in `controllerMode` & provenance-tagged `EpistemicAuthority` (`types.ts`, `entities.ts`, `events.ts`, `state.ts`, `snapshot.ts`, `projection.ts`, `compile.ts`, `fingerprint.ts`, `inspect.ts`, `context-session.ts`):**
  - Added `ControllerMode = "human" | "reversible" | "autonomous"` (default `"human"`) and `EpistemicAuthority = "human" | "model_autonomous"` (default `"human"`).
  - Extended `SessionOpened` and `PolicyUpdated` canonical events, `CanonicalSessionState`, `SessionSnapshot`, `SessionStateSnapshot` (100% backward-compatible with v0.5/v0.6 snapshots), and `ContextSession` (`OpenSessionOptions.controllerMode`, `session.setControllerMode(mode)`).
  - Extended `Pin` (`PinCreated`, `PinSuperseded`, `ProjectedPin`, `ProjectedInPlacePin`) and `TaskStub` (`TaskClosed`, `ProjectedTaskStub`) with optional `authority?: EpistemicAuthority` so model-authored pins and stubs carry explicit provenance (`model_autonomous`) all the way through projections, inspection snapshots, and Zone 3 prefix fingerprints (leaving legacy/human fingerprints byte-identical).
  - **Hard `fold()` human-pin protection:** `fold()` strictly enforces `controllerMode` gates on `model_autonomous` mutations (`TaskClosed` requires `"reversible"` or `"autonomous"`; `PinCreated` / `PinUnpinned` / `PinSuperseded` require `"autonomous"`) and unconditionally rejects any `model_autonomous` attempt to unpin or supersede a human-authored Pin (whether Zone 3 consolidated or Zone 4 in-place).
- **Adapter-supplied Stage-1 `maskableTurnClassifier` (`masking.ts`, `compaction.ts`, `events.ts`, `state.ts`, `projection.ts`, `compile.ts`, `lifecycle.ts`, `context-session.ts`):**
  - Core `cairn` remains 100% harness- and tag-agnostic while allowing adapters to pass an optional `maskableTurnClassifier?: (turn: UserTurnGroup) => { readonly label: string } | null` into `planStage1MaskBatch()`, `compactWorkingMaterial()`, `OpenSessionOptions`, `ResumeSessionOptions`, and `PrepareRequestOptions` (preserved across `switchProvider()`).
  - Extended `MaskTarget` (`targetKind?: "tool_result" | "user_turn"`, backward-compatible default `"tool_result"`) and `ProjectedTurnGroup` (`maskedUserTurn?: ProjectedMaskedUserTurn`) so oversized stale host-injected synthetic `user_turn` envelopes (such as subagent return envelopes) can be deterministically masked under `Stage1CacheEconomics`, pin-safety, and recency guards while remaining 100% losslessly restorable via `cairn://<session>/<task>/<turnId>`.
- **Verification:** Added `tests/core/autonomous-controller.test.ts` covering all 3 controller tiers, hard human-pin protection, snapshot backward compatibility, conditional Zone 3 fingerprinting, and `maskableTurnClassifier` Stage-1 masking + lossless restore (**120/120 tests, 1,293 expect() calls passing**).

## 0.6.0 (2026-12-20)

### Core (`@sayedhfatimi/cairn` / `@sayedhfatimi/cairn/core`)

- **Economics-aware Stage-1 observation masking (`src/core/compiler/masking.ts`, `src/core/ports/provider-adapter.ts`, `src/core/application/context-session.ts`):**
  - Added optional `cacheWriteToReadRatio?: number` on `ProviderCapabilities` and `Stage1CacheEconomics` on `PlanStage1MaskInput` / `CompactWorkingMaterialOptions`.
  - `planStage1MaskBatch()` now computes post-mask `rewrittenSuffixTokens` (across multi-turn batches and unmasked sibling tool results in the earliest modified turn) and skips voluntary mid-task masking (`reason: "cache_write_unamortized"`) whenever `totalReclaimableTokens * expectedRemainingTurns <= rewrittenSuffixTokens * (cacheWriteToReadRatio - 1)` — eliminating net USD regressions on high cache-write-to-read models such as Anthropic Claude 5.x (25:1).
  - `prepareRequest()` automatically propagates `provider.capabilities.cacheWriteToReadRatio` into Stage-1 (`forceForOverflow: true` on hard `working_material_overflow`), avoids false escalation to Stage-2 LLM compaction when voluntary Stage-1 skips solely for `cache_write_unamortized`, and skips Stage-2 whenever forced Stage-1 resolves hard overflow.
  - Added codemode-safe restored-archive protection (`isRestoredArchiveOutput()`, broadened `isCairnRestoreToolName()`, `exemptToolNames`, `allowMaskingRestoreOutputs`) and shared counting helpers (`formatMaskPlaceholder()`, `formatEffectiveTurnForCounting()`).
- **Pure read-only, filtered archive lookup (`src/core/compiler/lifecycle.ts`, `src/core/application/context-session.ts`):**
  - Added `RestoreOptions` (`query`, `contextLines`, `includeToolOutputs`, `excludeNestedRestores`, `maxChars`), `ResolvedArchiveContent`, pure `resolveArchiveContent()`, and `session.readArchive(archiveRef, options?)` (appends zero canonical events and works with or without an active task).
  - Supports regex or `|`-delimited keyword filtering, CRLF splitting, horizontal windowing (`±500` chars) around matches inside huge single-line JSON payloads, codemode-wrapped nested-restore exclusion, and UTF-16 surrogate-pair-safe `maxChars` truncation.
- **Working-window inspection telemetry (`src/core/compiler/inspect.ts`):** Added `activeTaskEstimatedTokens` to `SessionSnapshot` (estimating uncompacted active-task turns post-Stage-1 masks, compactions, and restored spans).

### Adapters & Live Verification

- **`@sayedhfatimi/cairn/adapters/anthropic`:** Added `inferAnthropicCacheWriteToReadRatio(modelId)` (`25` for Claude 5.x / Vertex / Bedrock / haiku-5 / fable-5, `12.5` for Claude 4.x / 3.x), exposed via `AnthropicMessagesAdapter.capabilities.cacheWriteToReadRatio` with finite non-negative constructor validation.
- **Live Anthropic migration to `claude-sonnet-5-5`:** Migrated `scripts/live-verify.ts`, `examples/cli-providers.ts`, and docs off deprecated `claude-sonnet-4-6` onto `claude-sonnet-5-5` (6/6 HTTP 200, 100% prefix cache hit `8,291 / 8,291` across tool exchange, Stage-1 mask, and real LLM Stage-2 compaction; 100% Zone 1–2 preservation across `closeTask` and `consolidatePins`).
- **Verification:** Added comprehensive regression coverage across `masking.test.ts`, `lifecycle.test.ts`, `context-session.test.ts`, and `anthropic.test.ts` (114/114 tests passing).

## 0.5.0 (2026-12-20)

### Core (`@sayedhfatimi/cairn` / `@sayedhfatimi/cairn/core`)

- **Pure state snapshot serialization (`src/core/domain/snapshot.ts`):** Added `CAIRN_SNAPSHOT_VERSION`, `SessionStateSnapshot` (including `anchorEventId`), `SerializedCanonicalSessionState`, `createStateSnapshot(state, createdAt)`, `restoreStateFromSnapshot(snapshot)`, and deep structural `isValidStateSnapshot(value, expectedSessionId?)` in pure `ES2022` (with deep cloning and full entity/nullable validation).
- **Backward-compatible `SessionStore` snapshot & tail-load hooks:** Extended `SessionStore` with optional `loadEvents(sessionId, { afterSeq })`, `loadSnapshot?(sessionId)`, and `saveSnapshot?(snapshot)`. Existing custom stores without snapshot hooks continue to work unchanged.
- **Fast O(1 + delta) `ContextSession.resume()` & best-effort auto-checkpointing:** Added `session.saveSnapshot()` and validated `snapshotIntervalEvents?: number` on `OpenSessionOptions` and `ResumeSessionOptions` (preserved across `switchProvider()`; auto-checkpoint failures never disrupt committed canonical events). `ContextSession.resume()` verifies both `seq` and `anchorEventId` against the canonical event log before replaying `seq > snapshot.seq`, falling back cleanly to full canonical replay whenever a snapshot is absent, corrupt, incompatible, ahead of the log, or from a recreated session.
- **Core concurrency, lifecycle & compiler hardening:**
  - Added per-instance FIFO async serialization (`enqueue`) on `ContextSession` so overlapping async calls (`prepareRequest`, `recordTurn`, `pin`, `compactWorkingMaterial`, `saveSnapshot`, `updatePlan`) never race on `TokenCache`, `seq`, or `planMirror`.
  - Separated active-task lifecycle ownership (`createdTaskId`) from historical `provenance.sourceTaskId` on `pin()`, `supersedePin()`, and `propose*()`, enforcing in-place placement invariants in `fold()` so pins referencing restored tasks are never black-holed.
  - Hardened `fold()` (`schemaVersion`, finite `timestamp`, non-empty proposal payloads, referential/duplicate checks on `MaskBatchApplied` / `CompactionRecorded` / `ConsolidationCommitted`, and pure ES2022 defensive cloning), Stage-2 compaction chronological barriers around turn-anchored pins / restored spans / prior compactions, `compileProjection()` finite-capability guards, `canonicalStringify()` (`undefined`, `toJSON`, `BigInt`, cycles), `masking.ts` delimiter-free pair maps, and `TokenCache` bounded LRU + `${provider.id}:${provider.modelId}` namespacing.

### Adapters

- **`@sayedhfatimi/cairn/adapters/memory`:** `InMemorySessionStore` now supports `afterSeq` tail loads, `loadSnapshot`, monotonic `saveSnapshot`, and clears stored snapshots on `clear()`.
- **`@sayedhfatimi/cairn/adapters/jsonl`:** `JsonlSessionStore` now supports `afterSeq` tail filtering, atomic temp-file + `rename` sidecar checkpoints (`<sessionId>.snapshot.json`, hidden from `listSessions()`, monotonic `seq` guard, temp cleanup on write failure), atomic tail rewrite on `appendEvents()` after `recoverTruncatedTail`, 0-byte file header recovery, and configurable stale `.lock` reclamation (`lockStaleMs`).
- **`@sayedhfatimi/cairn/adapters/sqlite`:** `SqliteSessionStore` adds an additive `cairn_snapshots` table (100% backward-compatible with `v0.2.0`–`v0.4.0` databases), runs indexed `WHERE session_id = ? AND seq > ? ORDER BY seq ASC` tail queries, uses monotonic `ON CONFLICT ... WHERE excluded.seq >= cairn_snapshots.seq` upserts, and serializes concurrent writes across sessions via a DB-wide async queue + cached `ensureSchema()` promise.
- **Wire adapters (`anthropic`, `openai`, `openai-chat`, `gemini`):** Hardened all four `parseResponse` helpers for nullable `usage`/`usageMetadata`/cache fields; scoped synthetic fallback `toolCallId`s with `turnId` in Gemini and OpenAI Chat; normalized `ToolUseBlock.input` safely across Anthropic and OpenAI; added leading-`user` & parallel `thoughtSignature` guards in Gemini; added optional `coalesceSystemMessages` on `OpenAIChatCompletionsAdapter` for strict local Jinja templates.
- **`@sayedhfatimi/cairn/adapters/summarizers`:** Added `timeoutMs` / `AbortSignal` support on fetch-backed summarizers, safe non-JSON HTTP error handling (e.g. 502/503 HTML responses), embedded fenced-JSON extraction, and fixed `sanitizeConsolidationDraft` so dropped `<2`-ID groups never poison `usedPinIds`.

### Host SDK Examples, CLI & Documentation

- **Zero-dependency Host SDK integration examples (`examples/sdk/`):** Added runnable, strictly typed integration modules and a copy-pasteable guide ([`examples/sdk/README.md`](examples/sdk/README.md)) covering streaming deltas, multi-step atomic tool execution, `parseResponse()`, and usage telemetry for `@anthropic-ai/sdk`, `openai` Responses API, and Vercel AI SDK `ai` (v4 & v5 step shapes).
- **Reference CLI fixes (`examples/cli*.ts`):** Stripped top-level `model` in the Gemini CLI responder, seeded `CairnCliController` turn IDs from `session.state.lastSeq` so resumed sessions never collide on `u-1`, and handled stdin EOF cleanly.
- **Verification & packaging:** Added `tests/adapters/snapshots.test.ts`, `tests/examples/sdk-integrations.test.ts`, and `tests/verification/07-hardening-audit.test.ts` (104/104 tests, 1,145 assertions), plus `main`/`types`/`prepublishOnly` fields in `package.json`.

## 0.4.0 (2026-12-20)

### Core (`@sayedhfatimi/cairn` / `@sayedhfatimi/cairn/core`)

- **Inbound provider response parsing contract (`ProviderAdapter.parseResponse`, `ParsedProviderResponse`, `createParsedProviderResponse`):** Added optional pure inbound response parsing to `ProviderAdapter` returning visible `textBlocks`, `toolUses` (with vendor-agnostic `providerMetadata`), a ready-to-record `assistantTurn`, a validated `toToolExchange(toolResults)` builder (enforcing `validateAtomicTurnGroup`), normalized `usage` telemetry (including cache read/write tokens), and `stopReason`.

### Adapters

- **Pure `parseResponse` on all 4 wire adapters:**
  - `@sayedhfatimi/cairn/adapters/anthropic`: Added `AnthropicMessagesResponse`, `parseAnthropicResponse(...)`, and `AnthropicMessagesAdapter.parseResponse(...)`.
  - `@sayedhfatimi/cairn/adapters/openai`: Added `OpenAIResponsesResponse`, `parseOpenAIResponsesResponse(...)`, and `OpenAIResponsesAdapter.parseResponse(...)`.
  - `@sayedhfatimi/cairn/adapters/openai-chat`: Added `OpenAIChatCompletionsResponse`, `parseOpenAIChatResponse(...)`, and `OpenAIChatCompletionsAdapter.parseResponse(...)`.
  - `@sayedhfatimi/cairn/adapters/gemini`: Added `GeminiGenerateContentResponse`, `parseGeminiResponse(...)`, and `GeminiGenerateContentAdapter.parseResponse(...)` — excludes Gemini `thought: true` parts from visible text and automatically preserves Gemini 3.x `thoughtSignature` into `ToolUseBlock.providerMetadata` for lossless round-tripping.
- **New `@sayedhfatimi/cairn/adapters/summarizers` subpath (zero runtime dependencies):** Added generic `LlmSummarizer` (`compactSpan`, `distillPin`, and strict ID-sanitized JSON `draftConsolidation`) plus fetch-backed factories `createAnthropicSummarizer`, `createOpenAIResponsesSummarizer`, `createOpenAIChatSummarizer` (supporting optional API keys and custom `baseUrl` for Ollama/vLLM/LM Studio/OpenRouter/LiteLLM), and `createGeminiSummarizer`.

### Reference CLI & Live Verification

- **Multi-provider & `--base-url` reference CLI (`examples/cli.ts`, `examples/cli-providers.ts`, `examples/cli-engine.ts`):** Added `--provider=anthropic|openai|openai-chat|gemini|mock`, `--model=<id>`, and `--base-url=<url>` (including keyless local OpenAI-compatible servers), wired through `parseResponse()` and the real fetch-backed summarizers, plus `/compact` command support.
- **6-turn live verification including real LLM Stage-2 compaction & `consolidatePins` (`scripts/live-verify.ts`, `docs/verified-live.md`):** Refactored `live:verify` onto `parseResponse()` and the real fetch-backed summarizers and executed 6 turns end-to-end across all 4 providers (24/24 HTTP 200) — verifying 100% Anthropic prefix cache stability across real LLM Stage-2 compaction (`5,070 / 5,070` cache read) and Zones 1–2 cache preservation (`4,046` read) across real LLM `consolidatePins` (`pins 3→2, stubs 2→1`), with full post-consolidation recall across Anthropic, OpenAI Responses, OpenAI Chat, and Gemini.

## 0.3.2 (2026-12-20)

### Documentation

- **Added `@sayedhfatimi/pi-cairn` to Harness Integrations (`README.md`):** Listed the official Pi coding agent package alongside `@sayedhfatimi/opencode-cairn` with live 8-task real coding sprint benchmark results across Anthropic, OpenAI, and Gemini.

## 0.3.1 (2026-12-20)

### Fixed & Documentation

- **Declared `engines.node` (`>=18.0.0`) in `package.json`:** Matches the `ES2022` build target and `node:fs/promises` / `node:path` usage in `@sayedhfatimi/cairn/adapters/jsonl`.
- **Documented SQLite adapter driver & Node.js compatibility (`README.md`):** Clarified that `@sayedhfatimi/cairn/adapters/sqlite` imports no SQLite driver itself (`better-sqlite3` works on Node 18+, `bun:sqlite` on Bun, and built-in `node:sqlite` requires Node 22.5+ / unflagged on Node 22.13+ and 23.4+).

## 0.3.0 (2026-12-19)

### Core (`@sayedhfatimi/cairn` / `@sayedhfatimi/cairn/core`)

- **Vendor-agnostic tool metadata:** Added optional `providerMetadata?: Readonly<Record<string, unknown>>` on `ToolUseBlock` so provider adapters can preserve opaque provider-specific metadata without leaking vendor fields into core domain types.

### Adapters

- **Gemini 3.x `thoughtSignature` support (`@sayedhfatimi/cairn/adapters/gemini`):** `GeminiGenerateContentAdapter` now round-trips `ToolUseBlock.providerMetadata.thoughtSignature` on `functionCall` parts and defaults to Google's documented `"skip_thought_signature_validator"` fallback (configurable via `defaultThoughtSignature?: string | false`), verified live against `gemini-3.5-flash-lite`.
- **OpenAI Responses sticky prompt caching (`@sayedhfatimi/cairn/adapters/openai`):** Added optional `promptCacheKey` (`prompt_cache_key`) option on `OpenAIResponsesAdapter` to eliminate cold-shard misses across consecutive turns.

### Live Verification, Reference CLI & Public Docs

- **Live provider verification harness (`scripts/live-verify.ts`, `bun run live:verify`):** Opt-in (`CAIRN_LIVE_TEST=1`) 4-turn live verifier executed end-to-end against real endpoints for all four wire adapters (`claude-sonnet-4-6`, `gpt-4o-mini` Responses + Chat Completions, `gemini-3.5-flash-lite`) — 4/4 PASS, 16/16 HTTP 200, verified prompt-cache hits and `closeTask` pin survival.
- **Interactive reference CLI (`examples/cli.ts`, `examples/cli-engine.ts`, `bun run cli:demo`):** Runnable terminal harness supporting `--mock` and live Anthropic modes with `/plan`, `/pin`, `/unpin`, `/lesson`, `/close`, `/abandon`, `/restore`, `/consolidate`, `/inspect`, `/mode`, `/sleep`, `/ack`, `/help`, and `/quit` (covered by unit tests in `tests/examples/cli.test.ts`).
- **Public documentation:** Added [docs/benchmarks.md](docs/benchmarks.md) (10-task benchmark methodology, parameters, results, and findings) and [docs/verified-live.md](docs/verified-live.md) (measured per-adapter live telemetry and provider findings), linked directly from `README.md`.

## 0.2.1 (2026-12-19)

### Fixed

- Awaited all 12 `expect(...).rejects.toThrow(...)` assertions across the test suite (`sqlite`, `jsonl`, `context-session`, `runtime-controls`, and `04-authority-and-overflow`), fixing the Bun 1.5.0 CI race in `tests/adapters/sqlite.test.ts` where `db2.close()` ran before the rejected promise settled on `v0.2.0`.

## 0.2.0 (2026-12-19)

### Core (`@sayedhfatimi/cairn` / `@sayedhfatimi/cairn/core`)

- **Runtime budget & policy updates:** Added `BudgetUpdated` and `PolicyUpdated` canonical events with deterministic `fold()` validation, plus `session.updateBudget(...)`, `session.setApprovalMode(...)`, and `session.setColdCacheMode(...)` on `ContextSession`.
- **Read-only HUD snapshot:** Added `inspectSession(state)` and `session.inspect()` returning active task, Living Plan, separated `consolidatedPins` vs. `inPlacePins`, active lessons/stubs, pending proposals, cumulative token/cache usage, and last prefix fingerprint/timestamp/model.

### Adapters

- **New `@sayedhfatimi/cairn/adapters/openai-chat`:** Zero-dependency OpenAI Chat Completions (`/v1/chat/completions`) serializer and `tool_calls`/`tool_call_id` validator for OpenAI-compatible servers (OpenRouter, LiteLLM, Ollama, vLLM, LM Studio).
- **New `@sayedhfatimi/cairn/adapters/sqlite`:** Runtime-agnostic SQLite `SessionStore` with `createSyncSqliteExecutor` (`bun:sqlite`, `node:sqlite`, `better-sqlite3`), atomic `BEGIN IMMEDIATE` optimistic concurrency, and `listSessions()`.
- **Hardened `@sayedhfatimi/cairn/adapters/jsonl`:** Added `listSessions()`, opt-in `recoverTruncatedTail` (tolerating a single truncated final line after a crash while still rejecting mid-file corruption), and intra-process + `.lock` file write serialization.

### Docs & Benchmarks

- Added reproducible `bun run bench` script (`scripts/bench.ts`) comparing `unpruned`, `compaction-only`, and `cairn` across a 10-task engineering sprint with overnight cold-cache resumes (89.5% savings vs. unpruned, 73.8% vs. compaction-only, 97.9% smaller cold-cache resume writes).
- Upgraded `README.md` with badges, 4-zone prefix-cache diagram, copy-pasteable TypeScript quickstart, benchmark table, and complete 9-subpath export reference.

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
