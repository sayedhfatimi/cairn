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

export const GEMINI_ADAPTER_ID = "gemini" as const;

export interface GeminiTextPart {
  readonly text: string;
}

export interface GeminiFunctionCallPart {
  readonly functionCall: {
    readonly id: string;
    readonly name: string;
    readonly args: Record<string, unknown>;
  };
  readonly thoughtSignature?: string;
}

export interface GeminiFunctionResponsePart {
  readonly functionResponse: {
    readonly id: string;
    readonly name: string;
    readonly response: {
      readonly output: string;
      readonly isError?: boolean;
    };
  };
}

export type GeminiPart =
  GeminiTextPart | GeminiFunctionCallPart | GeminiFunctionResponsePart;

export interface GeminiContent {
  readonly role: "user" | "model";
  readonly parts: readonly GeminiPart[];
}

export interface GeminiFunctionDeclaration {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
}

export interface GeminiGenerateContentRequest {
  readonly model: string;
  readonly systemInstruction: {
    readonly parts: readonly GeminiTextPart[];
  };
  readonly tools?: readonly {
    readonly functionDeclarations: readonly GeminiFunctionDeclaration[];
  }[];
  readonly contents: readonly GeminiContent[];
  readonly generationConfig?: {
    readonly maxOutputTokens?: number;
  };
}

export interface GeminiGenerateContentResponse {
  readonly modelVersion?: string | null;
  readonly candidates?: readonly {
    readonly finishReason?: string | null;
    readonly content?: {
      readonly role?: string;
      readonly parts?: readonly {
        readonly text?: string;
        readonly thought?: boolean;
        readonly thoughtSignature?: string;
        readonly functionCall?: {
          readonly id?: string;
          readonly name?: string;
          readonly args?: Record<string, unknown>;
        };
      }[];
    };
  }[];
  readonly usageMetadata?: {
    readonly promptTokenCount?: number;
    readonly candidatesTokenCount?: number;
    readonly cachedContentTokenCount?: number | null;
  } | null;
}

/**
 * Pure inbound parser mapping a Gemini GenerateContent JSON reply into cairn canonical turns
 * + telemetry, preserving Gemini 3.x `thoughtSignature` inside `ToolUseBlock.providerMetadata`.
 */
export function parseGeminiResponse(
  response: GeminiGenerateContentResponse,
  options: ParseResponseOptions,
): ParsedProviderResponse {
  const textBlocks: TextBlock[] = [];
  const toolUses: ToolUseBlock[] = [];
  const candidate = response.candidates?.[0];
  const parts = candidate?.content?.parts ?? [];

  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (part === undefined) continue;
    if (
      typeof part.text === "string" &&
      part.text.length > 0 &&
      part.thought !== true
    ) {
      textBlocks.push({ kind: "text", text: part.text });
    }
    if (
      part.functionCall !== undefined &&
      typeof part.functionCall.name === "string" &&
      part.functionCall.name.trim().length > 0
    ) {
      const callId =
        typeof part.functionCall.id === "string" &&
        part.functionCall.id.trim().length > 0
          ? part.functionCall.id
          : `${options.turnId}-call-${i + 1}`;
      toolUses.push({
        kind: "tool_use",
        toolCallId: asToolCallId(callId),
        name: part.functionCall.name,
        input: part.functionCall.args ?? {},
        ...(typeof part.thoughtSignature === "string" &&
        part.thoughtSignature.length > 0
          ? { providerMetadata: { thoughtSignature: part.thoughtSignature } }
          : {}),
      });
    }
  }

  const cachedTokens = response.usageMetadata?.cachedContentTokenCount;
  const usage: UsageTelemetry | null =
    response.usageMetadata != null
      ? {
          inputTokens: response.usageMetadata.promptTokenCount ?? 0,
          outputTokens: response.usageMetadata.candidatesTokenCount ?? 0,
          ...(typeof cachedTokens === "number" && Number.isFinite(cachedTokens)
            ? { cacheReadTokens: cachedTokens }
            : {}),
          ...(typeof response.modelVersion === "string" &&
          response.modelVersion.length > 0
            ? { modelId: response.modelVersion }
            : {}),
        }
      : null;

  return createParsedProviderResponse({
    turnId: options.turnId,
    timestamp: options.timestamp ?? Date.now(),
    textBlocks,
    toolUses,
    usage,
    ...(typeof candidate?.finishReason === "string"
      ? { stopReason: candidate.finishReason }
      : {}),
  });
}

export interface GeminiAdapterOptions {
  readonly modelId: string;
  readonly maxOutputTokens?: number;
  readonly maxContextWindow?: number;
  readonly cacheTTLMs?: number;
  /**
   * Fallback thoughtSignature for functionCall parts whose ToolUseBlock does not carry
   * `providerMetadata.thoughtSignature` (required by Gemini 3.x models).
   * Set to `false` to omit when targeting legacy models that disallow it.
   * Defaults to `"skip_thought_signature_validator"`.
   */
  readonly defaultThoughtSignature?: string | false;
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

function normalizeArgs(input: unknown): Record<string, unknown> {
  if (typeof input === "object" && input !== null && !Array.isArray(input)) {
    return input as Record<string, unknown>;
  }
  return { value: input };
}

function pushOrCoalesceContent(
  contents: { role: "user" | "model"; parts: GeminiPart[] }[],
  role: "user" | "model",
  parts: readonly GeminiPart[],
): void {
  if (parts.length === 0) return;
  const last = contents[contents.length - 1];
  if (last !== undefined && last.role === role) {
    last.parts.push(...parts);
    return;
  }
  contents.push({ role, parts: [...parts] });
}

export class GeminiGenerateContentAdapter
  implements
    ProviderAdapter<GeminiGenerateContentRequest, GeminiGenerateContentResponse>
{
  readonly id = GEMINI_ADAPTER_ID;
  readonly modelId: string;
  readonly capabilities: ProviderCapabilities;
  private readonly maxOutputTokens: number | undefined;
  private readonly defaultThoughtSignature: string | false;
  private readonly counter: (text: string) => number | Promise<number>;

  constructor(options: GeminiAdapterOptions) {
    this.modelId = options.modelId;
    this.maxOutputTokens = options.maxOutputTokens;
    this.defaultThoughtSignature =
      options.defaultThoughtSignature ?? "skip_thought_signature_validator";
    this.capabilities = {
      maxContextWindow: options.maxContextWindow ?? 1_000_000,
      cacheTTLMs: options.cacheTTLMs ?? 15 * 60 * 1_000,
      supportsExplicitCacheBreakpoints: false,
    };
    this.counter =
      options.countTokens ?? ((text: string) => Math.ceil(text.length / 4));
  }

  countTokens(text: string): number | Promise<number> {
    return this.counter(text);
  }

  serialize(projection: RequestProjection): GeminiGenerateContentRequest {
    const systemParts: GeminiTextPart[] = [];
    const headerParts: string[] = [projection.zone1Header.systemPrompt];
    if (
      projection.zone1Header.standingRules !== undefined &&
      projection.zone1Header.standingRules.length > 0
    ) {
      headerParts.push(projection.zone1Header.standingRules.join("\n"));
    }
    systemParts.push({ text: headerParts.join("\n\n") });

    if (projection.zone2LivingPlan !== null) {
      systemParts.push({
        text: formatZone2ForCounting(projection.zone2LivingPlan),
      });
    }

    if (projection.zone3Survivors !== null) {
      systemParts.push({
        text: formatZone3Section(projection.zone3Survivors),
      });
    }

    const contents: { role: "user" | "model"; parts: GeminiPart[] }[] = [];

    for (const entry of projection.zone4WorkingMaterial) {
      switch (entry.kind) {
        case "turn_group": {
          const group = entry.turnGroup;
          if (group.kind === "user_turn") {
            pushOrCoalesceContent(
              contents,
              "user",
              group.content.map((b) => ({ text: b.text })),
            );
          } else if (group.kind === "assistant_turn") {
            pushOrCoalesceContent(
              contents,
              "model",
              group.content.map((b) => ({ text: b.text })),
            );
          } else {
            const nameById = new Map<string, string>();
            const modelParts: GeminiPart[] = [];
            if (group.assistantPreamble !== undefined) {
              for (const b of group.assistantPreamble) {
                modelParts.push({ text: b.text });
              }
            }
            const hasAnyRealSig = group.toolUses.some(
              (u) =>
                typeof u.providerMetadata?.thoughtSignature === "string" &&
                u.providerMetadata.thoughtSignature.length > 0,
            );
            for (let idx = 0; idx < group.toolUses.length; idx += 1) {
              const use = group.toolUses[idx];
              if (use === undefined) continue;
              nameById.set(use.toolCallId, use.name);
              const metaSig =
                typeof use.providerMetadata?.thoughtSignature === "string" &&
                use.providerMetadata.thoughtSignature.length > 0
                  ? use.providerMetadata.thoughtSignature
                  : undefined;
              // Gemini 3.x only expects a thoughtSignature on the first parallel functionCall
              // when real signatures are present; apply the fallback only if none have a real signature.
              const thoughtSignature =
                metaSig ??
                (!hasAnyRealSig &&
                idx === 0 &&
                this.defaultThoughtSignature !== false
                  ? this.defaultThoughtSignature
                  : undefined);
              modelParts.push({
                functionCall: {
                  id: use.toolCallId,
                  name: use.name,
                  args: normalizeArgs(use.input),
                },
                ...(thoughtSignature !== undefined ? { thoughtSignature } : {}),
              });
            }
            pushOrCoalesceContent(contents, "model", modelParts);

            const responseParts: GeminiPart[] = group.toolResults.map((r) => ({
              functionResponse: {
                id: r.toolCallId,
                name: nameById.get(r.toolCallId) ?? "unknown_tool",
                response: {
                  output: r.content,
                  ...(r.isError === true ? { isError: true } : {}),
                },
              },
            }));
            pushOrCoalesceContent(contents, "user", responseParts);
          }
          break;
        }
        case "pending_input":
          pushOrCoalesceContent(
            contents,
            "user",
            entry.content.map((b) => ({ text: b.text })),
          );
          break;
        case "compaction_summary":
        case "restored_span":
        case "in_place_pin":
        case "provisional_proposal":
          pushOrCoalesceContent(contents, "user", [
            { text: formatWorkingEntryForCounting(entry) },
          ]);
          break;
      }
    }

    // Gemini GenerateContent API requires contents[0].role === "user" when contents is non-empty
    if (contents.length > 0 && contents[0]?.role === "model") {
      contents.unshift({
        role: "user",
        parts: [{ text: "[Session context resumed]" }],
      });
    }

    const tools =
      projection.zone1Header.toolDefinitions !== undefined &&
      projection.zone1Header.toolDefinitions.length > 0
        ? [
            {
              functionDeclarations: projection.zone1Header.toolDefinitions.map(
                (t) => ({
                  name: t.name,
                  description: t.description,
                  parameters: t.inputSchema,
                }),
              ),
            },
          ]
        : undefined;

    return {
      model: this.modelId,
      systemInstruction: { parts: systemParts },
      ...(tools !== undefined ? { tools } : {}),
      contents,
      ...(this.maxOutputTokens !== undefined
        ? { generationConfig: { maxOutputTokens: this.maxOutputTokens } }
        : {}),
    };
  }

  validateWireRequest(
    request: GeminiGenerateContentRequest,
  ): readonly string[] {
    const errors: string[] = [];
    const contents = request.contents;
    if (contents.length > 0 && contents[0]?.role !== "user") {
      errors.push('First content turn must have role "user".');
    }

    for (let i = 0; i < contents.length; i += 1) {
      const content = contents[i];
      if (content === undefined) continue;
      const prev = i > 0 ? contents[i - 1] : undefined;
      if (content.role === "user") {
        const respIds: string[] = [];
        for (const part of content.parts) {
          if ("functionResponse" in part) {
            respIds.push(part.functionResponse.id);
          }
        }
        if (respIds.length > 0) {
          let prevHasCalls = false;
          if (prev !== undefined && prev.role === "model") {
            prevHasCalls = prev.parts.some((p) => "functionCall" in p);
          }
          if (!prevHasCalls) {
            for (const id of respIds) {
              errors.push(
                `Content ${i}: orphaned functionResponse "${id}" has no preceding model functionCall.`,
              );
            }
          }
        }
      }
      if (content.role === "model") {
        const calls = new Map<string, string>();
        for (const part of content.parts) {
          if ("functionCall" in part) {
            calls.set(part.functionCall.id, part.functionCall.name);
          }
        }
        if (calls.size > 0) {
          const next = contents[i + 1];
          if (next === undefined || next.role !== "user") {
            errors.push(
              `Content ${i}: model functionCall has no immediately following user turn.`,
            );
          } else {
            const responses = new Map<string, string>();
            for (const part of next.parts) {
              if ("functionResponse" in part) {
                responses.set(
                  part.functionResponse.id,
                  part.functionResponse.name,
                );
              }
            }
            for (const [id, name] of calls) {
              const respName = responses.get(id);
              if (respName === undefined) {
                errors.push(
                  `Content ${i}: orphaned functionCall "${id}" missing from content ${i + 1}.`,
                );
              } else if (respName !== name) {
                errors.push(
                  `Content ${i + 1}: functionResponse "${id}" name "${respName}" does not match functionCall name "${name}".`,
                );
              }
            }
            for (const id of responses.keys()) {
              if (!calls.has(id)) {
                errors.push(
                  `Content ${i + 1}: orphaned functionResponse "${id}" missing from content ${i}.`,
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
    response: GeminiGenerateContentResponse,
    options: ParseResponseOptions,
  ): ParsedProviderResponse {
    return parseGeminiResponse(response, options);
  }
}
