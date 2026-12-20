# Host SDK Integration Examples

`@sayedhfatimi/cairn` ships with **zero runtime dependencies**. The runnable helpers in this directory show how to wire `ContextSession` directly into the three most common TypeScript agent SDKs — with streaming delta capture, multi-step atomic tool execution, real prompt-cache usage telemetry, and optional `SessionStore` snapshot checkpoints:

- [anthropic-sdk.ts](anthropic-sdk.ts) — Official `@anthropic-ai/sdk` (`client.messages.stream` / `client.messages.create`) + `AnthropicMessagesAdapter` + `parseAnthropicResponse`
- [openai-sdk.ts](openai-sdk.ts) — Official `openai` SDK (`client.responses.create` with `stream: true | false`) + `OpenAIResponsesAdapter` (`promptCacheKey`) + `parseOpenAIResponsesResponse`
- [vercel-ai-sdk.ts](vercel-ai-sdk.ts) — Vercel AI SDK (`ai` `streamText` / `generateText`) + `VercelAiProjectionAdapter`

> **Note on `strict: true` TypeScript:** Because `cairn` wire types use `readonly` arrays while official SDK parameter types expect mutable arrays, pass `client as unknown as AnthropicSdkClientLike` (or `OpenAISdkClientLike`) or a one-line wrapper around `create`/`stream` if your `tsconfig.json` enables `strictFunctionTypes`.

## 1. Official `@anthropic-ai/sdk`

```ts
import Anthropic from "@anthropic-ai/sdk";
import { AnthropicMessagesAdapter } from "@sayedhfatimi/cairn/adapters/anthropic";
import { JsonlSessionStore } from "@sayedhfatimi/cairn/adapters/jsonl";
import { createAnthropicSummarizer } from "@sayedhfatimi/cairn/adapters/summarizers";
import { asSessionId, ContextSession } from "@sayedhfatimi/cairn/core";
import { runAnthropicSdkTurn } from "./anthropic-sdk.js";

const client = new Anthropic();
const session = await ContextSession.open({
  sessionId: asSessionId("ant-agent"),
  store: new JsonlSessionStore({ directory: "./.cairn-sessions" }),
  provider: new AnthropicMessagesAdapter({
    modelId: "claude-sonnet-5-5",
    maxTokens: 4_096,
  }),
  summarizer: createAnthropicSummarizer({
    apiKey: process.env.ANTHROPIC_API_KEY ?? "",
    modelId: "claude-sonnet-5-5",
  }),
  snapshotIntervalEvents: 50,
});

const out = await runAnthropicSdkTurn({
  client,
  session,
  header: { systemPrompt: "You are a concise coding assistant." },
  userMessage: "Inspect src/auth.ts and verify JWT signing.",
  onTextDelta: (delta) => process.stdout.write(delta),
  executeTool: async (toolUse) => `Result for ${toolUse.name}`,
});
```

## 2. Official `openai` SDK (Responses API)

```ts
import OpenAI from "openai";
import { JsonlSessionStore } from "@sayedhfatimi/cairn/adapters/jsonl";
import { OpenAIResponsesAdapter } from "@sayedhfatimi/cairn/adapters/openai";
import { createOpenAIResponsesSummarizer } from "@sayedhfatimi/cairn/adapters/summarizers";
import { asSessionId, ContextSession } from "@sayedhfatimi/cairn/core";
import { runOpenAISdkTurn } from "./openai-sdk.js";

const client = new OpenAI();
const session = await ContextSession.open({
  sessionId: asSessionId("oai-agent"),
  store: new JsonlSessionStore({ directory: "./.cairn-sessions" }),
  provider: new OpenAIResponsesAdapter({
    modelId: "gpt-4o-mini",
    maxOutputTokens: 2_048,
    promptCacheKey: "my-agent-oai-v1",
  }),
  summarizer: createOpenAIResponsesSummarizer({
    apiKey: process.env.OPENAI_API_KEY ?? "",
    modelId: "gpt-4o-mini",
  }),
  snapshotIntervalEvents: 50,
});

const out = await runOpenAISdkTurn({
  client,
  session,
  header: { systemPrompt: "You are a concise coding assistant." },
  userMessage: "Inspect src/auth.ts and verify JWT signing.",
  stream: true,
  onTextDelta: (delta) => process.stdout.write(delta),
  executeTool: async (toolUse) => `Result for ${toolUse.name}`,
});
```

## 3. Vercel AI SDK (`ai`)

`VercelAiProjectionAdapter` emits AI SDK v4 `CoreMessage` shapes (`args`/`result`), while `runVercelAiSdkTurn` reads both v4 (`args`/`result`, `maxSteps`) and v5 (`input`/`output`, `stopWhen`, `inputTokens`/`outputTokens`/`cachedInputTokens`) step and usage payloads.

```ts
import { anthropic } from "@ai-sdk/anthropic";
import { generateText, streamText } from "ai";
import { JsonlSessionStore } from "@sayedhfatimi/cairn/adapters/jsonl";
import { DeterministicSummarizer } from "@sayedhfatimi/cairn/adapters/memory";
import { asSessionId, ContextSession } from "@sayedhfatimi/cairn/core";
import {
  runVercelAiSdkTurn,
  VercelAiProjectionAdapter,
} from "./vercel-ai-sdk.js";

const session = await ContextSession.open({
  sessionId: asSessionId("vercel-ai-agent"),
  store: new JsonlSessionStore({ directory: "./.cairn-sessions" }),
  provider: new VercelAiProjectionAdapter({ modelId: "claude-sonnet-5-5" }),
  summarizer: new DeterministicSummarizer(),
});

const out = await runVercelAiSdkTurn({
  sdk: { generateText, streamText },
  model: anthropic("claude-sonnet-5-5"),
  session,
  header: { systemPrompt: "You are a concise coding assistant." },
  userMessage: "Summarize the active plan.",
  onTextDelta: (delta) => process.stdout.write(delta),
});
```
