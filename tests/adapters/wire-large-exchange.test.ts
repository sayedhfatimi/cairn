import { describe, expect, test } from "bun:test";
import { OpenAIResponsesAdapter } from "../../src/adapters/openai/index.js";
import { OpenAIChatCompletionsAdapter } from "../../src/adapters/openai-chat/index.js";
import {
  asTurnId,
  CAIRN_SCHEMA_VERSION,
  type RequestProjection,
  type ToolCallId,
  type ToolResultBlock,
  type ToolUseBlock,
} from "../../src/core/index.js";

/**
 * Characterisation: a single tool exchange far larger than the engine's argument limit
 * (Bun/JSC throws on a spread of ~700k elements, Node on ~130k) still serializes. The
 * OpenAI adapters push one item at a time; spreading the exchange into `push(...)` would
 * throw `RangeError: Maximum call stack size exceeded`.
 */
const N = 1_000_000;

function hugeExchange(): RequestProjection {
  const toolUses: ToolUseBlock[] = [];
  const toolResults: ToolResultBlock[] = [];
  for (let i = 0; i < N; i += 1) {
    const id = `c${i}` as ToolCallId;
    toolUses.push({ kind: "tool_use", toolCallId: id, name: "t", input: {} });
    toolResults.push({ kind: "tool_result", toolCallId: id, content: "r" });
  }
  return {
    schemaVersion: CAIRN_SCHEMA_VERSION,
    zone1Header: { systemPrompt: "s" },
    zone2LivingPlan: null,
    zone3Survivors: null,
    primaryCacheBreakpoint: { afterZone: 1 },
    zone4WorkingMaterial: [
      {
        kind: "turn_group",
        turnId: asTurnId("big"),
        turnGroup: {
          kind: "tool_exchange",
          turnId: asTurnId("big"),
          toolUses,
          toolResults,
          timestamp: 1,
        },
      },
    ],
    prefixFingerprint: "sha256:big",
  };
}

describe("wire adapters: very large tool exchange", () => {
  const projection = hugeExchange();

  test("OpenAI Responses serializes 1M tool uses + results without throwing", () => {
    const request = new OpenAIResponsesAdapter({ modelId: "m" }).serialize(
      projection,
    );
    expect(request.input.length).toBe(2 * N);
    expect(request.input[0]).toEqual({
      type: "function_call",
      call_id: "c0",
      name: "t",
      arguments: "{}",
    });
    expect(request.input[N - 1]).toEqual({
      type: "function_call",
      call_id: `c${N - 1}`,
      name: "t",
      arguments: "{}",
    });
    expect(request.input[N]).toEqual({
      type: "function_call_output",
      call_id: "c0",
      output: "r",
    });
    expect(request.input[2 * N - 1]).toEqual({
      type: "function_call_output",
      call_id: `c${N - 1}`,
      output: "r",
    });
  }, 60_000);

  test("OpenAI Chat serializes 1M tool calls + tool messages without throwing", () => {
    const request = new OpenAIChatCompletionsAdapter({
      modelId: "m",
    }).serialize(projection);
    expect(request.messages.length).toBe(N + 2);
    expect(request.messages[0]).toEqual({ role: "system", content: "s" });
    const assistant = request.messages[1];
    expect(assistant?.role).toBe("assistant");
    if (assistant?.role !== "assistant") throw new Error("unreachable");
    expect(assistant.content).toBeNull();
    expect(assistant.tool_calls?.length).toBe(N);
    expect(assistant.tool_calls?.[N - 1]).toEqual({
      id: `c${N - 1}`,
      type: "function",
      function: { name: "t", arguments: "{}" },
    });
    expect(request.messages[2]).toEqual({
      role: "tool",
      tool_call_id: "c0",
      content: "r",
    });
    expect(request.messages[N + 1]).toEqual({
      role: "tool",
      tool_call_id: `c${N - 1}`,
      content: "r",
    });
  }, 60_000);
});
