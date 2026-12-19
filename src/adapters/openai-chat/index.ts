import {
  canonicalStringify,
  formatLessonForCounting,
  formatPinForCounting,
  formatStubForCounting,
  formatWorkingEntryForCounting,
  formatZone2ForCounting,
  type ProviderAdapter,
  type ProviderCapabilities,
  type RequestProjection,
  type Zone3Survivors,
} from "../../core/index.js";

export const OPENAI_CHAT_ADAPTER_ID = "openai-chat" as const;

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
  readonly max_tokens?: number;
}

export interface OpenAIChatAdapterOptions {
  readonly modelId: string;
  readonly maxTokens?: number;
  readonly maxContextWindow?: number;
  readonly cacheTTLMs?: number;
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

export class OpenAIChatCompletionsAdapter
  implements ProviderAdapter<OpenAIChatCompletionsRequest>
{
  readonly id = OPENAI_CHAT_ADAPTER_ID;
  readonly modelId: string;
  readonly capabilities: ProviderCapabilities;
  private readonly maxTokens: number | undefined;
  private readonly counter: (text: string) => number | Promise<number>;

  constructor(options: OpenAIChatAdapterOptions) {
    this.modelId = options.modelId;
    this.maxTokens = options.maxTokens;
    this.capabilities = {
      maxContextWindow: options.maxContextWindow ?? 128_000,
      cacheTTLMs: options.cacheTTLMs ?? 10 * 60 * 1_000,
      supportsExplicitCacheBreakpoints: false,
    };
    this.counter =
      options.countTokens ?? ((text: string) => Math.ceil(text.length / 4));
  }

  countTokens(text: string): number | Promise<number> {
    return this.counter(text);
  }

  serialize(projection: RequestProjection): OpenAIChatCompletionsRequest {
    const messages: OpenAIChatMessage[] = [];

    // Zones 1–3 serialize as stable leading system messages for prefix-cache compatibility across OpenAI-compatible providers
    const headerParts: string[] = [projection.zone1Header.systemPrompt];
    if (
      projection.zone1Header.standingRules !== undefined &&
      projection.zone1Header.standingRules.length > 0
    ) {
      headerParts.push(projection.zone1Header.standingRules.join("\n"));
    }
    messages.push({ role: "system", content: headerParts.join("\n\n") });

    if (projection.zone2LivingPlan !== null) {
      messages.push({
        role: "system",
        content: formatZone2ForCounting(projection.zone2LivingPlan),
      });
    }

    if (projection.zone3Survivors !== null) {
      messages.push({
        role: "system",
        content: formatZone3Section(projection.zone3Survivors),
      });
    }

    for (const entry of projection.zone4WorkingMaterial) {
      switch (entry.kind) {
        case "turn_group": {
          const group = entry.turnGroup;
          if (group.kind === "user_turn") {
            messages.push({
              role: "user",
              content: group.content.map((b) => b.text).join("\n"),
            });
          } else if (group.kind === "assistant_turn") {
            messages.push({
              role: "assistant",
              content: group.content.map((b) => b.text).join("\n"),
            });
          } else {
            const preamble =
              group.assistantPreamble !== undefined &&
              group.assistantPreamble.length > 0
                ? group.assistantPreamble.map((b) => b.text).join("\n")
                : null;
            messages.push({
              role: "assistant",
              content: preamble,
              tool_calls: group.toolUses.map((u) => ({
                id: u.toolCallId,
                type: "function",
                function: {
                  name: u.name,
                  arguments: canonicalStringify(u.input),
                },
              })),
            });
            for (const result of group.toolResults) {
              messages.push({
                role: "tool",
                tool_call_id: result.toolCallId,
                content: result.content,
              });
            }
          }
          break;
        }
        case "pending_input":
          messages.push({
            role: "user",
            content: entry.content.map((b) => b.text).join("\n"),
          });
          break;
        case "compaction_summary":
        case "restored_span":
        case "in_place_pin":
        case "provisional_proposal":
          messages.push({
            role: "user",
            content: formatWorkingEntryForCounting(entry),
          });
          break;
      }
    }

    const tools: OpenAIChatTool[] | undefined =
      projection.zone1Header.toolDefinitions !== undefined &&
      projection.zone1Header.toolDefinitions.length > 0
        ? projection.zone1Header.toolDefinitions.map((t) => ({
            type: "function",
            function: {
              name: t.name,
              description: t.description,
              parameters: t.inputSchema,
            },
          }))
        : undefined;

    return {
      model: this.modelId,
      messages,
      ...(tools !== undefined ? { tools } : {}),
      ...(this.maxTokens !== undefined ? { max_tokens: this.maxTokens } : {}),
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
}
