import {
  type AtomicTurnGroup,
  asTurnId,
  type CompactSpanInput,
  type CompactSpanResult,
  type ConsolidationDraft,
  type ConsolidationDraftInput,
  type DistillPinInput,
  type DistillPinResult,
  type DraftMergedPin,
  type DraftRangeStub,
  type PinId,
  type StubId,
  type SummarizationPort,
} from "../../core/index.js";
import {
  type AnthropicMessagesResponse,
  parseAnthropicResponse,
} from "../anthropic/index.js";
import {
  type GeminiGenerateContentResponse,
  parseGeminiResponse,
} from "../gemini/index.js";
import {
  type OpenAIResponsesResponse,
  parseOpenAIResponsesResponse,
} from "../openai/index.js";
import {
  type OpenAIChatCompletionsResponse,
  parseOpenAIChatResponse,
} from "../openai-chat/index.js";

export interface LlmCompletionRequest {
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly maxTokens: number;
}

export type LlmCompleteFn = (request: LlmCompletionRequest) => Promise<string>;

export type FetchLike = (
  input: string,
  init?: {
    readonly method?: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly body?: string;
    readonly signal?: AbortSignal;
  },
) => Promise<{
  readonly ok: boolean;
  readonly status: number;
  json(): Promise<unknown>;
  text?(): Promise<string>;
}>;

/** Output-token and input-size budgets shared by every LLM-backed summarizer. */
export interface SummarizerBudgetOptions {
  readonly maxCompactOutputTokens?: number;
  readonly maxDistillOutputTokens?: number;
  readonly maxConsolidateOutputTokens?: number;
  readonly maxTurnChars?: number;
}

export interface LlmSummarizerOptions extends SummarizerBudgetOptions {
  readonly complete: LlmCompleteFn;
}

export interface BaseFetchSummarizerOptions extends SummarizerBudgetOptions {
  readonly modelId: string;
  readonly baseUrl?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly fetch?: FetchLike;
  /** Optional request timeout in milliseconds; aborts stalled upstream requests. */
  readonly timeoutMs?: number;
  /** Optional caller-supplied AbortSignal to cancel in-flight summarization requests. */
  readonly signal?: AbortSignal;
}

export interface AnthropicSummarizerOptions extends BaseFetchSummarizerOptions {
  readonly apiKey: string;
  readonly anthropicVersion?: string;
}

export interface OpenAIResponsesSummarizerOptions
  extends BaseFetchSummarizerOptions {
  readonly apiKey: string;
}

export interface OpenAIChatSummarizerOptions
  extends BaseFetchSummarizerOptions {
  /** Optional for local OpenAI-compatible servers (Ollama, vLLM, LM Studio). */
  readonly apiKey?: string;
}

export interface GeminiSummarizerOptions extends BaseFetchSummarizerOptions {
  readonly apiKey: string;
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]`;
}

function formatTurnForSummary(turn: AtomicTurnGroup, maxChars: number): string {
  if (turn.kind === "user_turn") {
    const body = turn.content.map((b) => b.text).join("\n");
    return `[user ${turn.turnId}]: ${truncateText(body, maxChars)}`;
  }
  if (turn.kind === "assistant_turn") {
    const body = turn.content.map((b) => b.text).join("\n");
    return `[assistant ${turn.turnId}]: ${truncateText(body, maxChars)}`;
  }
  const lines: string[] = [];
  if (
    turn.assistantPreamble !== undefined &&
    turn.assistantPreamble.length > 0
  ) {
    lines.push(
      `preamble: ${truncateText(turn.assistantPreamble.map((b) => b.text).join("\n"), Math.floor(maxChars / 2))}`,
    );
  }
  for (const use of turn.toolUses) {
    lines.push(
      `tool_use ${use.name}(${truncateText(JSON.stringify(use.input) ?? "{}", 400)})`,
    );
  }
  for (const res of turn.toolResults) {
    lines.push(
      `tool_result[${res.toolCallId}]${res.isError ? " ERROR" : ""}: ${truncateText(res.content, Math.floor(maxChars / 2))}`,
    );
  }
  return `[tool_exchange ${turn.turnId}]\n${lines.join("\n")}`;
}

function stripOuterCodeFences(raw: string): string {
  const trimmed = raw.trim();
  const fenced = trimmed.match(
    /^```(?:json|markdown|md|text)?\s*\n([\s\S]*?)\n```$/i,
  );
  if (fenced?.[1] !== undefined) {
    return fenced[1].trim();
  }
  return trimmed;
}

function extractJsonObject(raw: string): unknown | null {
  const cleaned = stripOuterCodeFences(raw);
  try {
    return JSON.parse(cleaned);
  } catch {
    const embeddedFence = raw.match(/```(?:json)?\s*\n([\s\S]*?)\n```/i);
    if (embeddedFence?.[1] !== undefined) {
      try {
        return JSON.parse(embeddedFence[1].trim());
      } catch {
        // Fall through to brace scan
      }
    }
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(cleaned.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function sanitizeConsolidationDraft(
  parsed: unknown,
  input: ConsolidationDraftInput,
): ConsolidationDraft {
  const validPinIds = new Set<string>(input.activePins.map((p) => p.pinId));
  const validStubIds = new Set<string>(
    (input.taskStubs ?? []).map((s) => s.stubId),
  );
  const usedPinIds = new Set<string>();
  const mergedPins: DraftMergedPin[] = [];
  let rangeStub: DraftRangeStub | undefined;
  let rationale: string | undefined;

  if (parsed !== null && typeof parsed === "object") {
    const obj = parsed as {
      readonly mergedPins?: unknown;
      readonly rangeStub?: unknown;
      readonly rationale?: unknown;
    };

    if (typeof obj.rationale === "string" && obj.rationale.trim().length > 0) {
      rationale = obj.rationale.trim();
    }

    if (Array.isArray(obj.mergedPins)) {
      for (const item of obj.mergedPins) {
        if (item === null || typeof item !== "object") continue;
        const candidate = item as {
          readonly content?: unknown;
          readonly mergedFrom?: unknown;
        };
        if (
          typeof candidate.content !== "string" ||
          candidate.content.trim().length === 0 ||
          !Array.isArray(candidate.mergedFrom)
        ) {
          continue;
        }
        const groupIds: PinId[] = [];
        const groupSeen = new Set<string>();
        for (const rawId of candidate.mergedFrom) {
          if (
            typeof rawId === "string" &&
            validPinIds.has(rawId) &&
            !usedPinIds.has(rawId) &&
            !groupSeen.has(rawId)
          ) {
            groupSeen.add(rawId);
            groupIds.push(rawId as PinId);
          }
        }
        if (groupIds.length >= 2) {
          for (const id of groupIds) {
            usedPinIds.add(id);
          }
          mergedPins.push({
            content: candidate.content.trim(),
            mergedFrom: groupIds,
          });
        }
      }
    }

    if (obj.rangeStub !== null && typeof obj.rangeStub === "object") {
      const candidate = obj.rangeStub as {
        readonly summaryLine?: unknown;
        readonly rolledUpStubIds?: unknown;
      };
      if (
        typeof candidate.summaryLine === "string" &&
        candidate.summaryLine.trim().length > 0 &&
        Array.isArray(candidate.rolledUpStubIds)
      ) {
        const seenStubs = new Set<string>();
        const stubIds: StubId[] = [];
        for (const rawId of candidate.rolledUpStubIds) {
          if (
            typeof rawId === "string" &&
            validStubIds.has(rawId) &&
            !seenStubs.has(rawId)
          ) {
            seenStubs.add(rawId);
            stubIds.push(rawId as StubId);
          }
        }
        if (stubIds.length >= 2) {
          rangeStub = {
            summaryLine: candidate.summaryLine.trim(),
            rolledUpStubIds: stubIds,
          };
        }
      }
    }
  }

  return {
    mergedPins,
    ...(rangeStub !== undefined ? { rangeStub } : {}),
    ...(rationale !== undefined ? { rationale } : {}),
  };
}

/**
 * Generic LLM-backed SummarizationPort implementation delegating transport to a caller-supplied
 * `complete` callback. Safely sanitizes consolidation drafts against input PinId/StubId sets.
 */
export class LlmSummarizer implements SummarizationPort {
  private readonly complete: LlmCompleteFn;
  private readonly maxCompactOutputTokens: number;
  private readonly maxDistillOutputTokens: number;
  private readonly maxConsolidateOutputTokens: number;
  private readonly maxTurnChars: number;

  constructor(options: LlmSummarizerOptions) {
    this.complete = options.complete;
    this.maxCompactOutputTokens = options.maxCompactOutputTokens ?? 512;
    this.maxDistillOutputTokens = options.maxDistillOutputTokens ?? 256;
    this.maxConsolidateOutputTokens =
      options.maxConsolidateOutputTokens ?? 1024;
    this.maxTurnChars = options.maxTurnChars ?? 4_000;
  }

  async compactSpan(input: CompactSpanInput): Promise<CompactSpanResult> {
    const formatted = input.turns
      .map((t) => formatTurnForSummary(t, this.maxTurnChars))
      .join("\n\n");
    const targetTokens =
      input.targetMaxTokens !== undefined
        ? Math.max(
            64,
            Math.min(input.targetMaxTokens, this.maxCompactOutputTokens),
          )
        : this.maxCompactOutputTokens;

    const raw = await this.complete({
      systemPrompt:
        "You summarize contiguous spans of a software engineering conversation for mid-task context compaction. Return only a concise, factual summary preserving exact file paths, function signatures, test outcomes, invariants, and unresolved errors. Do not invent facts or omit concrete identifiers.",
      userPrompt: [
        `Summarize the following ${input.turns.length} turns (${input.turnIds.join(", ")}) in <= ${targetTokens} tokens:`,
        "",
        formatted,
      ].join("\n"),
      maxTokens: targetTokens,
    });

    const summary = stripOuterCodeFences(raw);
    return {
      summary:
        summary.length > 0
          ? summary
          : `[Compacted ${input.turnIds.length} turns (${input.turnIds.join(", ")})]`,
    };
  }

  async distillPin(input: DistillPinInput): Promise<DistillPinResult> {
    const raw = await this.complete({
      systemPrompt:
        "You distill engineering context into a single authoritative Pin for long-lived session memory. Preserve exact identifiers, signatures, error codes, numeric thresholds, and invariants. Reply with only the concise Pin text (no preamble or markdown fences).",
      userPrompt: [
        ...(input.guidance !== undefined && input.guidance.trim().length > 0
          ? [`Guidance: ${input.guidance.trim()}`, ""]
          : []),
        "Source material:",
        input.sourceText,
      ].join("\n"),
      maxTokens: this.maxDistillOutputTokens,
    });

    const content = stripOuterCodeFences(raw);
    return {
      content: content.length > 0 ? content : input.sourceText.trim(),
    };
  }

  async draftConsolidation(
    input: ConsolidationDraftInput,
  ): Promise<ConsolidationDraft> {
    if (input.activePins.length < 2 && (input.taskStubs?.length ?? 0) < 2) {
      return {
        mergedPins: [],
        rationale: "Insufficient pins or task stubs to consolidate.",
      };
    }

    const pinLines = input.activePins.map(
      (p) => `- ${p.pinId} (${p.kind}): ${p.content}`,
    );
    const stubLines = (input.taskStubs ?? []).map(
      (s) => `- ${s.stubId} (${s.outcome}): ${s.summaryLine}`,
    );

    const raw = await this.complete({
      systemPrompt: [
        "You consolidate overlapping Active Pins and older Task Stubs into a compact, lossless JSON merge draft.",
        "Preserve every concrete contract, signature, invariant, and file path from merged items.",
        "Return ONLY valid JSON matching this schema:",
        '{"mergedPins":[{"content":"...","mergedFrom":["pin-id-1","pin-id-2"]}],"rangeStub":{"summaryLine":"...","rolledUpStubIds":["stub-id-1","stub-id-2"]},"rationale":"..."}',
        "Rules: only use exact PinIds and StubIds from the input; each mergedPins entry must combine at least 2 distinct PinIds; never reuse the same PinId in two groups; omit rangeStub if fewer than 2 stubs should be rolled up.",
      ].join("\n"),
      userPrompt: [
        "Active Pins:",
        ...(pinLines.length > 0 ? pinLines : ["(none)"]),
        "",
        "Task Stubs:",
        ...(stubLines.length > 0 ? stubLines : ["(none)"]),
      ].join("\n"),
      maxTokens: this.maxConsolidateOutputTokens,
    });

    const parsed = extractJsonObject(raw);
    return sanitizeConsolidationDraft(parsed, input);
  }
}

function getDefaultFetch(customFetch?: FetchLike): FetchLike {
  if (customFetch !== undefined) return customFetch;
  if (typeof globalThis.fetch !== "function") {
    throw new Error(
      "Global fetch is unavailable; pass a custom `fetch` implementation in summarizer options.",
    );
  }
  return globalThis.fetch as unknown as FetchLike;
}

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

function extractErrorMessage(body: unknown, status: number): string {
  if (body !== null && typeof body === "object") {
    const err = (body as { readonly error?: unknown }).error;
    if (typeof err === "string" && err.length > 0) return err;
    if (
      err !== null &&
      typeof err === "object" &&
      "message" in err &&
      typeof (err as { readonly message?: unknown }).message === "string"
    ) {
      return (err as { readonly message: string }).message;
    }
  }
  return `HTTP ${status}`;
}

async function fetchJsonSafely(
  fetchFn: FetchLike,
  url: string,
  init: {
    readonly method: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly body: string;
  },
  providerLabel: string,
  options: {
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  },
): Promise<unknown> {
  const hasFiniteTimeout =
    typeof options.timeoutMs === "number" &&
    Number.isFinite(options.timeoutMs) &&
    options.timeoutMs > 0;
  const needsController = hasFiniteTimeout || options.signal !== undefined;
  const controller = needsController ? new AbortController() : undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onParentAbort = (): void => {
    controller?.abort(options.signal?.reason);
  };

  if (controller !== undefined) {
    if (options.signal !== undefined) {
      if (options.signal.aborted) {
        controller.abort(options.signal.reason);
      } else {
        options.signal.addEventListener("abort", onParentAbort, { once: true });
      }
    }
    if (hasFiniteTimeout) {
      timer = setTimeout(() => {
        controller.abort(
          new Error(
            `${providerLabel} summarizer timed out after ${options.timeoutMs}ms`,
          ),
        );
      }, options.timeoutMs);
    }
  }

  try {
    const res = await fetchFn(url, {
      ...init,
      ...(controller !== undefined ? { signal: controller.signal } : {}),
    });

    let body: unknown = null;
    let rawText: string | undefined;
    if (typeof res.text === "function") {
      rawText = await res.text();
      if (rawText.trim().length > 0) {
        try {
          body = JSON.parse(rawText);
        } catch {
          body = null;
        }
      }
    } else {
      try {
        body = await res.json();
      } catch {
        body = null;
      }
    }

    if (!res.ok) {
      const detail =
        body !== null
          ? extractErrorMessage(body, res.status)
          : rawText !== undefined && rawText.trim().length > 0
            ? `HTTP ${res.status}: ${rawText.trim().slice(0, 200)}`
            : `HTTP ${res.status}`;
      throw new Error(`${providerLabel} summarizer failed: ${detail}`);
    }

    if (body === null) {
      throw new Error(
        `${providerLabel} summarizer returned invalid JSON (HTTP ${res.status}).`,
      );
    }
    return body;
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    if (options.signal !== undefined) {
      options.signal.removeEventListener("abort", onParentAbort);
    }
  }
}

/** Creates a zero-dependency fetch-backed SummarizationPort using the Anthropic Messages API. */
export function createAnthropicSummarizer(
  options: AnthropicSummarizerOptions,
): LlmSummarizer {
  const fetchFn = getDefaultFetch(options.fetch);
  const baseUrl = stripTrailingSlash(
    options.baseUrl ?? "https://api.anthropic.com",
  );
  const anthropicVersion = options.anthropicVersion ?? "2023-06-01";

  return new LlmSummarizer({
    ...options,
    complete: async (req) => {
      const body = await fetchJsonSafely(
        fetchFn,
        `${baseUrl}/v1/messages`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-api-key": options.apiKey,
            "anthropic-version": anthropicVersion,
            ...options.headers,
          },
          body: JSON.stringify({
            model: options.modelId,
            max_tokens: req.maxTokens,
            system: req.systemPrompt,
            messages: [{ role: "user", content: req.userPrompt }],
          }),
        },
        "Anthropic",
        options,
      );
      const parsed = parseAnthropicResponse(body as AnthropicMessagesResponse, {
        turnId: asTurnId("summarizer"),
      });
      return parsed.textBlocks
        .map((b) => b.text)
        .join("\n")
        .trim();
    },
  });
}

/** Creates a zero-dependency fetch-backed SummarizationPort using the OpenAI Responses API. */
export function createOpenAIResponsesSummarizer(
  options: OpenAIResponsesSummarizerOptions,
): LlmSummarizer {
  const fetchFn = getDefaultFetch(options.fetch);
  const baseUrl = stripTrailingSlash(
    options.baseUrl ?? "https://api.openai.com/v1",
  );

  return new LlmSummarizer({
    ...options,
    complete: async (req) => {
      const body = await fetchJsonSafely(
        fetchFn,
        `${baseUrl}/responses`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${options.apiKey}`,
            ...options.headers,
          },
          body: JSON.stringify({
            model: options.modelId,
            instructions: req.systemPrompt,
            input: [
              {
                type: "message",
                role: "user",
                content: [{ type: "input_text", text: req.userPrompt }],
              },
            ],
            max_output_tokens: req.maxTokens,
          }),
        },
        "OpenAI Responses",
        options,
      );
      const parsed = parseOpenAIResponsesResponse(
        body as OpenAIResponsesResponse,
        { turnId: asTurnId("summarizer") },
      );
      return parsed.textBlocks
        .map((b) => b.text)
        .join("\n")
        .trim();
    },
  });
}

/**
 * Creates a zero-dependency fetch-backed SummarizationPort using the OpenAI Chat Completions API
 * (`/chat/completions`). Works with OpenAI, OpenRouter, LiteLLM, Ollama, vLLM, and LM Studio.
 */
export function createOpenAIChatSummarizer(
  options: OpenAIChatSummarizerOptions,
): LlmSummarizer {
  const fetchFn = getDefaultFetch(options.fetch);
  const baseUrl = stripTrailingSlash(
    options.baseUrl ?? "https://api.openai.com/v1",
  );

  return new LlmSummarizer({
    ...options,
    complete: async (req) => {
      const headers: Record<string, string> = {
        "content-type": "application/json",
        ...options.headers,
      };
      if (options.apiKey !== undefined && options.apiKey.length > 0) {
        headers.authorization = `Bearer ${options.apiKey}`;
      }
      const body = await fetchJsonSafely(
        fetchFn,
        `${baseUrl}/chat/completions`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            model: options.modelId,
            max_tokens: req.maxTokens,
            messages: [
              { role: "system", content: req.systemPrompt },
              { role: "user", content: req.userPrompt },
            ],
          }),
        },
        "OpenAI Chat",
        options,
      );
      const parsed = parseOpenAIChatResponse(
        body as OpenAIChatCompletionsResponse,
        { turnId: asTurnId("summarizer") },
      );
      return parsed.textBlocks
        .map((b) => b.text)
        .join("\n")
        .trim();
    },
  });
}

/** Creates a zero-dependency fetch-backed SummarizationPort using the Gemini GenerateContent API. */
export function createGeminiSummarizer(
  options: GeminiSummarizerOptions,
): LlmSummarizer {
  const fetchFn = getDefaultFetch(options.fetch);
  const baseUrl = stripTrailingSlash(
    options.baseUrl ?? "https://generativelanguage.googleapis.com",
  );

  return new LlmSummarizer({
    ...options,
    complete: async (req) => {
      const url = `${baseUrl}/v1beta/models/${encodeURIComponent(options.modelId)}:generateContent`;
      const body = await fetchJsonSafely(
        fetchFn,
        url,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-goog-api-key": options.apiKey,
            ...options.headers,
          },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: req.systemPrompt }] },
            contents: [{ role: "user", parts: [{ text: req.userPrompt }] }],
            generationConfig: { maxOutputTokens: req.maxTokens },
          }),
        },
        "Gemini",
        options,
      );
      const parsed = parseGeminiResponse(
        body as GeminiGenerateContentResponse,
        { turnId: asTurnId("summarizer") },
      );
      return parsed.textBlocks
        .map((b) => b.text)
        .join("\n")
        .trim();
    },
  });
}
