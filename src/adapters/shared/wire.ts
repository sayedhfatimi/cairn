/**
 * Internal helpers shared by the four wire adapters (Anthropic, OpenAI Responses,
 * OpenAI Chat, Gemini). Not part of the package's public `exports`: nothing here is
 * re-exported from an adapter entry point.
 *
 * Every text helper produces exactly the bytes the adapters emitted before it existed:
 * Zones 1–3 are the KV-cache prefix, so any change here is a cache bust.
 */
import {
  type AssistantTurnGroup,
  createParsedProviderResponse,
  type HarnessHeader,
  type HarnessToolDefinition,
  type ParsedProviderResponse,
  type ParseResponseOptions,
  renderLessonLine,
  renderPinLine,
  renderStubLine,
  renderWorkingEntryText,
  type TextBlock,
  type ToolExchangeGroup,
  type ToolUseBlock,
  type UsageTelemetry,
  type UserTurnGroup,
  type WorkingMaterialEntry,
  type Zone3Survivors,
} from "../../core/index.js";
import { isJsonObject } from "./store.js";

/** Zone 1 text: the system prompt, then the standing rules (one per line) when present. */
export function formatZone1HeaderText(header: HarnessHeader): string {
  const headerParts: string[] = [header.systemPrompt];
  if (header.standingRules !== undefined && header.standingRules.length > 0) {
    headerParts.push(header.standingRules.join("\n"));
  }
  return headerParts.join("\n\n");
}

/**
 * Maps the Zone 1 tool definitions to the vendor's tool shape, or `undefined` when there
 * are none (the request then omits its `tools` key).
 */
export function mapToolDefinitions<TTool>(
  header: HarnessHeader,
  map: (tool: HarnessToolDefinition) => TTool,
): TTool[] | undefined {
  return header.toolDefinitions !== undefined &&
    header.toolDefinitions.length > 0
    ? header.toolDefinitions.map((t) => map(t))
    : undefined;
}

/** Zone 3 text: the non-empty Active Pins / Lessons / Completed & Archived Tasks sections. */
export function formatZone3Section(survivors: Zone3Survivors): string {
  const sections: string[] = [];
  if (survivors.activePins.length > 0) {
    sections.push(
      `## Active Pins\n${survivors.activePins.map(renderPinLine).join("\n")}`,
    );
  }
  if (survivors.activeLessons.length > 0) {
    sections.push(
      `## Lessons\n${survivors.activeLessons.map(renderLessonLine).join("\n")}`,
    );
  }
  if (survivors.taskStubs.length > 0) {
    sections.push(
      `## Completed & Archived Tasks\n${survivors.taskStubs.map(renderStubLine).join("\n")}`,
    );
  }
  return sections.join("\n\n");
}

/**
 * Default token estimate when no tokenizer is supplied: one token per four characters,
 * rounded up (0 for the empty string).
 */
export function estimateTokensByChars(text: string): number {
  return Math.ceil(text.length / 4);
}

/**
 * Vendor usage counters, read off the reply (any may be missing or junk) and already
 * normalised to `UsageTelemetry`'s meaning: `inputTokens` is every prompt token, cache
 * reads and writes included; `outputTokens` includes thinking/reasoning tokens. Vendors
 * that report those parts separately are summed with `sumTokenCounts` first.
 */
export interface RawUsageCounters {
  readonly inputTokens: number | undefined;
  readonly outputTokens: number | undefined;
  readonly cacheReadTokens?: number | null | undefined;
  readonly cacheWriteTokens?: number | null | undefined;
  readonly modelId?: string | null | undefined;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * The sum of the finite counts, or `undefined` when none is finite (missing or junk
 * parts are skipped), for vendors that split one `UsageTelemetry` count into parts.
 */
export function sumTokenCounts(
  ...counts: readonly (number | null | undefined)[]
): number | undefined {
  let total: number | undefined;
  for (const count of counts) {
    if (isFiniteNumber(count)) {
      total = (total ?? 0) + count;
    }
  }
  return total;
}

/**
 * Canonical usage telemetry from a vendor reply's counters: missing input/output counts
 * become 0; cache counts are kept only when finite; the model id only when non-empty.
 * Key order: inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, modelId.
 */
export function buildUsageTelemetry(raw: RawUsageCounters): UsageTelemetry {
  return {
    inputTokens: raw.inputTokens ?? 0,
    outputTokens: raw.outputTokens ?? 0,
    ...(isFiniteNumber(raw.cacheReadTokens)
      ? { cacheReadTokens: raw.cacheReadTokens }
      : {}),
    ...(isFiniteNumber(raw.cacheWriteTokens)
      ? { cacheWriteTokens: raw.cacheWriteTokens }
      : {}),
    ...(typeof raw.modelId === "string" && raw.modelId.length > 0
      ? { modelId: raw.modelId }
      : {}),
  };
}

/**
 * Builds the canonical parsed response shared by every inbound parser: the turn id and
 * timestamp (`Date.now()` when not supplied) from `options`, and `stopReason` only when the
 * vendor reported a string.
 */
export function finalizeParsedResponse(
  options: ParseResponseOptions,
  parts: {
    readonly textBlocks: readonly TextBlock[];
    readonly toolUses: readonly ToolUseBlock[];
    readonly usage: UsageTelemetry | null;
    readonly stopReason: unknown;
  },
): ParsedProviderResponse {
  return createParsedProviderResponse({
    turnId: options.turnId,
    timestamp: options.timestamp ?? Date.now(),
    textBlocks: parts.textBlocks,
    toolUses: parts.toolUses,
    usage: parts.usage,
    ...(typeof parts.stopReason === "string"
      ? { stopReason: parts.stopReason }
      : {}),
  });
}

/**
 * Decodes vendor tool-call arguments: non-strings pass through (`null`/`undefined` → `{}`),
 * blank strings → `{}`, valid JSON → its value, anything else → `{ raw }` with the
 * untrimmed original.
 */
export function parseToolArgumentsJson(raw: unknown): unknown {
  if (typeof raw !== "string") {
    return raw ?? {};
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) return {};
  try {
    return JSON.parse(trimmed);
  } catch {
    return { raw };
  }
}

/**
 * Wraps a canonical tool input as the JSON object the wire requires: objects pass through,
 * anything else becomes `{ value: input }`. With `undefinedAsEmpty`, `undefined` becomes
 * `{}` (Anthropic) instead of `{ value: undefined }` (Gemini); both encode as `{}`.
 */
export function toToolInputObject(
  input: unknown,
  options: { readonly undefinedAsEmpty: boolean },
): Record<string, unknown> {
  if (isJsonObject(input)) {
    return input;
  }
  if (options.undefinedAsEmpty && input === undefined) {
    return {};
  }
  return { value: input };
}

/**
 * Placeholder user turn prepended when the working material would otherwise open with an
 * assistant/model turn (Anthropic and Gemini require the first turn to be the user's).
 */
export const SESSION_RESUMED_PLACEHOLDER = "[Session context resumed]";

/** A mutable run of same-role wire items, coalesced while a request is being built. */
export interface RoleRun<TRole extends string, TItem> {
  readonly role: TRole;
  items: TItem[];
}

/**
 * Appends `items` under `role`, merging into the last run when it has the same role.
 * Empty `items` are a no-op. `merge` decides the merged order (default: append).
 */
export function coalesceByRole<TRole extends string, TItem>(
  runs: RoleRun<TRole, TItem>[],
  role: TRole,
  items: readonly TItem[],
  merge?: (existing: readonly TItem[], incoming: readonly TItem[]) => TItem[],
): void {
  if (items.length === 0) return;
  const last = runs[runs.length - 1];
  if (last !== undefined && last.role === role) {
    if (merge !== undefined) {
      last.items = merge(last.items, items);
    } else {
      last.items.push(...items);
    }
    return;
  }
  runs.push({ role, items: [...items] });
}

/** Prepends a `userRole` run holding `placeholder` when the first run has another role. */
export function ensureLeadingRole<TRole extends string, TItem>(
  runs: RoleRun<TRole, TItem>[],
  userRole: TRole,
  placeholder: TItem,
): void {
  if (runs.length > 0 && runs[0]?.role !== userRole) {
    runs.unshift({ role: userRole, items: [placeholder] });
  }
}

/**
 * One callback per Zone 4 working-material shape a wire adapter must emit. The four
 * text-rendered kinds (compaction summary, restored span, in-place pin, provisional
 * proposal) arrive pre-rendered through `renderWorkingEntryText`.
 */
export interface Zone4Visitor {
  userTurn(group: UserTurnGroup): void;
  assistantTurn(group: AssistantTurnGroup): void;
  toolExchange(group: ToolExchangeGroup): void;
  pendingInput(content: readonly TextBlock[]): void;
  renderedEntry(text: string): void;
}

/**
 * Walks Zone 4 in order and dispatches each entry to `visitor`. Exhaustive at compile
 * time: a new `WorkingMaterialEntry` kind fails the `never` check below until handled.
 * At runtime an unknown kind is skipped, as the per-adapter switches did.
 */
export function visitZone4(
  entries: readonly WorkingMaterialEntry[],
  visitor: Zone4Visitor,
): void {
  for (const entry of entries) {
    switch (entry.kind) {
      case "turn_group": {
        const group = entry.turnGroup;
        if (group.kind === "user_turn") {
          visitor.userTurn(group);
        } else if (group.kind === "assistant_turn") {
          visitor.assistantTurn(group);
        } else {
          visitor.toolExchange(group);
        }
        break;
      }
      case "pending_input":
        visitor.pendingInput(entry.content);
        break;
      case "compaction_summary":
      case "restored_span":
      case "in_place_pin":
      case "provisional_proposal":
        visitor.renderedEntry(renderWorkingEntryText(entry));
        break;
      default: {
        const unhandled: never = entry;
        void unhandled;
      }
    }
  }
}
