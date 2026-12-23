import { describe, expect, test } from "bun:test";
import {
  AnthropicMessagesAdapter,
  parseAnthropicResponse,
} from "../../src/adapters/anthropic/index.js";
import {
  GeminiGenerateContentAdapter,
  parseGeminiResponse,
} from "../../src/adapters/gemini/index.js";
import {
  DeterministicSummarizer,
  InMemorySessionStore,
  ManualClock,
} from "../../src/adapters/memory/index.js";
import {
  OpenAIResponsesAdapter,
  parseOpenAIResponsesResponse,
} from "../../src/adapters/openai/index.js";
import {
  OpenAIChatCompletionsAdapter,
  parseOpenAIChatResponse,
} from "../../src/adapters/openai-chat/index.js";
import {
  asSessionId,
  asToolCallId,
  asTurnId,
  ContextSession,
  type HarnessHeader,
} from "../../src/core/index.js";

describe("wire adapter pure parseResponse helpers", () => {
  test("Anthropic: parses text replies, tool_use + toToolExchange, and cache usage telemetry", () => {
    const adapter = new AnthropicMessagesAdapter({
      modelId: "claude-sonnet-5-5",
    });

    const textReply = adapter.parseResponse(
      {
        model: "claude-sonnet-5-5",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "All tests pass." }],
        usage: {
          input_tokens: 341,
          output_tokens: 28,
          cache_read_input_tokens: 5_055,
          cache_creation_input_tokens: 0,
        },
      },
      { turnId: asTurnId("a-1"), timestamp: 1_000 },
    );

    expect(textReply.assistantTurn).toEqual({
      kind: "assistant_turn",
      turnId: asTurnId("a-1"),
      content: [{ kind: "text", text: "All tests pass." }],
      timestamp: 1_000,
    });
    expect(textReply.toolUses).toHaveLength(0);
    expect(textReply.stopReason).toBe("end_turn");
    // inputTokens is every prompt token: 341 uncached + 5,055 read + 0 written (R3-09).
    expect(textReply.usage).toEqual({
      inputTokens: 5_396,
      outputTokens: 28,
      cacheReadTokens: 5_055,
      cacheWriteTokens: 0,
      modelId: "claude-sonnet-5-5",
    });

    const toolReply = parseAnthropicResponse(
      {
        stop_reason: "tool_use",
        content: [
          { type: "text", text: "Reading config." },
          {
            type: "tool_use",
            id: "toolu_123",
            name: "read_file",
            input: { path: "package.json" },
          },
        ],
      },
      { turnId: asTurnId("a-2"), timestamp: 2_000 },
    );
    expect(toolReply.assistantTurn).toBeNull();
    expect(toolReply.toolUses).toHaveLength(1);
    const exchange = toolReply.toToolExchange([
      {
        kind: "tool_result",
        toolCallId: asToolCallId("toolu_123"),
        content: '{"name":"demo"}',
      },
    ]);
    expect(exchange.kind).toBe("tool_exchange");
    expect(exchange.assistantPreamble).toEqual([
      { kind: "text", text: "Reading config." },
    ]);
    expect(exchange.toolUses[0]?.name).toBe("read_file");
  });

  test("OpenAI Responses: parses message output, output_text fallback, function_call JSON, and cached_tokens", () => {
    const adapter = new OpenAIResponsesAdapter({ modelId: "gpt-4o-mini" });

    const parsed = adapter.parseResponse(
      {
        model: "gpt-4o-mini",
        status: "completed",
        output: [
          {
            type: "message",
            content: [{ type: "output_text", text: "Checking file." }],
          },
          {
            type: "function_call",
            call_id: "call_abc",
            name: "read_file",
            arguments: '{"path":"src/index.ts"}',
          },
        ],
        usage: {
          input_tokens: 4_804,
          output_tokens: 15,
          input_tokens_details: { cached_tokens: 4_096 },
        },
      },
      { turnId: asTurnId("o-1"), timestamp: 3_000 },
    );

    expect(parsed.assistantTurn).toBeNull();
    expect(parsed.toolUses[0]).toEqual({
      kind: "tool_use",
      toolCallId: asToolCallId("call_abc"),
      name: "read_file",
      input: { path: "src/index.ts" },
    });
    expect(parsed.usage).toEqual({
      inputTokens: 4_804,
      outputTokens: 15,
      cacheReadTokens: 4_096,
      modelId: "gpt-4o-mini",
    });

    const fallback = parseOpenAIResponsesResponse(
      { output_text: "Fallback text" },
      { turnId: asTurnId("o-2"), timestamp: 3_100 },
    );
    expect(fallback.assistantTurn?.content[0]?.text).toBe("Fallback text");
  });

  test("OpenAI Chat Completions: parses text, tool_calls, malformed args fallback, and cached prompt tokens", () => {
    const adapter = new OpenAIChatCompletionsAdapter({
      modelId: "gpt-4o-mini",
    });

    const parsed = adapter.parseResponse(
      {
        model: "gpt-4o-mini",
        choices: [
          {
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "call_chat_1",
                  type: "function",
                  function: {
                    name: "run_cmd",
                    arguments: "{not-valid-json",
                  },
                },
              ],
            },
          },
        ],
        usage: {
          prompt_tokens: 4_200,
          completion_tokens: 20,
          prompt_tokens_details: { cached_tokens: 3_968 },
        },
      },
      { turnId: asTurnId("c-1"), timestamp: 4_000 },
    );

    expect(parsed.assistantTurn).toBeNull();
    expect(parsed.toolUses[0]?.input).toEqual({ raw: "{not-valid-json" });
    expect(parsed.usage?.cacheReadTokens).toBe(3_968);

    const textOnly = parseOpenAIChatResponse(
      {
        choices: [
          {
            finish_reason: "stop",
            message: { role: "assistant", content: "Done." },
          },
        ],
      },
      { turnId: asTurnId("c-2"), timestamp: 4_100 },
    );
    expect(textOnly.assistantTurn?.content[0]?.text).toBe("Done.");
  });

  test("Gemini: preserves thoughtSignature in providerMetadata, excludes thought parts, and round-trips through serialize()", async () => {
    const adapter = new GeminiGenerateContentAdapter({
      modelId: "gemini-3.5-flash-lite",
    });

    const parsed = parseGeminiResponse(
      {
        modelVersion: "gemini-3.5-flash-lite",
        candidates: [
          {
            finishReason: "STOP",
            content: {
              role: "model",
              parts: [
                { text: "internal hidden chain of thought", thought: true },
                { text: "Let me read auth.ts." },
                {
                  functionCall: {
                    id: "gem-call-1",
                    name: "read_file",
                    args: { path: "src/auth.ts" },
                  },
                  thoughtSignature: "opaque-sig-xyz-789",
                },
              ],
            },
          },
        ],
        usageMetadata: {
          promptTokenCount: 4_375,
          candidatesTokenCount: 18,
          cachedContentTokenCount: 2_142,
        },
      },
      { turnId: asTurnId("g-1"), timestamp: 5_000 },
    );

    expect(parsed.textBlocks).toEqual([
      { kind: "text", text: "Let me read auth.ts." },
    ]);
    expect(parsed.toolUses).toHaveLength(1);
    expect(parsed.toolUses[0]?.providerMetadata).toEqual({
      thoughtSignature: "opaque-sig-xyz-789",
    });
    expect(parsed.usage).toEqual({
      inputTokens: 4_375,
      outputTokens: 18,
      cacheReadTokens: 2_142,
      modelId: "gemini-3.5-flash-lite",
    });

    // End-to-end round-trip through ContextSession + GeminiGenerateContentAdapter.serialize()
    const session = await ContextSession.open({
      sessionId: asSessionId("gem-roundtrip"),
      store: new InMemorySessionStore(),
      provider: adapter,
      summarizer: new DeterministicSummarizer(),
      clock: new ManualClock(5_000),
    });
    await session.recordTurn(
      parsed.toToolExchange([
        {
          kind: "tool_result",
          toolCallId: asToolCallId("gem-call-1"),
          content: "export const ok = true;",
        },
      ]),
    );
    const header: HarnessHeader = { systemPrompt: "Verify round-trip." };
    const req = await session.prepareRequest(header, [
      { kind: "text", text: "Continue." },
    ]);
    expect(req.status).toBe("ready");
    if (req.status === "ready") {
      expect(adapter.validateWireRequest(req.serialized)).toEqual([]);
      const serialized = JSON.stringify(req.serialized);
      expect(serialized).toContain("opaque-sig-xyz-789");
    }
  });
});

describe("R3-09: UsageTelemetry means the same thing in every adapter", () => {
  // One request: 1,000 prompt tokens (600 read from cache, 100 written to it) and 50
  // output tokens, 30 of them thinking/reasoning, as each vendor reports it.
  const opts = { turnId: asTurnId("u-1"), timestamp: 1 };

  test("inputTokens counts every prompt token; outputTokens includes thinking", () => {
    const anthropic = parseAnthropicResponse(
      {
        usage: {
          input_tokens: 300,
          cache_read_input_tokens: 600,
          cache_creation_input_tokens: 100,
          output_tokens: 50,
        },
      },
      opts,
    ).usage;
    const openai = parseOpenAIResponsesResponse(
      {
        usage: {
          input_tokens: 1_000,
          input_tokens_details: { cached_tokens: 600 },
          output_tokens: 50,
        },
      },
      opts,
    ).usage;
    const openaiChat = parseOpenAIChatResponse(
      {
        usage: {
          prompt_tokens: 1_000,
          prompt_tokens_details: { cached_tokens: 600 },
          completion_tokens: 50,
        },
      },
      opts,
    ).usage;
    const gemini = parseGeminiResponse(
      {
        usageMetadata: {
          promptTokenCount: 1_000,
          cachedContentTokenCount: 600,
          candidatesTokenCount: 20,
          thoughtsTokenCount: 30,
        },
      },
      opts,
    ).usage;

    for (const usage of [anthropic, openai, openaiChat, gemini]) {
      expect(usage?.inputTokens).toBe(1_000);
      expect(usage?.outputTokens).toBe(50);
      expect(usage?.cacheReadTokens).toBe(600);
    }
    expect(anthropic?.cacheWriteTokens).toBe(100);
  });

  test("Gemini tool-use prompt tokens are prompt tokens too", () => {
    const usage = parseGeminiResponse(
      {
        usageMetadata: {
          promptTokenCount: 900,
          toolUsePromptTokenCount: 100,
          candidatesTokenCount: 50,
        },
      },
      opts,
    ).usage;
    expect(usage).toEqual({ inputTokens: 1_000, outputTokens: 50 });
  });
});
