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

export const OPENAI_CHAT_ADAPTER_ID = "openai-chat" as const;

/** Default `capabilities.maxContextWindow` when `maxContextWindow` is not set. */
const DEFAULT_MAX_CONTEXT_WINDOW = 128_000;

/** Default `capabilities.cacheTTLMs` when `cacheTTLMs` is not set. */
const DEFAULT_CACHE_TTL_MS = 10 * 60 * 1_000;

export interface OpenAIChatTool {
  readonly type: "function";
  readonly function: {
    readonly name: string;
    readonly description: string;
    readonly parameters: Record<string, unknown>;
  };
}

export interface OpenAIChatToolCall {
  readonly id: string;
  readonly type: "function";
  readonly function: {
    readonly name: string;
    readonly arguments: string;
  };
}

export type OpenAIChatMessage =
  | { readonly role: "system"; readonly content: string }
  | { readonly role: "user"; readonly content: string }
  | {
      readonly role: "assistant";
      readonly content: string | null;
      readonly tool_calls?: readonly OpenAIChatToolCall[];
    }
  | {
      readonly role: "tool";
      readonly tool_call_id: string;
      readonly content: string;
    };

export interface OpenAIChatCompletionsRequest {
  readonly model: string;
  readonly messages: readonly OpenAIChatMessage[];
  readonly tools?: readonly OpenAIChatTool[];
  /** Output budget (OpenAI's current field, required by its reasoning models). */
  readonly max_completion_tokens?: number;
  /** Output budget for servers that only know the older field (`maxTokensParameter`). */
  readonly max_tokens?: number;
}

export interface OpenAIChatCompletionsResponse {
  readonly id?: string;
  readonly model?: string | null;
  readonly choices?: readonly {
    readonly finish_reason?: string | null;
    readonly message?: {
      readonly role?: string;
      readonly content?:
        | string
        | readonly { readonly type?: string; readonly text?: string }[]
        | null;
      readonly tool_calls?: readonly {
        readonly id?: string;
        readonly type?: string;
        readonly function?: {
          readonly name?: string;
          readonly arguments?: string;
        };
      }[];
    };
  }[];
  readonly usage?: {
    readonly prompt_tokens?: number;
    readonly completion_tokens?: number;
    readonly prompt_tokens_details?: {
      readonly cached_tokens?: number | null;
    } | null;
  } | null;
}

/** Pure inbound parser mapping an OpenAI Chat Completions JSON reply into cairn canonical turns + telemetry. */
export function parseOpenAIChatResponse(
  response: OpenAIChatCompletionsResponse,
  options: ParseResponseOptions,
): ParsedProviderResponse {
  const textBlocks: TextBlock[] = [];
  const toolUses: ToolUseBlock[] = [];
  const choice = response.choices?.[0];
  const msg = choice?.message;

  if (typeof msg?.content === "string" && msg.content.length > 0) {
    textBlocks.push({ kind: "text", text: msg.content });
  } else if (Array.isArray(msg?.content)) {
    for (const part of msg.content) {
      if (
        part.type === "text" &&
        typeof part.text === "string" &&
        part.text.length > 0
      ) {
        textBlocks.push({ kind: "text", text: part.text });
      }
    }
  }

  for (let i = 0; i < (msg?.tool_calls?.length ?? 0); i += 1) {
    const call = msg?.tool_calls?.[i];
    const name = call?.function?.name;
    if (typeof name !== "string" || name.trim().length === 0) continue;
    const callId =
      typeof call?.id === "string" && call.id.trim().length > 0
        ? call.id
        : `${options.turnId}-call-${i + 1}`;
    toolUses.push({
      kind: "tool_use",
      toolCallId: asToolCallId(callId),
      name,
      input: parseToolArgumentsJson(call?.function?.arguments),
    });
  }

  const usage: UsageTelemetry | null =
    response.usage != null
      ? buildUsageTelemetry({
          inputTokens: response.usage.prompt_tokens,
          outputTokens: response.usage.completion_tokens,
          cacheReadTokens: response.usage.prompt_tokens_details?.cached_tokens,
          modelId: response.model,
        })
      : null;

  return finalizeParsedResponse(options, {
    textBlocks,
    toolUses,
    usage,
    stopReason: choice?.finish_reason,
  });
}

export interface OpenAIChatAdapterOptions {
  readonly modelId: string;
  readonly maxTokens?: number;
  readonly maxContextWindow?: number;
  readonly cacheTTLMs?: number;
  /**
   * When true, merges Zones 1–3 into a single leading `system` message for local
   * OpenAI-compatible Jinja templates (Ollama/vLLM/LM Studio) that reject multiple system messages.
   */
  readonly coalesceSystemMessages?: boolean;
  /**
   * Request field carrying `maxTokens`. Defaults to `"max_completion_tokens"`, which OpenAI
   * requires for reasoning models (o-series, gpt-5 family) and accepts for every other
   * model; set `"max_tokens"` for an OpenAI-compatible server that only knows that.
   */
  readonly maxTokensParameter?: "max_completion_tokens" | "max_tokens";
  readonly countTokens?: (text: string) => number | Promise<number>;
}

/** Text blocks as one string content, joined by newlines. */
function joinTextBlocks(content: readonly TextBlock[]): string {
  return content.map((b) => b.text).join("\n");
}

/** Zone 1 header, then Zone 2 and Zone 3 when present, as system-message texts. */
function systemSectionTexts(projection: RequestProjection): string[] {
  const systemSections: string[] = [];
  systemSections.push(formatZone1HeaderText(projection.zone1Header));

  if (projection.zone2LivingPlan !== null) {
    systemSections.push(renderZone2Text(projection.zone2LivingPlan));
  }

  if (projection.zone3Survivors !== null) {
    systemSections.push(formatZone3Section(projection.zone3Survivors));
  }
  return systemSections;
}

/** A tool exchange as one assistant message with tool_calls, then one tool message per result. */
function toolExchangeMessages(group: ToolExchangeGroup): OpenAIChatMessage[] {
  const preamble =
    group.assistantPreamble !== undefined && group.assistantPreamble.length > 0
      ? joinTextBlocks(group.assistantPreamble)
      : null;
  const messages: OpenAIChatMessage[] = [
    {
      role: "assistant",
      content: preamble,
      tool_calls: group.toolUses.map((u) => ({
        id: u.toolCallId,
        type: "function",
        function: {
          name: u.name,
          arguments: canonicalStringify(u.input ?? {}),
        },
      })),
    },
  ];
  for (const result of group.toolResults) {
    messages.push({
      role: "tool",
      tool_call_id: result.toolCallId,
      content: result.content,
    });
  }
  return messages;
}

export class OpenAIChatCompletionsAdapter
  implements
    ProviderAdapter<OpenAIChatCompletionsRequest, OpenAIChatCompletionsResponse>
{
  readonly id = OPENAI_CHAT_ADAPTER_ID;
  readonly modelId: string;
  readonly capabilities: ProviderCapabilities;
  private readonly maxTokens: number | undefined;
  private readonly maxTokensParameter: "max_completion_tokens" | "max_tokens";
  private readonly coalesceSystemMessages: boolean;
  private readonly counter: (text: string) => number | Promise<number>;

  constructor(options: OpenAIChatAdapterOptions) {
    this.modelId = options.modelId;
    this.maxTokens = options.maxTokens;
    this.maxTokensParameter =
      options.maxTokensParameter ?? "max_completion_tokens";
    this.coalesceSystemMessages = options.coalesceSystemMessages ?? false;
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

  serialize(projection: RequestProjection): OpenAIChatCompletionsRequest {
    const messages: OpenAIChatMessage[] = [];

    // Zones 1–3 serialize as stable leading system messages for prefix-cache compatibility across OpenAI-compatible providers
    const systemSections = systemSectionTexts(projection);

    if (this.coalesceSystemMessages) {
      messages.push({
        role: "system",
        content: systemSections.join("\n\n"),
      });
    } else {
      for (const section of systemSections) {
        messages.push({ role: "system", content: section });
      }
    }

    visitZone4(projection.zone4WorkingMaterial, {
      userTurn: (group) => {
        messages.push({ role: "user", content: joinTextBlocks(group.content) });
      },
      assistantTurn: (group) => {
        messages.push({
          role: "assistant",
          content: joinTextBlocks(group.content),
        });
      },
      toolExchange: (group) => {
        for (const message of toolExchangeMessages(group)) {
          messages.push(message);
        }
      },
      pendingInput: (content) => {
        messages.push({ role: "user", content: joinTextBlocks(content) });
      },
      renderedEntry: (text) => {
        messages.push({ role: "user", content: text });
      },
    });
    const tools: OpenAIChatTool[] | undefined = mapToolDefinitions(
      projection.zone1Header,
      (t) => ({
        type: "function",
        function: {
          name: t.name,
          description: t.description,
          parameters: t.inputSchema,
        },
      }),
    );

    return {
      model: this.modelId,
      messages,
      ...(tools !== undefined ? { tools } : {}),
      ...(this.maxTokens !== undefined
        ? { [this.maxTokensParameter]: this.maxTokens }
        : {}),
    };
  }

  validateWireRequest(
    request: OpenAIChatCompletionsRequest,
  ): readonly string[] {
    const errors: string[] = [];
    let pendingCallIds = new Set<string>();

    for (let i = 0; i < request.messages.length; i += 1) {
      const msg = request.messages[i];
      if (msg === undefined) continue;

      if (msg.role === "tool") {
        if (!pendingCallIds.has(msg.tool_call_id)) {
          errors.push(
            `Message ${i}: orphaned tool message for tool_call_id "${msg.tool_call_id}".`,
          );
        } else {
          pendingCallIds.delete(msg.tool_call_id);
        }
        continue;
      }

      if (pendingCallIds.size > 0) {
        errors.push(
          `Message ${i}: assistant tool_calls [${[...pendingCallIds].join(", ")}] were not followed immediately by matching tool messages.`,
        );
        pendingCallIds = new Set();
      }

      if (msg.role === "assistant" && msg.tool_calls !== undefined) {
        for (const call of msg.tool_calls) {
          if (pendingCallIds.has(call.id)) {
            errors.push(`Message ${i}: duplicate tool_call id "${call.id}".`);
          }
          pendingCallIds.add(call.id);
        }
      }
    }

    if (pendingCallIds.size > 0) {
      errors.push(
        `Orphaned tool_calls at end of messages: [${[...pendingCallIds].join(", ")}].`,
      );
    }

    return errors;
  }

  parseResponse(
    response: OpenAIChatCompletionsResponse,
    options: ParseResponseOptions,
  ): ParsedProviderResponse {
    return parseOpenAIChatResponse(response, options);
  }
}
