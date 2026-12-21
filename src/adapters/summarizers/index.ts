import { asTurnId } from "../../core/index.js";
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

/** Creates a zero-dependency fetch-backed SummarizationPort using the Anthropic Messages API. */
export function createAnthropicSummarizer(
  options: AnthropicSummarizerOptions,
): LlmSummarizer {
  const fetchFn = getDefaultFetch(options.fetch);
  const baseUrl = stripTrailingSlash(
    options.baseUrl ?? ANTHROPIC_DEFAULT_BASE_URL,
  );
  const anthropicVersion =
    options.anthropicVersion ?? ANTHROPIC_DEFAULT_VERSION;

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
    options.baseUrl ?? OPENAI_DEFAULT_BASE_URL,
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
    options.baseUrl ?? OPENAI_DEFAULT_BASE_URL,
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
    options.baseUrl ?? GEMINI_DEFAULT_BASE_URL,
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
