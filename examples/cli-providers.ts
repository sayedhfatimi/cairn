import {
  AnthropicMessagesAdapter,
  type AnthropicMessagesRequest,
  type AnthropicMessagesResponse,
  parseAnthropicResponse,
} from "../src/adapters/anthropic/index.js";
import {
  GeminiGenerateContentAdapter,
  type GeminiGenerateContentRequest,
  type GeminiGenerateContentResponse,
  parseGeminiResponse,
} from "../src/adapters/gemini/index.js";
import {
  DeterministicSummarizer,
  ManualClock,
  MockProviderAdapter,
  type MockWireRequest,
} from "../src/adapters/memory/index.js";
import {
  OpenAIResponsesAdapter,
  type OpenAIResponsesRequest,
  type OpenAIResponsesResponse,
  parseOpenAIResponsesResponse,
} from "../src/adapters/openai/index.js";
import {
  OpenAIChatCompletionsAdapter,
  type OpenAIChatCompletionsRequest,
  type OpenAIChatCompletionsResponse,
  parseOpenAIChatResponse,
} from "../src/adapters/openai-chat/index.js";
import {
  createAnthropicSummarizer,
  createGeminiSummarizer,
  createOpenAIChatSummarizer,
  createOpenAIResponsesSummarizer,
  type FetchLike,
} from "../src/adapters/summarizers/index.js";
import {
  asTurnId,
  type ProviderAdapter,
  type SummarizationPort,
} from "../src/core/index.js";
import type { CliModelResponder, CliResponderReply } from "./cli-engine.js";

export type CliProviderName =
  "mock" | "anthropic" | "openai" | "openai-chat" | "gemini";

export interface CliRuntimeOptions {
  readonly provider: CliProviderName;
  readonly modelId: string;
  readonly sessionName: string;
  readonly baseUrl?: string;
  readonly apiKey?: string;
}

export interface CliProviderBundle {
  readonly providerName: CliProviderName;
  readonly modelId: string;
  readonly label: string;
  readonly provider: ProviderAdapter<unknown>;
  readonly summarizer: SummarizationPort;
  readonly responder: CliModelResponder<unknown>;
  readonly clock?: ManualClock;
}

const VALID_PROVIDERS: readonly CliProviderName[] = [
  "mock",
  "anthropic",
  "openai",
  "openai-chat",
  "gemini",
];

const DEFAULT_MODELS: Record<CliProviderName, string> = {
  mock: "mock-demo-v1",
  anthropic: "claude-sonnet-5-5",
  openai: "gpt-4o-mini",
  "openai-chat": "gpt-4o-mini",
  gemini: "gemini-3.5-flash-lite",
};

function getFlagValue(
  argv: readonly string[],
  flag: string,
): string | undefined {
  const prefix = `${flag}=`;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg.startsWith(prefix)) {
      return arg.slice(prefix.length);
    }
    if (arg === flag && i + 1 < argv.length) {
      return argv[i + 1];
    }
  }
  return undefined;
}

function normalizeBaseUrl(url: string | undefined): string | undefined {
  if (url === undefined) return undefined;
  const trimmed = url.trim().replace(/\/+$/, "");
  return trimmed.length > 0 ? trimmed : undefined;
}

function isValidProvider(value: string): value is CliProviderName {
  return (VALID_PROVIDERS as readonly string[]).includes(value);
}

export function parseCliOptions(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): CliRuntimeOptions {
  const forceMock = argv.includes("--mock");
  const rawProvider = getFlagValue(argv, "--provider") ?? env.CAIRN_PROVIDER;
  const sessionName = getFlagValue(argv, "--session") ?? "cairn-demo";
  const flagModel = getFlagValue(argv, "--model") ?? env.CAIRN_MODEL;
  const flagBaseUrl = normalizeBaseUrl(
    getFlagValue(argv, "--base-url") ?? env.CAIRN_BASE_URL,
  );

  let provider: CliProviderName;
  const explicitProvider = !forceMock && rawProvider !== undefined;

  if (forceMock) {
    provider = "mock";
  } else if (rawProvider !== undefined) {
    if (!isValidProvider(rawProvider)) {
      throw new Error(
        `Unsupported --provider "${rawProvider}". Valid values: ${VALID_PROVIDERS.join(", ")}.`,
      );
    }
    provider = rawProvider;
  } else if (flagBaseUrl !== undefined) {
    // Custom --base-url without explicit --provider defaults to OpenAI Chat Completions
    // (compatible with Ollama, vLLM, LM Studio, OpenRouter, LiteLLM).
    provider = "openai-chat";
  } else if (env.ANTHROPIC_API_KEY) {
    provider = "anthropic";
  } else if (env.OPENAI_API_KEY) {
    provider = "openai";
  } else if (env.GEMINI_API_KEY) {
    provider = "gemini";
  } else {
    provider = "mock";
  }

  let apiKey: string | undefined;
  let baseUrl = flagBaseUrl;
  let modelId = flagModel;

  if (provider === "anthropic") {
    apiKey = env.ANTHROPIC_API_KEY;
    baseUrl ??= normalizeBaseUrl(env.ANTHROPIC_BASE_URL);
    modelId ??= env.CAIRN_ANTHROPIC_MODEL ?? DEFAULT_MODELS.anthropic;
    if (!apiKey) {
      throw new Error(
        "ANTHROPIC_API_KEY is required when using --provider=anthropic.",
      );
    }
  } else if (provider === "openai") {
    apiKey = env.OPENAI_API_KEY;
    baseUrl ??= normalizeBaseUrl(env.OPENAI_BASE_URL);
    modelId ??= env.CAIRN_OPENAI_MODEL ?? DEFAULT_MODELS.openai;
    if (!apiKey) {
      throw new Error(
        "OPENAI_API_KEY is required when using --provider=openai.",
      );
    }
  } else if (provider === "openai-chat") {
    apiKey = env.OPENAI_API_KEY;
    baseUrl ??= normalizeBaseUrl(env.OPENAI_BASE_URL);
    modelId ??=
      env.CAIRN_OPENAI_CHAT_MODEL ??
      env.CAIRN_OPENAI_MODEL ??
      DEFAULT_MODELS["openai-chat"];
    // Allow keyless operation when pointing at a local OpenAI-compatible server (--base-url).
    if (!apiKey && baseUrl === undefined && explicitProvider) {
      throw new Error(
        "OPENAI_API_KEY is required when using --provider=openai-chat without --base-url.",
      );
    }
  } else if (provider === "gemini") {
    apiKey = env.GEMINI_API_KEY;
    baseUrl ??= normalizeBaseUrl(env.GEMINI_BASE_URL);
    modelId ??= env.CAIRN_GEMINI_MODEL ?? DEFAULT_MODELS.gemini;
    if (!apiKey) {
      throw new Error(
        "GEMINI_API_KEY is required when using --provider=gemini.",
      );
    }
  } else {
    modelId ??= DEFAULT_MODELS.mock;
  }

  return {
    provider,
    modelId,
    sessionName,
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    ...(apiKey !== undefined ? { apiKey } : {}),
  };
}

function defaultFetch(): FetchLike {
  const fn = (globalThis as { fetch?: FetchLike }).fetch;
  if (typeof fn !== "function") {
    throw new Error("Global fetch() is not available in this runtime.");
  }
  return fn;
}

function extractErrorMessage(body: unknown, status: number): string {
  if (typeof body === "object" && body !== null && "error" in body) {
    const err = (body as { error?: unknown }).error;
    if (typeof err === "string" && err.trim().length > 0) {
      return `HTTP ${status}: ${err}`;
    }
    if (
      typeof err === "object" &&
      err !== null &&
      "message" in err &&
      typeof (err as { message?: unknown }).message === "string"
    ) {
      return `HTTP ${status}: ${(err as { message: string }).message}`;
    }
  }
  return `HTTP ${status}`;
}

async function parseCliJsonResponse(
  res: {
    readonly ok: boolean;
    readonly status: number;
    json(): Promise<unknown>;
    text?(): Promise<string>;
  },
  providerLabel: string,
): Promise<unknown> {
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
    throw new Error(`${providerLabel} ${detail}`);
  }
  if (body === null) {
    throw new Error(
      `${providerLabel} returned invalid or empty JSON (HTTP ${res.status}).`,
    );
  }
  return body;
}

export function createCliProviderBundle(
  options: CliRuntimeOptions,
  fetchImpl?: FetchLike,
): CliProviderBundle {
  const doFetch = fetchImpl ?? defaultFetch();

  if (options.provider === "mock") {
    const clock = new ManualClock(Date.now());
    const provider = new MockProviderAdapter({
      modelId: options.modelId,
      cacheTTLMs: 5 * 60 * 1_000,
    });
    const responder: CliModelResponder<MockWireRequest> = {
      async respond(wire, userMessage) {
        const pinCount = wire.workingMaterial.filter(
          (e) => e.kind === "in_place_pin",
        ).length;
        return `[mock] Received "${userMessage}" (prefix=${wire.prefixFingerprint.slice(0, 8)}, workingEntries=${wire.workingMaterial.length}, inPlacePins=${pinCount}).`;
      },
    };
    return {
      providerName: "mock",
      modelId: options.modelId,
      label:
        "mock mode — try /plan, /pin, /sleep 10, /close, /compact, /inspect",
      provider: provider as ProviderAdapter<unknown>,
      summarizer: new DeterministicSummarizer(),
      responder: responder as CliModelResponder<unknown>,
      clock,
    };
  }

  if (options.provider === "anthropic") {
    const apiKey = options.apiKey ?? "";
    const baseUrl = options.baseUrl ?? "https://api.anthropic.com";
    const provider = new AnthropicMessagesAdapter({
      modelId: options.modelId,
      maxTokens: 512,
    });
    const summarizer = createAnthropicSummarizer({
      apiKey,
      modelId: options.modelId,
      baseUrl,
      fetch: doFetch,
    });
    const responder: CliModelResponder<AnthropicMessagesRequest> = {
      async respond(wire): Promise<CliResponderReply> {
        const res = await doFetch(`${baseUrl}/v1/messages`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-api-key": apiKey,
            "anthropic-version": "2023-06-01",
          },
          body: JSON.stringify(wire),
        });
        const body = (await parseCliJsonResponse(
          res,
          "Anthropic",
        )) as AnthropicMessagesResponse;
        const parsed = parseAnthropicResponse(body, {
          turnId: asTurnId("cli-resp"),
          timestamp: Date.now(),
        });
        return {
          text: parsed.textBlocks.map((b) => b.text).join("\n"),
          ...(parsed.usage !== null ? { usage: parsed.usage } : {}),
        };
      },
    };
    return {
      providerName: "anthropic",
      modelId: options.modelId,
      label: `live Anthropic (${options.modelId}${options.baseUrl ? ` @ ${baseUrl}` : ""})`,
      provider: provider as ProviderAdapter<unknown>,
      summarizer,
      responder: responder as CliModelResponder<unknown>,
    };
  }

  if (options.provider === "openai") {
    const apiKey = options.apiKey ?? "";
    const baseUrl = options.baseUrl ?? "https://api.openai.com/v1";
    const provider = new OpenAIResponsesAdapter({
      modelId: options.modelId,
      maxOutputTokens: 512,
      promptCacheKey: `cairn-cli-${options.sessionName}`,
    });
    const summarizer = createOpenAIResponsesSummarizer({
      apiKey,
      modelId: options.modelId,
      baseUrl,
      fetch: doFetch,
    });
    const responder: CliModelResponder<OpenAIResponsesRequest> = {
      async respond(wire): Promise<CliResponderReply> {
        const res = await doFetch(`${baseUrl}/responses`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify(wire),
        });
        const body = (await parseCliJsonResponse(
          res,
          "OpenAI Responses",
        )) as OpenAIResponsesResponse;
        const parsed = parseOpenAIResponsesResponse(body, {
          turnId: asTurnId("cli-resp"),
          timestamp: Date.now(),
        });
        return {
          text: parsed.textBlocks.map((b) => b.text).join("\n"),
          ...(parsed.usage !== null ? { usage: parsed.usage } : {}),
        };
      },
    };
    return {
      providerName: "openai",
      modelId: options.modelId,
      label: `live OpenAI Responses (${options.modelId}${options.baseUrl ? ` @ ${baseUrl}` : ""})`,
      provider: provider as ProviderAdapter<unknown>,
      summarizer,
      responder: responder as CliModelResponder<unknown>,
    };
  }

  if (options.provider === "openai-chat") {
    const baseUrl = options.baseUrl ?? "https://api.openai.com/v1";
    const provider = new OpenAIChatCompletionsAdapter({
      modelId: options.modelId,
      maxTokens: 512,
      ...(options.baseUrl !== undefined
        ? { maxTokensParameter: "max_tokens" as const }
        : {}),
    });
    const summarizer = createOpenAIChatSummarizer({
      ...(options.apiKey !== undefined ? { apiKey: options.apiKey } : {}),
      modelId: options.modelId,
      baseUrl,
      // OpenAI itself takes max_completion_tokens (required by reasoning models); a custom
      // --base-url may be a local server that only knows the older max_tokens.
      ...(options.baseUrl !== undefined
        ? { maxTokensParameter: "max_tokens" as const }
        : {}),
      fetch: doFetch,
    });
    const responder: CliModelResponder<OpenAIChatCompletionsRequest> = {
      async respond(wire): Promise<CliResponderReply> {
        const headers: Record<string, string> = {
          "content-type": "application/json",
        };
        if (options.apiKey !== undefined && options.apiKey.length > 0) {
          headers.authorization = `Bearer ${options.apiKey}`;
        }
        const res = await doFetch(`${baseUrl}/chat/completions`, {
          method: "POST",
          headers,
          body: JSON.stringify(wire),
        });
        const body = (await parseCliJsonResponse(
          res,
          "OpenAI Chat",
        )) as OpenAIChatCompletionsResponse;
        const parsed = parseOpenAIChatResponse(body, {
          turnId: asTurnId("cli-resp"),
          timestamp: Date.now(),
        });
        return {
          text: parsed.textBlocks.map((b) => b.text).join("\n"),
          ...(parsed.usage !== null ? { usage: parsed.usage } : {}),
        };
      },
    };
    return {
      providerName: "openai-chat",
      modelId: options.modelId,
      label: `live OpenAI Chat (${options.modelId}${options.baseUrl ? ` @ ${baseUrl}` : ""})`,
      provider: provider as ProviderAdapter<unknown>,
      summarizer,
      responder: responder as CliModelResponder<unknown>,
    };
  }

  // Gemini GenerateContent
  const apiKey = options.apiKey ?? "";
  const baseUrl =
    options.baseUrl ?? "https://generativelanguage.googleapis.com";
  const provider = new GeminiGenerateContentAdapter({
    modelId: options.modelId,
    maxOutputTokens: 512,
  });
  const summarizer = createGeminiSummarizer({
    apiKey,
    modelId: options.modelId,
    baseUrl,
    fetch: doFetch,
  });
  const responder: CliModelResponder<GeminiGenerateContentRequest> = {
    async respond(wire): Promise<CliResponderReply> {
      const encodedModel = encodeURIComponent(options.modelId);
      const { model: _model, ...payload } = wire;
      const res = await doFetch(
        `${baseUrl}/v1beta/models/${encodedModel}:generateContent`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-goog-api-key": apiKey,
          },
          body: JSON.stringify(payload),
        },
      );
      const body = (await parseCliJsonResponse(
        res,
        "Gemini",
      )) as GeminiGenerateContentResponse;
      const parsed = parseGeminiResponse(body, {
        turnId: asTurnId("cli-resp"),
        timestamp: Date.now(),
      });
      return {
        text: parsed.textBlocks.map((b) => b.text).join("\n"),
        ...(parsed.usage !== null ? { usage: parsed.usage } : {}),
      };
    },
  };
  return {
    providerName: "gemini",
    modelId: options.modelId,
    label: `live Gemini (${options.modelId}${options.baseUrl ? ` @ ${baseUrl}` : ""})`,
    provider: provider as ProviderAdapter<unknown>,
    summarizer,
    responder: responder as CliModelResponder<unknown>,
  };
}
