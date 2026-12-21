import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  AnthropicMessagesAdapter,
  parseAnthropicResponse,
} from "../../src/adapters/anthropic/index.js";
import {
  GeminiGenerateContentAdapter,
  parseGeminiResponse,
} from "../../src/adapters/gemini/index.js";
import { MockProviderAdapter } from "../../src/adapters/memory/index.js";
import {
  OpenAIResponsesAdapter,
  parseOpenAIResponsesResponse,
} from "../../src/adapters/openai/index.js";
import {
  OpenAIChatCompletionsAdapter,
  parseOpenAIChatResponse,
} from "../../src/adapters/openai-chat/index.js";
import {
  asCompactionId,
  asToolCallId,
  asTurnId,
  CAIRN_SCHEMA_VERSION,
  type RequestProjection,
} from "../../src/core/index.js";

/**
 * Characterisation tests for the wire adapters' edge paths the golden `serialize()`
 * fixtures do not reach: role coalescing (incl. Anthropic's tool_result reordering),
 * empty-text filtering, empty Zone 3 sections, Gemini thoughtSignature fallbacks, the
 * exact `validateWireRequest` error lists, inbound parser edge cases and the default
 * token estimate. The expected values were produced by the base code (cairn 0.9.0,
 * `54a93c4`) and must stay identical across refactors.
 */
const EXPECTED = JSON.parse(
  readFileSync(
    join(import.meta.dir, "__fixtures__", "wire-characterisation.json"),
    "utf8",
  ),
) as Record<string, unknown>;

const tc = (id: string) => asToolCallId(id);

const EDGE_PROJECTION: RequestProjection = {
  schemaVersion: CAIRN_SCHEMA_VERSION,
  zone1Header: {
    systemPrompt: "Edge prompt.",
    standingRules: [],
    toolDefinitions: [],
  },
  zone2LivingPlan: { revision: 2, content: "Plan" },
  zone3Survivors: { activePins: [], activeLessons: [], taskStubs: [] },
  primaryCacheBreakpoint: { afterZone: 1 },
  zone4WorkingMaterial: [
    {
      kind: "turn_group",
      turnId: asTurnId("e-1"),
      turnGroup: {
        kind: "user_turn",
        turnId: asTurnId("e-1"),
        content: [{ kind: "text", text: "Question" }],
        timestamp: 1,
      },
    },
    {
      // No tool uses and no preamble: results coalesce into the preceding user message.
      kind: "turn_group",
      turnId: asTurnId("e-2"),
      turnGroup: {
        kind: "tool_exchange",
        turnId: asTurnId("e-2"),
        toolUses: [],
        toolResults: [
          {
            kind: "tool_result",
            toolCallId: tc("e-r1"),
            content: "late result",
            isError: true,
          },
        ],
        timestamp: 2,
      },
    },
    {
      kind: "pending_input",
      content: [
        { kind: "text", text: "" },
        { kind: "text", text: "after" },
      ],
    },
    {
      kind: "turn_group",
      turnId: asTurnId("e-3"),
      turnGroup: {
        kind: "assistant_turn",
        turnId: asTurnId("e-3"),
        content: [{ kind: "text", text: "" }],
        timestamp: 3,
      },
    },
    {
      kind: "turn_group",
      turnId: asTurnId("e-4"),
      turnGroup: {
        kind: "tool_exchange",
        turnId: asTurnId("e-4"),
        assistantPreamble: [
          { kind: "text", text: "" },
          { kind: "text", text: "pre" },
        ],
        toolUses: [
          {
            kind: "tool_use",
            toolCallId: tc("e-u1"),
            name: "first",
            input: [1, 2],
          },
          {
            kind: "tool_use",
            toolCallId: tc("e-u2"),
            name: "second",
            input: null,
            providerMetadata: { thoughtSignature: "sig-2" },
          },
          {
            kind: "tool_use",
            toolCallId: tc("e-u3"),
            name: "third",
            input: { a: 1 },
            providerMetadata: { thoughtSignature: "" },
          },
        ],
        toolResults: [
          { kind: "tool_result", toolCallId: tc("e-u1"), content: "one" },
          { kind: "tool_result", toolCallId: tc("e-u3"), content: "three" },
        ],
        timestamp: 4,
      },
    },
    {
      kind: "compaction_summary",
      compactionId: asCompactionId("e-c1"),
      summaryText: "summary",
      provenanceTurnIds: [asTurnId("e-1")],
      epistemicStatus: "derived",
    },
    {
      kind: "turn_group",
      turnId: asTurnId("e-5"),
      turnGroup: {
        kind: "tool_exchange",
        turnId: asTurnId("e-5"),
        toolUses: [
          {
            kind: "tool_use",
            toolCallId: tc("e-u4"),
            name: "fourth",
            input: 7,
          },
          {
            kind: "tool_use",
            toolCallId: tc("e-u5"),
            name: "fifth",
            input: undefined,
          },
        ],
        toolResults: [
          { kind: "tool_result", toolCallId: tc("e-u4"), content: "four" },
        ],
        timestamp: 5,
      },
    },
  ],
  prefixFingerprint: "sha256:edge",
};

function serializeAll(): Record<string, unknown> {
  return {
    anthropic: new AnthropicMessagesAdapter({
      modelId: "claude-sonnet-4-5",
    }).serialize(EDGE_PROJECTION),
    openai: new OpenAIResponsesAdapter({ modelId: "gpt-5" }).serialize(
      EDGE_PROJECTION,
    ),
    openaiChat: new OpenAIChatCompletionsAdapter({
      modelId: "gpt-4o",
    }).serialize(EDGE_PROJECTION),
    gemini: new GeminiGenerateContentAdapter({
      modelId: "gemini-3-pro",
    }).serialize(EDGE_PROJECTION),
    geminiNoFallback: new GeminiGenerateContentAdapter({
      modelId: "gemini-2.0-flash",
      defaultThoughtSignature: false,
    }).serialize(EDGE_PROJECTION),
    geminiCustomFallback: new GeminiGenerateContentAdapter({
      modelId: "gemini-3-pro",
      defaultThoughtSignature: "custom-sig",
    }).serialize({
      ...EDGE_PROJECTION,
      zone4WorkingMaterial: EDGE_PROJECTION.zone4WorkingMaterial.slice(-1),
    }),
  };
}

function validateAll(): Record<string, unknown> {
  const anthropic = new AnthropicMessagesAdapter({ modelId: "m" });
  const openai = new OpenAIResponsesAdapter({ modelId: "m" });
  const chat = new OpenAIChatCompletionsAdapter({ modelId: "m" });
  const gemini = new GeminiGenerateContentAdapter({ modelId: "m" });
  return {
    anthropic: anthropic.validateWireRequest({
      model: "m",
      max_tokens: 1,
      system: [],
      messages: [
        {
          role: "assistant",
          content: [
            { type: "tool_use", id: "a1", name: "x", input: {} },
            { type: "tool_use", id: "a1", name: "x", input: {} },
            { type: "tool_use", id: "a2", name: "y", input: {} },
          ],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "a1", content: "r" },
            { type: "text", text: "t" },
            { type: "tool_result", tool_use_id: "a3", content: "r" },
            { type: "tool_result", tool_use_id: "a3", content: "r" },
          ],
        },
        { role: "user", content: [{ type: "text", text: "again" }] },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "z9", content: "r" }],
        },
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "b1", name: "x", input: {} }],
        },
        { role: "assistant", content: [{ type: "text", text: "no result" }] },
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "c1", name: "x", input: {} }],
        },
      ],
    }),
    anthropicValid: anthropic.validateWireRequest({
      model: "m",
      max_tokens: 1,
      system: [],
      messages: [],
    }),
    openai: openai.validateWireRequest({
      model: "m",
      instructions: "",
      input: [
        { type: "function_call_output", call_id: "o0", output: "x" },
        { type: "function_call", call_id: "o1", name: "n", arguments: "{}" },
        { type: "function_call", call_id: "o1", name: "n", arguments: "{}" },
        { type: "function_call", call_id: "o2", name: "n", arguments: "{}" },
        { type: "function_call_output", call_id: "o1", output: "x" },
        { type: "function_call_output", call_id: "o1", output: "x" },
      ],
    }),
    openaiChat: chat.validateWireRequest({
      model: "m",
      messages: [
        { role: "tool", tool_call_id: "t0", content: "x" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "t1",
              type: "function",
              function: { name: "n", arguments: "{}" },
            },
            {
              id: "t1",
              type: "function",
              function: { name: "n", arguments: "{}" },
            },
            {
              id: "t2",
              type: "function",
              function: { name: "n", arguments: "{}" },
            },
          ],
        },
        { role: "tool", tool_call_id: "t1", content: "x" },
        { role: "user", content: "interrupt" },
        {
          role: "assistant",
          content: "c",
          tool_calls: [
            {
              id: "t3",
              type: "function",
              function: { name: "n", arguments: "{}" },
            },
          ],
        },
      ],
    }),
    gemini: gemini.validateWireRequest({
      model: "m",
      systemInstruction: { parts: [] },
      contents: [
        {
          role: "user",
          parts: [
            {
              functionResponse: {
                id: "g0",
                name: "n",
                response: { output: "x" },
              },
            },
          ],
        },
        {
          role: "model",
          parts: [
            { functionCall: { id: "g1", name: "a", args: {} } },
            { functionCall: { id: "g2", name: "b", args: {} } },
          ],
        },
        {
          role: "user",
          parts: [
            {
              functionResponse: {
                id: "g1",
                name: "wrong",
                response: { output: "x" },
              },
            },
            {
              functionResponse: {
                id: "g9",
                name: "c",
                response: { output: "x" },
              },
            },
          ],
        },
        {
          role: "model",
          parts: [{ functionCall: { id: "g3", name: "a", args: {} } }],
        },
      ],
    }),
  };
}

function parseAll(): Record<string, unknown> {
  const opts = { turnId: asTurnId("p-1"), timestamp: 42 };
  return {
    anthropicNullUsage: parseAnthropicResponse(
      {
        content: [
          { type: "text", text: "" },
          { type: "text", text: "hi" },
          { type: "tool_use", id: " ", name: "x" },
          { type: "tool_use", id: "u1", name: "x" },
          { type: "tool_use", id: "u2", name: "y", input: null },
          { type: "image", source: {} },
        ],
        usage: null,
        stop_reason: null,
      },
      opts,
    ),
    anthropicUsage: parseAnthropicResponse(
      {
        model: "",
        stop_reason: "end_turn",
        usage: {
          cache_read_input_tokens: Number.NaN,
          cache_creation_input_tokens: 5,
        },
      },
      opts,
    ),
    openai: parseOpenAIResponsesResponse(
      {
        model: "gpt-x",
        status: "completed",
        output_text: "fallback",
        output: [
          { type: "message", content: [{ type: "refusal", text: "no" }] },
          { type: "function_call", id: "fc-id", name: "a", arguments: "  " },
          { type: "function_call", call_id: "c2", name: "b", arguments: "{x" },
          {
            type: "function_call",
            call_id: "c3",
            name: "c",
            arguments: { k: 1 },
          },
          { type: "function_call", call_id: "c4", name: " " },
          { type: "function_call", call_id: "c5", name: "d" },
        ],
        usage: {
          input_tokens: 3,
          input_tokens_details: { cached_tokens: Number.POSITIVE_INFINITY },
        },
      },
      opts,
    ),
    openaiChat: parseOpenAIChatResponse(
      {
        model: null,
        choices: [
          {
            finish_reason: "tool_calls",
            message: {
              content: [
                { type: "text", text: "a" },
                { type: "image" },
                { type: "text", text: "" },
              ],
              tool_calls: [
                { function: { name: "n1", arguments: "[1]" } },
                { id: "k2", function: { name: "" } },
                { id: "k3", function: { name: "n3" } },
              ],
            },
          },
        ],
        usage: { prompt_tokens_details: null },
      },
      opts,
    ),
    gemini: parseGeminiResponse(
      {
        modelVersion: "gemini-x",
        candidates: [
          {
            finishReason: "STOP",
            content: {
              parts: [
                { text: "thinking", thought: true },
                { text: "answer" },
                { functionCall: { name: "f1" }, thoughtSignature: "" },
                {
                  functionCall: { id: " ", name: "f2", args: { a: 1 } },
                  thoughtSignature: "s2",
                },
                { functionCall: { id: "g3", name: " " } },
              ],
            },
          },
        ],
        usageMetadata: { cachedContentTokenCount: null },
      },
      opts,
    ),
  };
}

function countAll(): Record<string, unknown> {
  const texts = ["", "a", "abcd", "abcde", "x".repeat(401)];
  const adapters = {
    anthropic: new AnthropicMessagesAdapter({ modelId: "m" }),
    openai: new OpenAIResponsesAdapter({ modelId: "m" }),
    openaiChat: new OpenAIChatCompletionsAdapter({ modelId: "m" }),
    gemini: new GeminiGenerateContentAdapter({ modelId: "m" }),
    mock: new MockProviderAdapter(),
  };
  const out: Record<string, unknown> = {};
  for (const [name, adapter] of Object.entries(adapters)) {
    out[name] = {
      counts: texts.map((t) => adapter.countTokens(t)),
      capabilities: adapter.capabilities,
    };
  }
  out.mockCountCalls = adapters.mock.countCalls;
  return out;
}

function exact(value: unknown): string {
  return JSON.stringify(value, (_key, v) =>
    v === undefined ? "__undefined__" : v,
  );
}

describe("wire adapter characterisation (refactor pass 1, ADP-01…10 guard)", () => {
  test("serialize() edge paths", () => {
    expect(exact(serializeAll())).toBe(exact(EXPECTED.serialize));
  });

  test("validateWireRequest() exact error lists", () => {
    expect(exact(validateAll())).toBe(exact(EXPECTED.validate));
  });

  test("inbound parsers on edge inputs", () => {
    expect(exact(parseAll())).toBe(exact(EXPECTED.parse));
  });

  test("default token estimate and capability defaults", () => {
    expect(exact(countAll())).toBe(exact(EXPECTED.count));
  });
});
