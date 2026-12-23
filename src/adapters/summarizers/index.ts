import {
  asTurnId,
  type ParsedProviderResponse,
  type ParseResponseOptions,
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
import {
  type FetchLike,
  fetchJsonSafely,
  getDefaultFetch,
  stripTrailingSlash,
} from "./http.js";
import {
  assertReplyNotTruncated,
  type LlmCompletionRequest,
  LlmSummarizer,
  type SummarizerBudgetOptions,
} from "./llm-summarizer.js";

export type { FetchLike } from "./http.js";
export {
  type LlmCompleteFn,
  type LlmCompletionRequest,
  LlmSummarizer,
  type LlmSummarizerOptions,
  type SummarizerBudgetOptions,
} from "./llm-summarizer.js";

/** Default API base URLs (`baseUrl`) and Anthropic API version (`anthropicVersion`). */
const ANTHROPIC_DEFAULT_BASE_URL = "https://api.anthropic.com";
const ANTHROPIC_DEFAULT_VERSION = "2023-06-01";
const OPENAI_DEFAULT_BASE_URL = "https://api.openai.com/v1";
const GEMINI_DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com";

/** Default `timeoutMs`: a stalled upstream must not hold the session queue indefinitely. */
const DEFAULT_TIMEOUT_MS = 120_000;

export interface BaseFetchSummarizerOptions extends SummarizerBudgetOptions {
  readonly modelId: string;
  readonly baseUrl?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly fetch?: FetchLike;
  /**
   * Request timeout in milliseconds; aborts stalled upstream requests. Defaults to 120,000
   * (two minutes). `0`, a negative or a non-finite value turns the timeout off.
   */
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
  /**
   * Request field carrying the output budget. Defaults to `"max_completion_tokens"`, which
   * OpenAI requires for reasoning models (o-series, gpt-5 family) and accepts for every
   * other model; set `"max_tokens"` for an OpenAI-compatible server that only knows that.
   */
  readonly maxTokensParameter?: "max_completion_tokens" | "max_tokens";
}

export interface GeminiSummarizerOptions extends BaseFetchSummarizerOptions {
  readonly apiKey: string;
}

/** Turn id given to the inbound parsers when reading a summarizer reply. */
const SUMMARIZER_TURN_ID = "summarizer";

/** What differs between the fetch-backed summarizers: endpoint, request shape and parser. */
interface FetchSummarizerSpec<TResponse> {
  /** Prefix of every error message, e.g. "Anthropic" → "Anthropic summarizer failed: …". */
  readonly providerLabel: string;
  readonly defaultBaseUrl: string;
  /** URL, headers and JSON body (serialised with `JSON.stringify`) for one completion. */
  buildRequest(
    baseUrl: string,
    req: LlmCompletionRequest,
  ): {
    readonly url: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly body: unknown;
  };
  parseResponse(
    response: TResponse,
    options: ParseResponseOptions,
  ): ParsedProviderResponse;
}

/**
 * An LlmSummarizer whose `complete` POSTs to a vendor API with `fetch` (resolved and the
 * base URL normalised when the summarizer is created) and returns the reply's text blocks
 * joined by newlines and trimmed, with the reply's stop reason. A reply cut off at the
 * output limit throws ("<label> summarizer reply was truncated …").
 */
function createFetchSummarizer<TResponse>(
  options: BaseFetchSummarizerOptions,
  spec: FetchSummarizerSpec<TResponse>,
): LlmSummarizer {
  const fetchFn = getDefaultFetch(options.fetch);
  const baseUrl = stripTrailingSlash(options.baseUrl ?? spec.defaultBaseUrl);

  return new LlmSummarizer({
    ...options,
    complete: async (req) => {
      const request = spec.buildRequest(baseUrl, req);
      const body = await fetchJsonSafely(
        fetchFn,
        request.url,
        {
          method: "POST",
          headers: request.headers,
          body: JSON.stringify(request.body),
        },
        spec.providerLabel,
        {
          timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
          ...(options.signal !== undefined ? { signal: options.signal } : {}),
        },
      );
      const parsed = spec.parseResponse(body as TResponse, {
        turnId: asTurnId(SUMMARIZER_TURN_ID),
      });
      assertReplyNotTruncated(
        parsed.stopReason,
        `${spec.providerLabel} summarizer`,
      );
      return {
        text: parsed.textBlocks
          .map((b) => b.text)
          .join("\n")
          .trim(),
        ...(parsed.stopReason !== undefined
          ? { stopReason: parsed.stopReason }
          : {}),
      };
    },
  });
}

/** Creates a zero-dependency fetch-backed SummarizationPort using the Anthropic Messages API. */
export function createAnthropicSummarizer(
  options: AnthropicSummarizerOptions,
): LlmSummarizer {
  const anthropicVersion =
    options.anthropicVersion ?? ANTHROPIC_DEFAULT_VERSION;
  return createFetchSummarizer<AnthropicMessagesResponse>(options, {
    providerLabel: "Anthropic",
    defaultBaseUrl: ANTHROPIC_DEFAULT_BASE_URL,
    buildRequest: (baseUrl, req) => ({
      url: `${baseUrl}/v1/messages`,
      headers: {
        "content-type": "application/json",
        "x-api-key": options.apiKey,
        "anthropic-version": anthropicVersion,
        ...options.headers,
      },
      body: {
        model: options.modelId,
        max_tokens: req.maxTokens,
        system: req.systemPrompt,
        messages: [{ role: "user", content: req.userPrompt }],
      },
    }),
    parseResponse: parseAnthropicResponse,
  });
}

/** Creates a zero-dependency fetch-backed SummarizationPort using the OpenAI Responses API. */
export function createOpenAIResponsesSummarizer(
  options: OpenAIResponsesSummarizerOptions,
): LlmSummarizer {
  return createFetchSummarizer<OpenAIResponsesResponse>(options, {
    providerLabel: "OpenAI Responses",
    defaultBaseUrl: OPENAI_DEFAULT_BASE_URL,
    buildRequest: (baseUrl, req) => ({
      url: `${baseUrl}/responses`,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${options.apiKey}`,
        ...options.headers,
      },
      body: {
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
      },
    }),
    parseResponse: parseOpenAIResponsesResponse,
  });
}

/**
 * Creates a zero-dependency fetch-backed SummarizationPort using the OpenAI Chat Completions API
 * (`/chat/completions`). Works with OpenAI, OpenRouter, LiteLLM, Ollama, vLLM, and LM Studio.
 */
export function createOpenAIChatSummarizer(
  options: OpenAIChatSummarizerOptions,
): LlmSummarizer {
  return createFetchSummarizer<OpenAIChatCompletionsResponse>(options, {
    providerLabel: "OpenAI Chat",
    defaultBaseUrl: OPENAI_DEFAULT_BASE_URL,
    buildRequest: (baseUrl, req) => {
      const headers: Record<string, string> = {
        "content-type": "application/json",
        ...options.headers,
      };
      // Set after the caller's headers: an apiKey wins over a caller authorization header.
      if (options.apiKey !== undefined && options.apiKey.length > 0) {
        headers.authorization = `Bearer ${options.apiKey}`;
      }
      return {
        url: `${baseUrl}/chat/completions`,
        headers,
        body: {
          model: options.modelId,
          [options.maxTokensParameter ?? "max_completion_tokens"]:
            req.maxTokens,
          messages: [
            { role: "system", content: req.systemPrompt },
            { role: "user", content: req.userPrompt },
          ],
        },
      };
    },
    parseResponse: parseOpenAIChatResponse,
  });
}

/** Creates a zero-dependency fetch-backed SummarizationPort using the Gemini GenerateContent API. */
export function createGeminiSummarizer(
  options: GeminiSummarizerOptions,
): LlmSummarizer {
  return createFetchSummarizer<GeminiGenerateContentResponse>(options, {
    providerLabel: "Gemini",
    defaultBaseUrl: GEMINI_DEFAULT_BASE_URL,
    buildRequest: (baseUrl, req) => ({
      url: `${baseUrl}/v1beta/models/${encodeURIComponent(options.modelId)}:generateContent`,
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": options.apiKey,
        ...options.headers,
      },
      body: {
        systemInstruction: { parts: [{ text: req.systemPrompt }] },
        contents: [{ role: "user", parts: [{ text: req.userPrompt }] }],
        generationConfig: { maxOutputTokens: req.maxTokens },
      },
    }),
    parseResponse: parseGeminiResponse,
  });
}
