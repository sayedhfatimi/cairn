import {
  asToolCallId,
  canonicalStringify,
  createParsedProviderResponse,
  formatLessonForCounting,
  formatPinForCounting,
  formatStubForCounting,
  formatWorkingEntryForCounting,
  formatZone2ForCounting,
  type ParsedProviderResponse,
  type ParseResponseOptions,
  type ProviderAdapter,
  type ProviderCapabilities,
  type RequestProjection,
  type TextBlock,
  type ToolUseBlock,
  type UsageTelemetry,
  type Zone3Survivors,
} from "../../core/index.js";

export const OPENAI_ADAPTER_ID = "openai" as const;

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

export type OpenAIInputItem =
  | OpenAIDeveloperMessageItem
  | OpenAIUserMessageItem
  | OpenAIAssistantMessageItem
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

function safeParseJsonArguments(raw: unknown): unknown {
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

/** Pure inbound parser mapping an OpenAI Responses API JSON reply into cairn canonical turns + telemetry. */
export function parseOpenAIResponsesResponse(
  response: OpenAIResponsesResponse,
  options: ParseResponseOptions,
): ParsedProviderResponse {
  const textBlocks: TextBlock[] = [];
  const toolUses: ToolUseBlock[] = [];

  for (const item of response.output ?? []) {
    if (item.type === "message" && Array.isArray(item.content)) {
      for (const part of item.content) {
        if (
          (part.type === "output_text" || part.type === "text") &&
          typeof part.text === "string" &&
          part.text.length > 0
        ) {
          textBlocks.push({ kind: "text", text: part.text });
        }
      }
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
          input: safeParseJsonArguments(item.arguments),
        });
      }
    }
  }

  if (
    textBlocks.length === 0 &&
    typeof response.output_text === "string" &&
    response.output_text.length > 0
  ) {
    textBlocks.push({ kind: "text", text: response.output_text });
  }

  const cachedTokens = response.usage?.input_tokens_details?.cached_tokens;
  const usage: UsageTelemetry | null =
    response.usage != null
      ? {
          inputTokens: response.usage.input_tokens ?? 0,
          outputTokens: response.usage.output_tokens ?? 0,
          ...(typeof cachedTokens === "number" && Number.isFinite(cachedTokens)
            ? { cacheReadTokens: cachedTokens }
            : {}),
          ...(typeof response.model === "string" && response.model.length > 0
            ? { modelId: response.model }
            : {}),
        }
      : null;

  return createParsedProviderResponse({
    turnId: options.turnId,
    timestamp: options.timestamp ?? Date.now(),
    textBlocks,
    toolUses,
    usage,
    ...(typeof response.status === "string"
      ? { stopReason: response.status }
      : {}),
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

function formatZone3Section(survivors: Zone3Survivors): string {
  const sections: string[] = [];
  if (survivors.activePins.length > 0) {
    sections.push(
      `## Active Pins\n${survivors.activePins.map(formatPinForCounting).join("\n")}`,
    );
  }
  if (survivors.activeLessons.length > 0) {
    sections.push(
      `## Lessons\n${survivors.activeLessons.map(formatLessonForCounting).join("\n")}`,
    );
  }
  if (survivors.taskStubs.length > 0) {
    sections.push(
      `## Completed & Archived Tasks\n${survivors.taskStubs.map(formatStubForCounting).join("\n")}`,
    );
  }
  return sections.join("\n\n");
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

  constructor(options: OpenAIAdapterOptions) {
    this.modelId = options.modelId;
    this.maxOutputTokens = options.maxOutputTokens;
    this.promptCacheKey = options.promptCacheKey;
    this.capabilities = {
      maxContextWindow: options.maxContextWindow ?? 200_000,
      cacheTTLMs: options.cacheTTLMs ?? 10 * 60 * 1_000,
      supportsExplicitCacheBreakpoints: false,
    };
    this.counter =
      options.countTokens ?? ((text: string) => Math.ceil(text.length / 4));
  }

  countTokens(text: string): number | Promise<number> {
    return this.counter(text);
  }

  serialize(projection: RequestProjection): OpenAIResponsesRequest {
    const instructionParts: string[] = [projection.zone1Header.systemPrompt];
    if (
      projection.zone1Header.standingRules !== undefined &&
      projection.zone1Header.standingRules.length > 0
    ) {
      instructionParts.push(projection.zone1Header.standingRules.join("\n"));
    }

    const input: OpenAIInputItem[] = [];

    // Zones 2 & 3 emit as deterministic leading developer messages to maximize OpenAI automatic prefix caching
    if (projection.zone2LivingPlan !== null) {
      input.push({
        type: "message",
        role: "developer",
        content: [
          {
            type: "input_text",
            text: formatZone2ForCounting(projection.zone2LivingPlan),
          },
        ],
      });
    }

    if (projection.zone3Survivors !== null) {
      input.push({
        type: "message",
        role: "developer",
        content: [
          {
            type: "input_text",
            text: formatZone3Section(projection.zone3Survivors),
          },
        ],
      });
    }

    // Zone 4 working material items
    for (const entry of projection.zone4WorkingMaterial) {
      switch (entry.kind) {
        case "turn_group": {
          const group = entry.turnGroup;
          if (group.kind === "user_turn") {
            input.push({
              type: "message",
              role: "user",
              content: group.content.map((b) => ({
                type: "input_text",
                text: b.text,
              })),
            });
          } else if (group.kind === "assistant_turn") {
            input.push({
              type: "message",
              role: "assistant",
              content: group.content.map((b) => ({
                type: "output_text",
                text: b.text,
              })),
            });
          } else {
            if (
              group.assistantPreamble !== undefined &&
              group.assistantPreamble.length > 0
            ) {
              input.push({
                type: "message",
                role: "assistant",
                content: group.assistantPreamble.map((b) => ({
                  type: "output_text",
                  text: b.text,
                })),
              });
            }
            for (const use of group.toolUses) {
              input.push({
                type: "function_call",
                call_id: use.toolCallId,
                name: use.name,
                arguments: canonicalStringify(use.input ?? {}),
              });
            }
            for (const result of group.toolResults) {
              input.push({
                type: "function_call_output",
                call_id: result.toolCallId,
                output: result.content,
              });
            }
          }
          break;
        }
        case "pending_input":
          input.push({
            type: "message",
            role: "user",
            content: entry.content.map((b) => ({
              type: "input_text",
              text: b.text,
            })),
          });
          break;
        case "compaction_summary":
        case "restored_span":
        case "in_place_pin":
        case "provisional_proposal":
          input.push({
            type: "message",
            role: "user",
            content: [
              {
                type: "input_text",
                text: formatWorkingEntryForCounting(entry),
              },
            ],
          });
          break;
      }
    }

    const tools: OpenAIFunctionTool[] | undefined =
      projection.zone1Header.toolDefinitions !== undefined &&
      projection.zone1Header.toolDefinitions.length > 0
        ? projection.zone1Header.toolDefinitions.map((t) => ({
            type: "function",
            name: t.name,
            description: t.description,
            parameters: t.inputSchema,
          }))
        : undefined;

    return {
      model: this.modelId,
      instructions: instructionParts.join("\n\n"),
      ...(tools !== undefined ? { tools } : {}),
      input,
      ...(this.maxOutputTokens !== undefined
        ? { max_output_tokens: this.maxOutputTokens }
        : {}),
      ...(this.promptCacheKey !== undefined
        ? { prompt_cache_key: this.promptCacheKey }
        : {}),
    };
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
