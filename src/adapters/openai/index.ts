import {
  asToolCallId,
  canonicalStringify,
  type ParsedProviderResponse,
  type ParseResponseOptions,
  type ProviderAdapter,
  type ProviderCapabilities,
  type RequestProjection,
  renderZone2Text,
  type TextBlock,
  type ToolExchangeGroup,
  type ToolUseBlock,
  type UsageTelemetry,
} from "../../core/index.js";
import { AppendOnlyReplayTracker } from "../shared/replay.js";
import {
  buildUsageTelemetry,
  estimateTokensByChars,
  finalizeParsedResponse,
  formatZone1HeaderText,
  formatZone3Section,
  mapToolDefinitions,
  parseToolArgumentsJson,
  visitZone4,
} from "../shared/wire.js";

export const OPENAI_ADAPTER_ID = "openai" as const;

/** Default `capabilities.maxContextWindow` when `maxContextWindow` is not set. */
const DEFAULT_MAX_CONTEXT_WINDOW = 200_000;

/** Default `capabilities.cacheTTLMs` when `cacheTTLMs` is not set. */
const DEFAULT_CACHE_TTL_MS = 10 * 60 * 1_000;

export interface OpenAIFunctionTool {
  readonly type: "function";
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
}

export interface OpenAIDeveloperMessageItem {
  readonly type: "message";
  readonly role: "developer";
  readonly content: readonly {
    readonly type: "input_text";
    readonly text: string;
  }[];
}

export interface OpenAIUserMessageItem {
  readonly type: "message";
  readonly role: "user";
  readonly content: readonly {
    readonly type: "input_text";
    readonly text: string;
  }[];
}

export interface OpenAIAssistantMessageItem {
  readonly type: "message";
  readonly role: "assistant";
  readonly content: readonly {
    readonly type: "output_text";
    readonly text: string;
  }[];
}

export interface OpenAIFunctionCallItem {
  readonly type: "function_call";
  readonly call_id: string;
  readonly name: string;
  readonly arguments: string;
}

export interface OpenAIFunctionCallOutputItem {
  readonly type: "function_call_output";
  readonly call_id: string;
  readonly output: string;
}

/**
 * A reply's `reasoning` output item, kept verbatim (id, summary, `encrypted_content` when
 * the reply carried it) and sent back before its round's function calls (see
 * `OpenAIResponsesAdapter.serialize`).
 */
export interface OpenAIReasoningItem {
  readonly type: "reasoning";
  readonly id?: string;
  readonly summary?: readonly unknown[];
  readonly encrypted_content?: string;
  readonly [key: string]: unknown;
}

export type OpenAIInputItem =
  | OpenAIDeveloperMessageItem
  | OpenAIUserMessageItem
  | OpenAIAssistantMessageItem
  | OpenAIReasoningItem
  | OpenAIFunctionCallItem
  | OpenAIFunctionCallOutputItem;

export interface OpenAIResponsesRequest {
  readonly model: string;
  readonly instructions: string;
  readonly tools?: readonly OpenAIFunctionTool[];
  readonly input: readonly OpenAIInputItem[];
  readonly max_output_tokens?: number;
  readonly prompt_cache_key?: string;
}

export interface OpenAIResponsesResponse {
  readonly id?: string;
  readonly model?: string | null;
  readonly status?: string | null;
  readonly output_text?: string;
  readonly output?: readonly (
    | {
        readonly type: "message";
        readonly content?: readonly {
          readonly type?: string;
          readonly text?: string;
        }[];
      }
    | {
        readonly type: "function_call";
        readonly call_id?: string;
        readonly id?: string;
        readonly name?: string;
        readonly arguments?: string | Record<string, unknown>;
      }
    | { readonly type: string; readonly [key: string]: unknown }
  )[];
  readonly usage?: {
    readonly input_tokens?: number;
    readonly output_tokens?: number;
    readonly input_tokens_details?: {
      readonly cached_tokens?: number | null;
    } | null;
  } | null;
}

/**
 * `ToolUseBlock.providerMetadata` key holding a reply's reasoning layout (on its first
 * function call): the reply's kept output items in order, `reasoning` items verbatim, a
 * message that carried text as `{ type: "message" }` and a function call as its
 * `call_id`. The layout lets `serialize` put each reasoning item back exactly where the
 * reply had it, and only when the round's items are still the ones the reply held.
 */
const REASONING_METADATA_KEY = "openaiReasoning";

type ReasoningLayoutItem =
  | OpenAIReasoningItem
  | { readonly type: "message" }
  | { readonly type: "function_call"; readonly call_id: string };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isReasoningItem(value: unknown): value is OpenAIReasoningItem {
  return isPlainRecord(value) && value.type === "reasoning";
}

function isLayoutItem(value: unknown): value is ReasoningLayoutItem {
  if (!isPlainRecord(value)) return false;
  return (
    value.type === "reasoning" ||
    value.type === "message" ||
    (value.type === "function_call" && typeof value.call_id === "string")
  );
}

/**
 * A round's assistant items (its preamble message, then its function calls) with the
 * reply's reasoning items put back where the reply had them, or `undefined` when the round
 * carries none, its layout is malformed, or its items no longer match the reply's (for
 * example two messages the reply separated by reasoning, which render as one).
 */
function itemsWithReasoning(
  group: ToolExchangeGroup,
  rendered: readonly OpenAIInputItem[],
): OpenAIInputItem[] | undefined {
  const stored = group.toolUses[0]?.providerMetadata?.[REASONING_METADATA_KEY];
  if (!Array.isArray(stored) || !stored.every(isLayoutItem)) return undefined;
  const out: OpenAIInputItem[] = [];
  let next = 0;
  let reasons = false;
  let afterMessage = false;
  for (const item of stored) {
    if (item.type === "reasoning") {
      out.push(item as OpenAIReasoningItem);
      reasons = true;
      afterMessage = false;
      continue;
    }
    if (item.type === "message") {
      // Consecutive reply messages render as one assistant message.
      if (afterMessage) continue;
      const block = rendered[next];
      if (block?.type !== "message") return undefined;
      out.push(block);
      next += 1;
      afterMessage = true;
      continue;
    }
    const block = rendered[next];
    if (
      block?.type !== "function_call" ||
      block.call_id !== (item as { readonly call_id: string }).call_id
    ) {
      return undefined;
    }
    out.push(block);
    next += 1;
    afterMessage = false;
  }
  return reasons && next === rendered.length ? out : undefined;
}

/**
 * Pure inbound parser mapping an OpenAI Responses API JSON reply into cairn canonical turns
 * + telemetry. When the reply both reasons and calls functions, its `reasoning` items are
 * kept in the first function call's `providerMetadata` so the round can go back with them.
 */
export function parseOpenAIResponsesResponse(
  response: OpenAIResponsesResponse,
  options: ParseResponseOptions,
): ParsedProviderResponse {
  const textBlocks: TextBlock[] = [];
  const toolUses: ToolUseBlock[] = [];
  const layout: ReasoningLayoutItem[] = [];
  let reasons = false;

  for (const item of response.output ?? []) {
    if (isReasoningItem(item)) {
      layout.push(JSON.parse(JSON.stringify(item)) as OpenAIReasoningItem);
      reasons = true;
    } else if (item.type === "message" && Array.isArray(item.content)) {
      const before = textBlocks.length;
      for (const part of item.content) {
        if (
          (part.type === "output_text" || part.type === "text") &&
          typeof part.text === "string" &&
          part.text.length > 0
        ) {
          textBlocks.push({ kind: "text", text: part.text });
        }
      }
      if (textBlocks.length > before) layout.push({ type: "message" });
    } else if (item.type === "function_call") {
      const callId =
        typeof item.call_id === "string" && item.call_id.trim().length > 0
          ? item.call_id
          : typeof item.id === "string" && item.id.trim().length > 0
            ? item.id
            : undefined;
      if (
        callId !== undefined &&
        typeof item.name === "string" &&
        item.name.trim().length > 0
      ) {
        toolUses.push({
          kind: "tool_use",
          toolCallId: asToolCallId(callId),
          name: item.name,
          input: parseToolArgumentsJson(item.arguments),
        });
        layout.push({ type: "function_call", call_id: callId });
      }
    }
  }

  const firstUse = toolUses[0];
  if (reasons && firstUse !== undefined) {
    toolUses[0] = {
      ...firstUse,
      providerMetadata: { [REASONING_METADATA_KEY]: layout },
    };
  }

  if (
    textBlocks.length === 0 &&
    typeof response.output_text === "string" &&
    response.output_text.length > 0
  ) {
    textBlocks.push({ kind: "text", text: response.output_text });
  }

  const usage: UsageTelemetry | null =
    response.usage != null
      ? buildUsageTelemetry({
          inputTokens: response.usage.input_tokens,
          outputTokens: response.usage.output_tokens,
          cacheReadTokens: response.usage.input_tokens_details?.cached_tokens,
          modelId: response.model,
        })
      : null;

  return finalizeParsedResponse(options, {
    textBlocks,
    toolUses,
    usage,
    stopReason: response.status,
  });
}

export interface OpenAIAdapterOptions {
  readonly modelId: string;
  readonly maxOutputTokens?: number;
  readonly maxContextWindow?: number;
  readonly cacheTTLMs?: number;
  /** Optional stable session routing key for OpenAI prompt caching (`prompt_cache_key`). */
  readonly promptCacheKey?: string;
  readonly countTokens?: (text: string) => number | Promise<number>;
}

/** A developer message carrying one Zone 2 or Zone 3 text block. */
function developerMessage(text: string): OpenAIDeveloperMessageItem {
  return {
    type: "message",
    role: "developer",
    content: [{ type: "input_text", text }],
  };
}

function userMessage(content: readonly TextBlock[]): OpenAIUserMessageItem {
  return {
    type: "message",
    role: "user",
    content: content.map((b) => ({
      type: "input_text",
      text: b.text,
    })),
  };
}

function assistantMessage(
  content: readonly TextBlock[],
): OpenAIAssistantMessageItem {
  return {
    type: "message",
    role: "assistant",
    content: content.map((b) => ({
      type: "output_text",
      text: b.text,
    })),
  };
}

/** A tool exchange as its optional preamble message, the function_calls, then the outputs. */
function toolExchangeItems(group: ToolExchangeGroup): OpenAIInputItem[] {
  const items: OpenAIInputItem[] = [];
  if (
    group.assistantPreamble !== undefined &&
    group.assistantPreamble.length > 0
  ) {
    items.push(assistantMessage(group.assistantPreamble));
  }
  for (const use of group.toolUses) {
    items.push({
      type: "function_call",
      call_id: use.toolCallId,
      name: use.name,
      arguments: canonicalStringify(use.input ?? {}),
    });
  }
  for (const result of group.toolResults) {
    items.push({
      type: "function_call_output",
      call_id: result.toolCallId,
      output: result.content,
    });
  }
  return items;
}

export class OpenAIResponsesAdapter
  implements ProviderAdapter<OpenAIResponsesRequest, OpenAIResponsesResponse>
{
  readonly id = OPENAI_ADAPTER_ID;
  readonly modelId: string;
  readonly capabilities: ProviderCapabilities;
  private readonly maxOutputTokens: number | undefined;
  private readonly promptCacheKey: string | undefined;
  private readonly counter: (text: string) => number | Promise<number>;
  /** Which rounds may go back with their reasoning (see `serialize`). */
  private readonly replay = new AppendOnlyReplayTracker();

  constructor(options: OpenAIAdapterOptions) {
    this.modelId = options.modelId;
    this.maxOutputTokens = options.maxOutputTokens;
    this.promptCacheKey = options.promptCacheKey;
    this.capabilities = {
      maxContextWindow: options.maxContextWindow ?? DEFAULT_MAX_CONTEXT_WINDOW,
      cacheTTLMs: options.cacheTTLMs ?? DEFAULT_CACHE_TTL_MS,
      supportsExplicitCacheBreakpoints: false,
    };
    this.counter = options.countTokens ?? estimateTokensByChars;
  }

  countTokens(text: string): number | Promise<number> {
    return this.counter(text);
  }

  /**
   * Each tool round's `reasoning` items go back where its reply had them (before the
   * output item each preceded) for every round newer than the last prefix edit, treating history as append-only against
   * the previous request this instance serialised (review 2026-12-24 R3-04; the rule is
   * the Anthropic adapter's for thinking, `AppendOnlyReplayTracker`). Use one instance per
   * session to keep reasoning across function-call rounds. The items go back as the reply
   * held them; the adapter sends neither `store` nor `include`, so with `store: false` (or
   * zero data retention) a reply carries `encrypted_content` only when the caller's own
   * request asked for `include: ["reasoning.encrypted_content"]`.
   */
  serialize(projection: RequestProjection): OpenAIResponsesRequest {
    const input: OpenAIInputItem[] = [];
    /** Each tool round by the index of its first assistant item, with their count. */
    const rounds = new Map<
      number,
      { readonly group: ToolExchangeGroup; readonly count: number }
    >();

    // Zones 2 & 3 emit as deterministic leading developer messages to maximize OpenAI automatic prefix caching
    if (projection.zone2LivingPlan !== null) {
      input.push(developerMessage(renderZone2Text(projection.zone2LivingPlan)));
    }

    if (projection.zone3Survivors !== null) {
      input.push(
        developerMessage(formatZone3Section(projection.zone3Survivors)),
      );
    }

    // Zone 4 working material items
    visitZone4(projection.zone4WorkingMaterial, {
      userTurn: (group) => {
        input.push(userMessage(group.content));
      },
      assistantTurn: (group) => {
        input.push(assistantMessage(group.content));
      },
      toolExchange: (group) => {
        const start = input.length;
        let count = 0;
        // A loop, not a spread: an exchange can hold millions of items.
        for (const item of toolExchangeItems(group)) {
          if (item.type !== "function_call_output") count += 1;
          input.push(item);
        }
        rounds.set(start, { group, count });
      },
      pendingInput: (content) => {
        input.push(userMessage(content));
      },
      renderedEntry: (text) => {
        input.push({
          type: "message",
          role: "user",
          content: [{ type: "input_text", text }],
        });
      },
    });
    const tools: OpenAIFunctionTool[] | undefined = mapToolDefinitions(
      projection.zone1Header,
      (t) => ({
        type: "function",
        name: t.name,
        description: t.description,
        parameters: t.inputSchema,
      }),
    );

    const instructions = formatZone1HeaderText(projection.zone1Header);
    return {
      model: this.modelId,
      instructions,
      ...(tools !== undefined ? { tools } : {}),
      input: this.replayReasoning(instructions, tools, input, rounds),
      ...(this.maxOutputTokens !== undefined
        ? { max_output_tokens: this.maxOutputTokens }
        : {}),
      ...(this.promptCacheKey !== undefined
        ? { prompt_cache_key: this.promptCacheKey }
        : {}),
    };
  }

  private replayReasoning(
    instructions: string,
    tools: readonly OpenAIFunctionTool[] | undefined,
    input: readonly OpenAIInputItem[],
    rounds: ReadonlyMap<
      number,
      { readonly group: ToolExchangeGroup; readonly count: number }
    >,
  ): OpenAIInputItem[] {
    const plan = this.replay.plan(
      JSON.stringify([this.modelId, instructions, tools ?? null]),
      input.map((item) => JSON.stringify(item)),
    );
    const sent = new Set<number>();
    const out: OpenAIInputItem[] = [];
    for (let index = 0; index < input.length; ) {
      const round = rounds.get(index);
      if (round !== undefined && plan.mayReplay(index)) {
        const merged = itemsWithReasoning(
          round.group,
          input.slice(index, index + round.count),
        );
        if (merged !== undefined) {
          for (const item of merged) out.push(item);
          sent.add(index);
          index += round.count;
          continue;
        }
      }
      out.push(input[index] as OpenAIInputItem);
      index += 1;
    }
    plan.commit(sent);
    return out;
  }

  validateWireRequest(request: OpenAIResponsesRequest): readonly string[] {
    const errors: string[] = [];
    const openCalls = new Set<string>();
    const seenCalls = new Set<string>();

    for (let i = 0; i < request.input.length; i += 1) {
      const item = request.input[i];
      if (item === undefined) continue;
      if (item.type === "function_call") {
        if (seenCalls.has(item.call_id)) {
          errors.push(`Duplicate function_call call_id "${item.call_id}".`);
        }
        seenCalls.add(item.call_id);
        openCalls.add(item.call_id);
      } else if (item.type === "function_call_output") {
        if (!openCalls.has(item.call_id)) {
          errors.push(
            `Orphaned function_call_output call_id "${item.call_id}" at input index ${i}.`,
          );
        } else {
          openCalls.delete(item.call_id);
        }
      }
    }

    for (const remaining of openCalls) {
      errors.push(
        `Orphaned function_call "${remaining}" with no matching function_call_output.`,
      );
    }

    return errors;
  }

  parseResponse(
    response: OpenAIResponsesResponse,
    options: ParseResponseOptions,
  ): ParsedProviderResponse {
    return parseOpenAIResponsesResponse(response, options);
  }
}
