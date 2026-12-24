import {
  type AtomicTurnGroup,
  asToolCallId,
  type ParsedProviderResponse,
  type ParseResponseOptions,
  type ProviderAdapter,
  type ProviderCapabilities,
  type RequestProjection,
  renderZone2Text,
  sha256Hex,
  type TextBlock,
  type ToolExchangeGroup,
  type ToolUseBlock,
  type UsageTelemetry,
} from "../../core/index.js";
import {
  buildUsageTelemetry,
  coalesceByRole,
  ensureLeadingRole,
  estimateTokensByChars,
  finalizeParsedResponse,
  formatZone1HeaderText,
  formatZone3Section,
  mapToolDefinitions,
  type RoleRun,
  SESSION_RESUMED_PLACEHOLDER,
  sumTokenCounts,
  toToolInputObject,
  visitZone4,
} from "../shared/wire.js";

export const ANTHROPIC_ADAPTER_ID = "anthropic" as const;

/** Default `capabilities.maxContextWindow` when `maxContextWindow` is not set. */
const DEFAULT_MAX_CONTEXT_WINDOW = 200_000;

/** Default `capabilities.cacheTTLMs` when `cacheTTLMs` is not set. */
const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1_000;

/** Default `max_tokens` when `maxTokens` is not set. */
const DEFAULT_MAX_TOKENS = 8_192;

export interface AnthropicCacheControl {
  readonly type: "ephemeral";
}

export interface AnthropicSystemTextBlock {
  readonly type: "text";
  readonly text: string;
  readonly cache_control?: AnthropicCacheControl;
}

export interface AnthropicToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly input_schema: Record<string, unknown>;
}

/**
 * A thinking block as the reply carried it, replayed unchanged with its tool round while
 * the history before it is unchanged (see `AnthropicMessagesAdapter.serialize`).
 */
export type AnthropicThinkingBlock =
  | {
      readonly type: "thinking";
      readonly thinking: string;
      readonly signature: string;
    }
  | { readonly type: "redacted_thinking"; readonly data: string };

export type AnthropicContentBlock =
  | AnthropicThinkingBlock
  | {
      readonly type: "text";
      readonly text: string;
      readonly cache_control?: AnthropicCacheControl;
    }
  | {
      readonly type: "tool_use";
      readonly id: string;
      readonly name: string;
      readonly input: unknown;
      readonly cache_control?: AnthropicCacheControl;
    }
  | {
      readonly type: "tool_result";
      readonly tool_use_id: string;
      readonly content: string;
      readonly is_error?: boolean;
      readonly cache_control?: AnthropicCacheControl;
    };

export interface AnthropicMessage {
  readonly role: "user" | "assistant";
  readonly content: readonly AnthropicContentBlock[];
}

export interface AnthropicMessagesRequest {
  readonly model: string;
  readonly max_tokens: number;
  readonly system: readonly AnthropicSystemTextBlock[];
  readonly tools?: readonly AnthropicToolDefinition[];
  readonly messages: readonly AnthropicMessage[];
}

export interface AnthropicMessagesResponse {
  readonly id?: string;
  readonly model?: string | null;
  readonly stop_reason?: string | null;
  readonly content?: readonly (
    | { readonly type: "text"; readonly text?: string }
    | {
        readonly type: "tool_use";
        readonly id: string;
        readonly name: string;
        readonly input?: unknown;
      }
    | { readonly type: string; readonly [key: string]: unknown }
  )[];
  readonly usage?: {
    readonly input_tokens?: number;
    readonly output_tokens?: number;
    readonly cache_read_input_tokens?: number | null;
    readonly cache_creation_input_tokens?: number | null;
  } | null;
}

/**
 * `ToolUseBlock.providerMetadata` key holding a reply's thinking blocks (on its first
 * tool_use): the reply's kept blocks in order, thinking blocks verbatim, text blocks as a
 * short SHA-256 of their text and tool_use blocks as their id. The layout lets
 * `serialize` put each thinking block back exactly where the reply had it, and only when
 * the rest of the assistant message is still what the reply held.
 */
const THINKING_METADATA_KEY = "anthropicThinking";

/** Hex characters of a text block's SHA-256 kept in the thinking layout. */
const TEXT_DIGEST_CHARS = 16;

type ThinkingLayoutItem =
  | AnthropicThinkingBlock
  | { readonly type: "text"; readonly sha256: string }
  | { readonly type: "tool_use"; readonly id: string };

function textDigest(text: string): string {
  return sha256Hex(text).slice(0, TEXT_DIGEST_CHARS);
}

/** A reply block as a thinking block to replay, or `undefined` when it is not one. */
function readThinkingBlock(block: {
  readonly type: string;
  readonly [key: string]: unknown;
}): AnthropicThinkingBlock | undefined {
  if (
    block.type === "thinking" &&
    typeof block.thinking === "string" &&
    typeof block.signature === "string"
  ) {
    return {
      type: "thinking",
      thinking: block.thinking,
      signature: block.signature,
    };
  }
  if (block.type === "redacted_thinking" && typeof block.data === "string") {
    return { type: "redacted_thinking", data: block.data };
  }
  return undefined;
}

/**
 * Pure inbound parser mapping an Anthropic Messages JSON reply into cairn canonical turns +
 * telemetry. When the reply both thinks and calls tools, its thinking blocks are kept in the
 * first tool_use's `providerMetadata` so the tool round can go back with them.
 */
export function parseAnthropicResponse(
  response: AnthropicMessagesResponse,
  options: ParseResponseOptions,
): ParsedProviderResponse {
  const textBlocks: TextBlock[] = [];
  const toolUses: ToolUseBlock[] = [];
  const layout: (ThinkingLayoutItem | { readonly text: string })[] = [];
  let thinks = false;

  for (const block of response.content ?? []) {
    if (
      block.type === "text" &&
      typeof block.text === "string" &&
      block.text.length > 0
    ) {
      textBlocks.push({ kind: "text", text: block.text });
      layout.push({ text: block.text });
    } else if (
      block.type === "tool_use" &&
      typeof block.id === "string" &&
      block.id.trim().length > 0 &&
      typeof block.name === "string" &&
      block.name.trim().length > 0
    ) {
      toolUses.push({
        kind: "tool_use",
        toolCallId: asToolCallId(block.id),
        name: block.name,
        input: "input" in block ? (block.input ?? {}) : {},
      });
      layout.push({ type: "tool_use", id: block.id });
    } else {
      const thinking = readThinkingBlock(block);
      if (thinking !== undefined) {
        thinks = true;
        layout.push(thinking);
      }
    }
  }

  const firstUse = toolUses[0];
  if (thinks && firstUse !== undefined) {
    toolUses[0] = {
      ...firstUse,
      providerMetadata: {
        [THINKING_METADATA_KEY]: layout.map(
          (item): ThinkingLayoutItem =>
            "type" in item
              ? item
              : { type: "text", sha256: textDigest(item.text) },
        ),
      },
    };
  }

  const usage: UsageTelemetry | null =
    response.usage != null
      ? buildUsageTelemetry({
          // Anthropic's input_tokens is only the uncached remainder after the last
          // cache breakpoint; every prompt token is that plus cache reads and writes.
          inputTokens: sumTokenCounts(
            response.usage.input_tokens,
            response.usage.cache_read_input_tokens,
            response.usage.cache_creation_input_tokens,
          ),
          outputTokens: response.usage.output_tokens,
          cacheReadTokens: response.usage.cache_read_input_tokens,
          cacheWriteTokens: response.usage.cache_creation_input_tokens,
          modelId: response.model,
        })
      : null;

  return finalizeParsedResponse(options, {
    textBlocks,
    toolUses,
    usage,
    stopReason: response.stop_reason,
  });
}

export interface AnthropicAdapterOptions {
  readonly modelId: string;
  readonly maxTokens?: number;
  readonly maxContextWindow?: number;
  readonly cacheTTLMs?: number;
  readonly cacheWriteToReadRatio?: number;
  readonly countTokens?: (text: string) => number | Promise<number>;
}

/**
 * Infers Anthropic's cache-write to cache-read pricing ratio for a model ID:
 * Claude 5.x models (e.g. claude-sonnet-5-5) use a 25:1 ratio ($2.50/M write vs $0.10/M read);
 * Claude 4.x models use 12.5:1 (1.25x base write vs 0.10x base read).
 */
export function inferAnthropicCacheWriteToReadRatio(modelId: string): number {
  if (
    /claude-(?:(?:sonnet|opus|haiku|fable)-5|5(?:[.-]\d+)?-(?:sonnet|opus|haiku|fable))(?:[.\-:@]|$)/i.test(
      modelId,
    )
  ) {
    return 25;
  }
  return 12.5;
}

type AnthropicRole = AnthropicMessage["role"];

/** A user/assistant message under construction, before it is frozen into the request. */
type MutableAnthropicMessage = RoleRun<AnthropicRole, AnthropicContentBlock>;

/** Anthropic requires tool_result blocks to precede any trailing text blocks in a user message. */
function mergeUserBlocks(
  existing: readonly AnthropicContentBlock[],
  incoming: readonly AnthropicContentBlock[],
): AnthropicContentBlock[] {
  const existingToolResults = existing.filter((b) => b.type === "tool_result");
  const existingNonTool = existing.filter((b) => b.type !== "tool_result");
  const incomingToolResults = incoming.filter((b) => b.type === "tool_result");
  const incomingNonTool = incoming.filter((b) => b.type !== "tool_result");
  return [
    ...existingToolResults,
    ...incomingToolResults,
    ...existingNonTool,
    ...incomingNonTool,
  ];
}

function appendOrCoalesce(
  messages: MutableAnthropicMessage[],
  role: AnthropicRole,
  blocks: readonly AnthropicContentBlock[],
): void {
  coalesceByRole(
    messages,
    role,
    blocks,
    role === "user" ? mergeUserBlocks : undefined,
  );
}

/** Visible text blocks, dropping empty ones (Anthropic rejects empty text blocks). */
function nonEmptyTextBlocks(
  content: readonly TextBlock[],
): AnthropicContentBlock[] {
  return content
    .filter((b) => b.text.length > 0)
    .map((b) => ({ type: "text", text: b.text }));
}

/**
 * Zones 1–3 as system blocks. Cache breakpoints sit on Zone 1 (stable across plan
 * updates/closeTask), on Zone 2 when the primary breakpoint is at or after it, and on Zone 3.
 * The fourth (Anthropic's maximum) is the rolling Zone 4 breakpoint, `withRollingBreakpoint`.
 */
function buildSystemBlocks(
  projection: RequestProjection,
): AnthropicSystemTextBlock[] {
  const system: AnthropicSystemTextBlock[] = [];
  const breakpointZone = projection.primaryCacheBreakpoint.afterZone;
  system.push({
    type: "text",
    text: formatZone1HeaderText(projection.zone1Header),
    cache_control: { type: "ephemeral" },
  });

  if (projection.zone2LivingPlan !== null) {
    system.push({
      type: "text",
      text: renderZone2Text(projection.zone2LivingPlan),
      ...(breakpointZone >= 2
        ? { cache_control: { type: "ephemeral" as const } }
        : {}),
    });
  }

  if (projection.zone3Survivors !== null) {
    system.push({
      type: "text",
      text: formatZone3Section(projection.zone3Survivors),
      cache_control: { type: "ephemeral" },
    });
  }
  return system;
}

/**
 * Zone 4 as strictly alternating user/assistant messages, opening with a user turn, and
 * each tool round's assistant message by index, for the rounds whose assistant message
 * holds exactly that round's blocks (not coalesced with other assistant content).
 */
function buildMessages(entries: RequestProjection["zone4WorkingMaterial"]): {
  readonly messages: AnthropicMessage[];
  readonly rounds: ReadonlyMap<number, ToolExchangeGroup>;
} {
  const rawMessages: MutableAnthropicMessage[] = [];
  const roundRuns: {
    readonly group: ToolExchangeGroup;
    readonly run: MutableAnthropicMessage;
    readonly blockCount: number;
  }[] = [];

  visitZone4(entries, {
    userTurn: (group) => {
      appendOrCoalesce(rawMessages, "user", nonEmptyTextBlocks(group.content));
    },
    assistantTurn: (group) => {
      appendOrCoalesce(
        rawMessages,
        "assistant",
        nonEmptyTextBlocks(group.content),
      );
    },
    toolExchange: (group) => {
      const assistantBlocks: AnthropicContentBlock[] = [];
      if (group.assistantPreamble !== undefined) {
        for (const b of group.assistantPreamble) {
          if (b.text.length > 0) {
            assistantBlocks.push({ type: "text", text: b.text });
          }
        }
      }
      for (const use of group.toolUses) {
        assistantBlocks.push({
          type: "tool_use",
          id: use.toolCallId,
          name: use.name,
          input: toToolInputObject(use.input, { undefinedAsEmpty: true }),
        });
      }
      appendOrCoalesce(rawMessages, "assistant", assistantBlocks);
      const run = rawMessages[rawMessages.length - 1];
      if (
        run !== undefined &&
        run.role === "assistant" &&
        assistantBlocks.length > 0 &&
        run.items.length === assistantBlocks.length
      ) {
        roundRuns.push({ group, run, blockCount: assistantBlocks.length });
      }

      const resultBlocks: AnthropicContentBlock[] = group.toolResults.map(
        (r) => ({
          type: "tool_result",
          tool_use_id: r.toolCallId,
          content: r.content,
          ...(r.isError === true ? { is_error: true } : {}),
        }),
      );
      appendOrCoalesce(rawMessages, "user", resultBlocks);
    },
    pendingInput: (content) => {
      appendOrCoalesce(rawMessages, "user", nonEmptyTextBlocks(content));
    },
    renderedEntry: (text) => {
      appendOrCoalesce(rawMessages, "user", [{ type: "text", text }]);
    },
  });

  // Anthropic Messages API requires messages[0].role === "user" when messages is non-empty
  ensureLeadingRole(rawMessages, "user", {
    type: "text",
    text: SESSION_RESUMED_PLACEHOLDER,
  });

  const rounds = new Map<number, ToolExchangeGroup>();
  for (const { group, run, blockCount } of roundRuns) {
    // A later assistant entry may have coalesced into the run: then it is not the round's alone.
    const index = rawMessages.indexOf(run);
    if (index >= 0 && run.items.length === blockCount) {
      rounds.set(index, group);
    }
  }
  return {
    messages: rawMessages.map((m) => ({ role: m.role, content: m.items })),
    rounds,
  };
}

/** The previous serialised request, as `AnthropicMessagesAdapter.replayThinking` keys it. */
interface PreviousRequest {
  readonly head: string;
  readonly messageKeys: readonly string[];
  readonly withThinking: ReadonlySet<number>;
}

/** A stored thinking layout item when `value` is a well-formed one, else `undefined`. */
function readLayoutItem(value: unknown): ThinkingLayoutItem | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const item = value as {
    readonly type?: unknown;
    readonly [k: string]: unknown;
  };
  if (item.type === "text" && typeof item.sha256 === "string") {
    return { type: "text", sha256: item.sha256 };
  }
  if (item.type === "tool_use" && typeof item.id === "string") {
    return { type: "tool_use", id: item.id };
  }
  return readThinkingBlock(item as { readonly type: string });
}

/**
 * A round's assistant content with its reply's thinking blocks put back where the reply
 * had them, or `undefined` when the round carries none or its message no longer holds
 * exactly the reply's text and tool_use blocks, in order.
 */
function contentWithThinking(
  group: ToolExchangeGroup,
  rendered: readonly AnthropicContentBlock[],
): AnthropicContentBlock[] | undefined {
  const stored = group.toolUses[0]?.providerMetadata?.[THINKING_METADATA_KEY];
  if (!Array.isArray(stored)) return undefined;
  const content: AnthropicContentBlock[] = [];
  let next = 0;
  let thinks = false;
  for (const value of stored) {
    const item = readLayoutItem(value);
    if (item === undefined) return undefined;
    if (item.type === "thinking" || item.type === "redacted_thinking") {
      content.push(item);
      thinks = true;
      continue;
    }
    const block = rendered[next];
    next += 1;
    if (
      block === undefined ||
      (item.type === "text" &&
        (block.type !== "text" || textDigest(block.text) !== item.sha256)) ||
      (item.type === "tool_use" &&
        (block.type !== "tool_use" || block.id !== item.id))
    ) {
      return undefined;
    }
    content.push(block);
  }
  return thinks && next === rendered.length ? content : undefined;
}

/** Drops every `cache_control` marker: moving markers is not a prefix edit. */
function withoutMarkers<T extends { readonly cache_control?: unknown }>(
  blocks: readonly T[],
): Omit<T, "cache_control">[] {
  return blocks.map(({ cache_control: _marker, ...rest }) => rest);
}

/**
 * Marks the last block of the last message with `cache_control`, so each request writes
 * Zone 4 to the cache and the next one, which only appends, reads it back. The marker
 * moves every request; earlier marked positions stay valid cache read points.
 */
function withRollingBreakpoint(
  messages: readonly AnthropicMessage[],
): AnthropicMessage[] {
  const out = [...messages];
  const lastIndex = out.length - 1;
  const last = out[lastIndex];
  const lastBlock = last?.content[last.content.length - 1];
  if (
    last === undefined ||
    lastBlock === undefined ||
    // Thinking blocks cannot carry cache_control (cairn never ends a message with one).
    lastBlock.type === "thinking" ||
    lastBlock.type === "redacted_thinking"
  ) {
    return out;
  }
  out[lastIndex] = {
    role: last.role,
    content: [
      ...last.content.slice(0, -1),
      { ...lastBlock, cache_control: { type: "ephemeral" } },
    ],
  };
  return out;
}

/** tool_result ordering/duplicates in a user message, and orphans with no preceding tool_use. */
function validateUserMessage(
  i: number,
  msg: AnthropicMessage,
  prev: AnthropicMessage | undefined,
  errors: string[],
): void {
  let seenNonToolResult = false;
  const userResultIds = new Set<string>();
  for (const block of msg.content) {
    if (block.type === "tool_result") {
      if (seenNonToolResult) {
        errors.push(
          `Message ${i}: tool_result "${block.tool_use_id}" appears after non-tool_result content.`,
        );
      }
      if (userResultIds.has(block.tool_use_id)) {
        errors.push(
          `Message ${i}: duplicate tool_result "${block.tool_use_id}".`,
        );
      }
      userResultIds.add(block.tool_use_id);
    } else {
      seenNonToolResult = true;
    }
  }
  if (userResultIds.size > 0) {
    const prevToolUseIds = new Set<string>();
    if (prev !== undefined && prev.role === "assistant") {
      for (const b of prev.content) {
        if (b.type === "tool_use") {
          prevToolUseIds.add(b.id);
        }
      }
    }
    if (prevToolUseIds.size === 0) {
      for (const id of userResultIds) {
        errors.push(
          `Message ${i}: orphaned tool_result "${id}" has no preceding assistant tool_use.`,
        );
      }
    }
  }
}

/** tool_use duplicates in an assistant message, and pairing with the next user message's results. */
function validateAssistantMessage(
  i: number,
  msg: AnthropicMessage,
  next: AnthropicMessage | undefined,
  errors: string[],
): void {
  const toolUseIds = new Set<string>();
  for (const block of msg.content) {
    if (block.type === "tool_use") {
      if (toolUseIds.has(block.id)) {
        errors.push(`Message ${i}: duplicate tool_use "${block.id}".`);
      }
      toolUseIds.add(block.id);
    }
  }
  if (toolUseIds.size === 0) return;
  if (next === undefined || next.role !== "user") {
    errors.push(
      `Message ${i}: assistant tool_use has no immediately following user message.`,
    );
    return;
  }
  const resultIds = new Set<string>();
  for (const b of next.content) {
    if (b.type === "tool_result") {
      resultIds.add(b.tool_use_id);
    }
  }
  for (const id of toolUseIds) {
    if (!resultIds.has(id)) {
      errors.push(
        `Message ${i}: orphaned tool_use "${id}" missing from message ${i + 1}.`,
      );
    }
  }
  for (const id of resultIds) {
    if (!toolUseIds.has(id)) {
      errors.push(
        `Message ${i + 1}: orphaned tool_result "${id}" missing from message ${i}.`,
      );
    }
  }
}

/**
 * Anthropic Messages wire adapter. A tool round's thinking blocks go back with it for as
 * long as the history before it is unchanged since this instance last serialised it, so
 * use one instance per session to keep that reasoning across tool rounds.
 */
export class AnthropicMessagesAdapter
  implements
    ProviderAdapter<AnthropicMessagesRequest, AnthropicMessagesResponse>
{
  readonly id = ANTHROPIC_ADAPTER_ID;
  readonly modelId: string;
  readonly capabilities: ProviderCapabilities;
  private readonly maxTokens: number;
  private readonly counter: (text: string) => number | Promise<number>;
  /**
   * The previous request this instance serialised, as keys without thinking blocks or
   * cache markers (model, system and tools; then each message), and the indices of the
   * assistant messages it sent with thinking. Only the previous request is kept, so
   * memory stays about one request's size.
   */
  private previousRequest: PreviousRequest | undefined;

  constructor(options: AnthropicAdapterOptions) {
    if (
      options.cacheWriteToReadRatio !== undefined &&
      (Number.isNaN(options.cacheWriteToReadRatio) ||
        options.cacheWriteToReadRatio < 0)
    ) {
      throw new Error(
        `AnthropicMessagesAdapter: cacheWriteToReadRatio must be a non-negative number (received ${String(options.cacheWriteToReadRatio)}).`,
      );
    }
    this.modelId = options.modelId;
    this.maxTokens = options.maxTokens ?? DEFAULT_MAX_TOKENS;
    this.capabilities = {
      maxContextWindow: options.maxContextWindow ?? DEFAULT_MAX_CONTEXT_WINDOW,
      cacheTTLMs: options.cacheTTLMs ?? DEFAULT_CACHE_TTL_MS,
      supportsExplicitCacheBreakpoints: true,
      cacheWriteToReadRatio:
        options.cacheWriteToReadRatio ??
        inferAnthropicCacheWriteToReadRatio(options.modelId),
    };
    this.counter = options.countTokens ?? estimateTokensByChars;
  }

  countTokens(text: string): number | Promise<number> {
    return this.counter(text);
  }

  /**
   * The thinking `serialize` may replay with a tool round (review 2026-12-24 R3-03): each
   * thinking block's text and signature and each redacted block's data, from the round's
   * stored layout. Empty when the turn carries none, or a layout `serialize` would not
   * replay (a malformed item). Counted even when a later prefix edit drops them.
   */
  replayTexts(turn: AtomicTurnGroup): readonly string[] {
    if (turn.kind !== "tool_exchange") return [];
    const stored = turn.toolUses[0]?.providerMetadata?.[THINKING_METADATA_KEY];
    if (!Array.isArray(stored)) return [];
    const texts: string[] = [];
    for (const value of stored) {
      const item = readLayoutItem(value);
      if (item === undefined) return [];
      if (item.type === "thinking") {
        texts.push(item.thinking, item.signature);
      } else if (item.type === "redacted_thinking") {
        texts.push(item.data);
      }
    }
    return texts.filter((text) => text.length > 0);
  }

  serialize(projection: RequestProjection): AnthropicMessagesRequest {
    const tools: AnthropicToolDefinition[] | undefined = mapToolDefinitions(
      projection.zone1Header,
      (t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.inputSchema,
      }),
    );

    const system = buildSystemBlocks(projection);
    const { messages, rounds } = buildMessages(projection.zone4WorkingMaterial);
    const withThinking = this.replayThinking(system, tools, messages, rounds);

    return {
      model: this.modelId,
      max_tokens: this.maxTokens,
      system,
      ...(tools !== undefined ? { tools } : {}),
      messages: withRollingBreakpoint(withThinking),
    };
  }

  /**
   * Puts each tool round's thinking back (R3-01) for every round newer than the last
   * prefix edit, treating history as append-only against the previous request this
   * instance serialised (cache markers and thinking aside):
   * - an assistant message before the first difference keeps exactly the thinking it was
   *   sent with last time, so the previous request stays a byte prefix of this one and
   *   Zone 4 reads back from the cache (R3-02);
   * - when nothing before the end of the previous request changed, the rounds after it
   *   (new since then) keep theirs;
   * - a round at or after the first difference goes without (a trailing run of thinking
   *   blocks, which may be removed whole). A change to model, system or tools, or no
   *   previous request (a fresh instance), is a difference before every message.
   * Never blanket replay: cairn edits history (masking, compaction, Zones 2–3), and
   * thinking replayed after an edit is rejected ("Invalid signature in thinking block").
   */
  private replayThinking(
    system: readonly AnthropicSystemTextBlock[],
    tools: readonly AnthropicToolDefinition[] | undefined,
    messages: AnthropicMessage[],
    rounds: ReadonlyMap<number, ToolExchangeGroup>,
  ): AnthropicMessage[] {
    const head = JSON.stringify([
      this.modelId,
      withoutMarkers(system),
      tools ?? null,
    ]);
    const messageKeys = messages.map((m) => JSON.stringify(m));
    const previous = this.previousRequest;

    let firstDifference = 0;
    let appendOnly = false;
    if (previous !== undefined && previous.head === head) {
      const common = Math.min(previous.messageKeys.length, messageKeys.length);
      while (
        firstDifference < common &&
        previous.messageKeys[firstDifference] === messageKeys[firstDifference]
      ) {
        firstDifference += 1;
      }
      appendOnly = firstDifference === previous.messageKeys.length;
    }

    const out = [...messages];
    const sentWithThinking = new Set<number>();
    for (const [index, group] of rounds) {
      const keep =
        index < firstDifference
          ? previous?.withThinking.has(index) === true
          : appendOnly;
      const message = out[index];
      if (!keep || message === undefined) continue;
      const content = contentWithThinking(group, message.content);
      if (content === undefined) continue;
      out[index] = { role: message.role, content };
      sentWithThinking.add(index);
    }

    // A strict prefix of the previous request (a rollback, or another session's shorter
    // history on a shared adapter) does not replace it: the longer request stays the
    // reference, so a round it sent without thinking never counts as new afterwards.
    const strictPrefix =
      previous !== undefined &&
      previous.head === head &&
      firstDifference === messageKeys.length &&
      messageKeys.length < previous.messageKeys.length;
    if (!strictPrefix) {
      this.previousRequest = {
        head,
        messageKeys,
        withThinking: sentWithThinking,
      };
    }
    return out;
  }

  validateWireRequest(request: AnthropicMessagesRequest): readonly string[] {
    const errors: string[] = [];
    const msgs = request.messages;
    if (msgs.length > 0 && msgs[0]?.role !== "user") {
      errors.push('First message must have role "user".');
    }

    for (let i = 0; i < msgs.length; i += 1) {
      const msg = msgs[i];
      if (msg === undefined) continue;
      const prev = i > 0 ? msgs[i - 1] : undefined;
      if (prev !== undefined && prev.role === msg.role) {
        errors.push(
          `Strict alternation violated at message index ${i}: consecutive "${msg.role}" messages.`,
        );
      }

      if (msg.role === "user") {
        validateUserMessage(i, msg, prev, errors);
      }

      if (msg.role === "assistant") {
        validateAssistantMessage(i, msg, msgs[i + 1], errors);
      }
    }

    return errors;
  }

  parseResponse(
    response: AnthropicMessagesResponse,
    options: ParseResponseOptions,
  ): ParsedProviderResponse {
    return parseAnthropicResponse(response, options);
  }
}
