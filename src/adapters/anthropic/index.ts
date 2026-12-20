import {
  asToolCallId,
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

export const ANTHROPIC_ADAPTER_ID = "anthropic" as const;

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

export type AnthropicContentBlock =
  | { readonly type: "text"; readonly text: string }
  | {
      readonly type: "tool_use";
      readonly id: string;
      readonly name: string;
      readonly input: unknown;
    }
  | {
      readonly type: "tool_result";
      readonly tool_use_id: string;
      readonly content: string;
      readonly is_error?: boolean;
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

/** Pure inbound parser mapping an Anthropic Messages JSON reply into cairn canonical turns + telemetry. */
export function parseAnthropicResponse(
  response: AnthropicMessagesResponse,
  options: ParseResponseOptions,
): ParsedProviderResponse {
  const textBlocks: TextBlock[] = [];
  const toolUses: ToolUseBlock[] = [];

  for (const block of response.content ?? []) {
    if (
      block.type === "text" &&
      typeof block.text === "string" &&
      block.text.length > 0
    ) {
      textBlocks.push({ kind: "text", text: block.text });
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
    }
  }

  const usage: UsageTelemetry | null =
    response.usage != null
      ? {
          inputTokens: response.usage.input_tokens ?? 0,
          outputTokens: response.usage.output_tokens ?? 0,
          ...(typeof response.usage.cache_read_input_tokens === "number" &&
          Number.isFinite(response.usage.cache_read_input_tokens)
            ? { cacheReadTokens: response.usage.cache_read_input_tokens }
            : {}),
          ...(typeof response.usage.cache_creation_input_tokens === "number" &&
          Number.isFinite(response.usage.cache_creation_input_tokens)
            ? { cacheWriteTokens: response.usage.cache_creation_input_tokens }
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
    ...(typeof response.stop_reason === "string"
      ? { stopReason: response.stop_reason }
      : {}),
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

function normalizeToolInput(input: unknown): Record<string, unknown> {
  if (typeof input === "object" && input !== null && !Array.isArray(input)) {
    return input as Record<string, unknown>;
  }
  if (input === undefined) {
    return {};
  }
  return { value: input };
}

function appendOrCoalesce(
  messages: {
    role: "user" | "assistant";
    content: AnthropicContentBlock[];
  }[],
  role: "user" | "assistant",
  blocks: readonly AnthropicContentBlock[],
): void {
  if (blocks.length === 0) return;
  const last = messages[messages.length - 1];
  if (last !== undefined && last.role === role) {
    if (role === "user") {
      // Anthropic requires tool_result blocks to precede any trailing text blocks in a user message
      const existingToolResults = last.content.filter(
        (b) => b.type === "tool_result",
      );
      const existingNonTool = last.content.filter(
        (b) => b.type !== "tool_result",
      );
      const incomingToolResults = blocks.filter(
        (b) => b.type === "tool_result",
      );
      const incomingNonTool = blocks.filter((b) => b.type !== "tool_result");
      last.content = [
        ...existingToolResults,
        ...incomingToolResults,
        ...existingNonTool,
        ...incomingNonTool,
      ];
    } else {
      last.content.push(...blocks);
    }
    return;
  }
  messages.push({ role, content: [...blocks] });
}

export class AnthropicMessagesAdapter
  implements
    ProviderAdapter<AnthropicMessagesRequest, AnthropicMessagesResponse>
{
  readonly id = ANTHROPIC_ADAPTER_ID;
  readonly modelId: string;
  readonly capabilities: ProviderCapabilities;
  private readonly maxTokens: number;
  private readonly counter: (text: string) => number | Promise<number>;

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
    this.maxTokens = options.maxTokens ?? 8_192;
    this.capabilities = {
      maxContextWindow: options.maxContextWindow ?? 200_000,
      cacheTTLMs: options.cacheTTLMs ?? 5 * 60 * 1_000,
      supportsExplicitCacheBreakpoints: true,
      cacheWriteToReadRatio:
        options.cacheWriteToReadRatio ??
        inferAnthropicCacheWriteToReadRatio(options.modelId),
    };
    this.counter =
      options.countTokens ?? ((text: string) => Math.ceil(text.length / 4));
  }

  countTokens(text: string): number | Promise<number> {
    return this.counter(text);
  }

  serialize(projection: RequestProjection): AnthropicMessagesRequest {
    const system: AnthropicSystemTextBlock[] = [];
    const headerParts: string[] = [projection.zone1Header.systemPrompt];
    if (
      projection.zone1Header.standingRules !== undefined &&
      projection.zone1Header.standingRules.length > 0
    ) {
      headerParts.push(projection.zone1Header.standingRules.join("\n"));
    }

    const breakpointZone = projection.primaryCacheBreakpoint.afterZone;
    // Place cache breakpoint on Zone 1 (stable across plan updates/closeTask) and on final non-empty prefix zone
    system.push({
      type: "text",
      text: headerParts.join("\n\n"),
      cache_control: { type: "ephemeral" },
    });

    if (projection.zone2LivingPlan !== null) {
      system.push({
        type: "text",
        text: formatZone2ForCounting(projection.zone2LivingPlan),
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

    const rawMessages: {
      role: "user" | "assistant";
      content: AnthropicContentBlock[];
    }[] = [];

    for (const entry of projection.zone4WorkingMaterial) {
      switch (entry.kind) {
        case "turn_group": {
          const group = entry.turnGroup;
          if (group.kind === "user_turn") {
            appendOrCoalesce(
              rawMessages,
              "user",
              group.content
                .filter((b) => b.text.length > 0)
                .map((b) => ({ type: "text", text: b.text })),
            );
          } else if (group.kind === "assistant_turn") {
            appendOrCoalesce(
              rawMessages,
              "assistant",
              group.content
                .filter((b) => b.text.length > 0)
                .map((b) => ({ type: "text", text: b.text })),
            );
          } else {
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
                input: normalizeToolInput(use.input),
              });
            }
            appendOrCoalesce(rawMessages, "assistant", assistantBlocks);

            const resultBlocks: AnthropicContentBlock[] = group.toolResults.map(
              (r) => ({
                type: "tool_result",
                tool_use_id: r.toolCallId,
                content: r.content,
                ...(r.isError === true ? { is_error: true } : {}),
              }),
            );
            appendOrCoalesce(rawMessages, "user", resultBlocks);
          }
          break;
        }
        case "pending_input":
          appendOrCoalesce(
            rawMessages,
            "user",
            entry.content
              .filter((b) => b.text.length > 0)
              .map((b) => ({ type: "text", text: b.text })),
          );
          break;
        case "compaction_summary":
        case "restored_span":
        case "in_place_pin":
        case "provisional_proposal":
          appendOrCoalesce(rawMessages, "user", [
            { type: "text", text: formatWorkingEntryForCounting(entry) },
          ]);
          break;
      }
    }

    // Anthropic Messages API requires messages[0].role === "user" when messages is non-empty
    if (rawMessages.length > 0 && rawMessages[0]?.role === "assistant") {
      rawMessages.unshift({
        role: "user",
        content: [{ type: "text", text: "[Session context resumed]" }],
      });
    }

    const tools: AnthropicToolDefinition[] | undefined =
      projection.zone1Header.toolDefinitions !== undefined &&
      projection.zone1Header.toolDefinitions.length > 0
        ? projection.zone1Header.toolDefinitions.map((t) => ({
            name: t.name,
            description: t.description,
            input_schema: t.inputSchema,
          }))
        : undefined;

    return {
      model: this.modelId,
      max_tokens: this.maxTokens,
      system,
      ...(tools !== undefined ? { tools } : {}),
      messages: rawMessages,
    };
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

      if (msg.role === "assistant") {
        const toolUseIds = new Set<string>();
        for (const block of msg.content) {
          if (block.type === "tool_use") {
            if (toolUseIds.has(block.id)) {
              errors.push(`Message ${i}: duplicate tool_use "${block.id}".`);
            }
            toolUseIds.add(block.id);
          }
        }
        if (toolUseIds.size > 0) {
          const next = msgs[i + 1];
          if (next === undefined || next.role !== "user") {
            errors.push(
              `Message ${i}: assistant tool_use has no immediately following user message.`,
            );
          } else {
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
        }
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
