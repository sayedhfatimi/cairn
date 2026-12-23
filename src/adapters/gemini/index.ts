import {
  asToolCallId,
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

export const GEMINI_ADAPTER_ID = "gemini" as const;

/** Fallback thoughtSignature that tells Gemini 3.x to skip signature validation. */
const GEMINI_SKIP_THOUGHT_SIGNATURE = "skip_thought_signature_validator";

/** functionResponse name used when a tool result has no matching tool use in its group. */
const GEMINI_UNKNOWN_TOOL_NAME = "unknown_tool";

/** Default `capabilities.maxContextWindow` when `maxContextWindow` is not set. */
const DEFAULT_MAX_CONTEXT_WINDOW = 1_000_000;

/** Default `capabilities.cacheTTLMs` when `cacheTTLMs` is not set. */
const DEFAULT_CACHE_TTL_MS = 15 * 60 * 1_000;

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
    /** Thinking tokens, reported apart from `candidatesTokenCount`. */
    readonly thoughtsTokenCount?: number | null;
    /** Prompt tokens of built-in tool use, reported apart from `promptTokenCount`. */
    readonly toolUsePromptTokenCount?: number | null;
  } | null;
}

/** A thoughtSignature value when it is a non-empty string, otherwise `undefined`. */
function readThoughtSignature(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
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
      const signature = readThoughtSignature(part.thoughtSignature);
      toolUses.push({
        kind: "tool_use",
        toolCallId: asToolCallId(callId),
        name: part.functionCall.name,
        input: part.functionCall.args ?? {},
        ...(signature !== undefined
          ? { providerMetadata: { thoughtSignature: signature } }
          : {}),
      });
    }
  }

  const usage: UsageTelemetry | null =
    response.usageMetadata != null
      ? buildUsageTelemetry({
          inputTokens: sumTokenCounts(
            response.usageMetadata.promptTokenCount,
            response.usageMetadata.toolUsePromptTokenCount,
          ),
          outputTokens: sumTokenCounts(
            response.usageMetadata.candidatesTokenCount,
            response.usageMetadata.thoughtsTokenCount,
          ),
          cacheReadTokens: response.usageMetadata.cachedContentTokenCount,
          modelId: response.modelVersion,
        })
      : null;

  return finalizeParsedResponse(options, {
    textBlocks,
    toolUses,
    usage,
    stopReason: candidate?.finishReason,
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

type GeminiRole = GeminiContent["role"];

/** A user/model content turn under construction, before it is frozen into the request. */
type MutableGeminiContent = RoleRun<GeminiRole, GeminiPart>;

/** Text parts, one per block (Gemini keeps empty text parts as-is). */
function textParts(content: readonly TextBlock[]): GeminiPart[] {
  return content.map((b) => ({ text: b.text }));
}

/**
 * Zones 2–3 as one `<cairn_session_context>` block (the wrapper both cairn host plugins
 * use), or `undefined` when both are absent or empty. They lead the user content rather
 * than sitting in `systemInstruction`: changing Gemini's `systemInstruction` invalidates
 * its whole implicit cache, and Zones 2–3 change at every task boundary and plan update,
 * while Zone 1 (`systemInstruction`) and the tools stay byte-identical.
 */
function zone23Block(projection: RequestProjection): string | undefined {
  const sections: string[] = [];
  if (projection.zone2LivingPlan !== null) {
    sections.push(renderZone2Text(projection.zone2LivingPlan));
  }
  if (projection.zone3Survivors !== null) {
    sections.push(formatZone3Section(projection.zone3Survivors));
  }
  const nonEmpty = sections.filter((text) => text.length > 0);
  if (nonEmpty.length === 0) {
    return undefined;
  }
  return [
    "<cairn_session_context>",
    ...nonEmpty,
    "</cairn_session_context>",
  ].join("\n\n");
}

/**
 * Puts the Zones 2–3 block first in the leading user content: prepended as its first part
 * when Zone 4 opens with the user, otherwise as a new leading user content.
 */
function withLeadingZone23(
  contents: MutableGeminiContent[],
  block: string | undefined,
): void {
  if (block === undefined) return;
  const first = contents[0];
  if (first !== undefined && first.role === "user") {
    first.items = [{ text: block }, ...first.items];
    return;
  }
  contents.unshift({ role: "user", items: [{ text: block }] });
}

/** functionResponse parts in a user turn need a preceding model turn with functionCalls. */
function validateUserContent(
  i: number,
  content: GeminiContent,
  prev: GeminiContent | undefined,
  errors: string[],
): void {
  const respIds: string[] = [];
  for (const part of content.parts) {
    if ("functionResponse" in part) {
      respIds.push(part.functionResponse.id);
    }
  }
  if (respIds.length === 0) return;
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

/** functionCalls in a model turn must be answered, by id and name, in the next user turn. */
function validateModelContent(
  i: number,
  content: GeminiContent,
  next: GeminiContent | undefined,
  errors: string[],
): void {
  const calls = new Map<string, string>();
  for (const part of content.parts) {
    if ("functionCall" in part) {
      calls.set(part.functionCall.id, part.functionCall.name);
    }
  }
  if (calls.size === 0) return;
  if (next === undefined || next.role !== "user") {
    errors.push(
      `Content ${i}: model functionCall has no immediately following user turn.`,
    );
    return;
  }
  const responses = new Map<string, string>();
  for (const part of next.parts) {
    if ("functionResponse" in part) {
      responses.set(part.functionResponse.id, part.functionResponse.name);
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
      options.defaultThoughtSignature ?? GEMINI_SKIP_THOUGHT_SIGNATURE;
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

  serialize(projection: RequestProjection): GeminiGenerateContentRequest {
    const contents: MutableGeminiContent[] = [];

    visitZone4(projection.zone4WorkingMaterial, {
      userTurn: (group) => {
        coalesceByRole(contents, "user", textParts(group.content));
      },
      assistantTurn: (group) => {
        coalesceByRole(contents, "model", textParts(group.content));
      },
      toolExchange: (group) => {
        const { modelParts, responseParts } = this.toolExchangeParts(group);
        coalesceByRole(contents, "model", modelParts);
        coalesceByRole(contents, "user", responseParts);
      },
      pendingInput: (content) => {
        coalesceByRole(contents, "user", textParts(content));
      },
      renderedEntry: (text) => {
        coalesceByRole(contents, "user", [{ text }]);
      },
    });

    withLeadingZone23(contents, zone23Block(projection));
    // Gemini GenerateContent API requires contents[0].role === "user" when contents is non-empty
    ensureLeadingRole(contents, "user", { text: SESSION_RESUMED_PLACEHOLDER });

    const functionDeclarations = mapToolDefinitions(
      projection.zone1Header,
      (t) => ({
        name: t.name,
        description: t.description,
        parameters: t.inputSchema,
      }),
    );
    const tools =
      functionDeclarations !== undefined
        ? [{ functionDeclarations }]
        : undefined;

    return {
      model: this.modelId,
      // Zone 1 only: Zones 2–3 lead the user content (see `zone23Block`).
      systemInstruction: {
        parts: [{ text: formatZone1HeaderText(projection.zone1Header) }],
      },
      ...(tools !== undefined ? { tools } : {}),
      contents: contents.map((c) => ({ role: c.role, parts: c.items })),
      ...(this.maxOutputTokens !== undefined
        ? { generationConfig: { maxOutputTokens: this.maxOutputTokens } }
        : {}),
    };
  }

  /**
   * A tool exchange as model functionCall parts plus user functionResponse parts. Gemini 3.x
   * only expects a thoughtSignature on the first parallel functionCall when real signatures
   * are present, so the fallback applies only when none has a real signature.
   */
  private toolExchangeParts(group: ToolExchangeGroup): {
    readonly modelParts: GeminiPart[];
    readonly responseParts: GeminiPart[];
  } {
    const nameById = new Map<string, string>();
    const modelParts: GeminiPart[] = [];
    if (group.assistantPreamble !== undefined) {
      for (const b of group.assistantPreamble) {
        modelParts.push({ text: b.text });
      }
    }
    const hasAnyRealSig = group.toolUses.some(
      (u) =>
        readThoughtSignature(u.providerMetadata?.thoughtSignature) !==
        undefined,
    );
    for (let idx = 0; idx < group.toolUses.length; idx += 1) {
      const use = group.toolUses[idx];
      if (use === undefined) continue;
      nameById.set(use.toolCallId, use.name);
      const thoughtSignature =
        readThoughtSignature(use.providerMetadata?.thoughtSignature) ??
        (!hasAnyRealSig && idx === 0 && this.defaultThoughtSignature !== false
          ? this.defaultThoughtSignature
          : undefined);
      modelParts.push({
        functionCall: {
          id: use.toolCallId,
          name: use.name,
          args: toToolInputObject(use.input, { undefinedAsEmpty: false }),
        },
        ...(thoughtSignature !== undefined ? { thoughtSignature } : {}),
      });
    }

    const responseParts: GeminiPart[] = group.toolResults.map((r) => ({
      functionResponse: {
        id: r.toolCallId,
        name: nameById.get(r.toolCallId) ?? GEMINI_UNKNOWN_TOOL_NAME,
        response: {
          output: r.content,
          ...(r.isError === true ? { isError: true } : {}),
        },
      },
    }));
    return { modelParts, responseParts };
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
      if (content.role === "user") {
        validateUserContent(
          i,
          content,
          i > 0 ? contents[i - 1] : undefined,
          errors,
        );
      }
      if (content.role === "model") {
        validateModelContent(i, content, contents[i + 1], errors);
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
