import { describe, expect, test } from "bun:test";
import {
  DeterministicSummarizer,
  InMemorySessionStore,
  ManualClock,
} from "../../src/adapters/memory/index.js";
import { OpenAIChatCompletionsAdapter } from "../../src/adapters/openai-chat/index.js";
import {
  asSessionId,
  asToolCallId,
  asTurnId,
  ContextSession,
  type HarnessHeader,
} from "../../src/core/index.js";
import { createSequentialIdGenerator } from "../../src/core/ports/runtime.js";

const HEADER: HarnessHeader = {
  systemPrompt: "OpenAI-compatible coding harness.",
  standingRules: ["Emit clean Chat Completions messages."],
  toolDefinitions: [
    {
      name: "read_file",
      description: "Read file",
      inputSchema: { type: "object", properties: { path: { type: "string" } } },
    },
  ],
};

describe("OpenAIChatCompletionsAdapter (cairn/adapters/openai-chat)", () => {
  test("serializes Zones 1–3 as stable leading system messages and pairs assistant tool_calls with tool messages 1-to-1", async () => {
    const store = new InMemorySessionStore();
    const adapter = new OpenAIChatCompletionsAdapter({
      modelId: "qwen3-coder-32b",
      maxTokens: 4_096,
    });
    const clock = new ManualClock(1_000);

    const session = await ContextSession.open({
      sessionId: asSessionId("chat-1"),
      store,
      provider: adapter,
      summarizer: new DeterministicSummarizer(),
      clock,
      idGenerator: createSequentialIdGenerator(),
    });

    await session.updatePlan("Support local OpenAI-compatible servers", "v0.2");
    await session.pin({
      kind: "verbatim",
      content: "Keep leading system messages byte-identical",
    });
    await session.closeTask({ outcome: "completed", stubLine: "Task 1 done" });
    await session.startTask("Task 2");

    const base = await session.prepareRequest(HEADER, [
      { kind: "text", text: "Begin" },
    ]);
    expect(base.status).toBe("ready");
    if (base.status !== "ready") return;

    const baseSystemMessages = base.serialized.messages.slice(0, 3);
    expect(baseSystemMessages.every((m) => m.role === "system")).toBe(true);
    const basePrefixJson = JSON.stringify(baseSystemMessages);

    await session.recordTurn({
      kind: "tool_exchange",
      turnId: asTurnId("t2-tool"),
      assistantPreamble: [{ kind: "text", text: "Checking file" }],
      toolUses: [
        {
          kind: "tool_use",
          toolCallId: asToolCallId("call-1"),
          name: "read_file",
          input: { path: "app.ts" },
        },
      ],
      toolResults: [
        {
          kind: "tool_result",
          toolCallId: asToolCallId("call-1"),
          content: "export const app = 1;",
        },
      ],
      timestamp: clock.advance(1_000),
    });
    await session.pin({ kind: "distilled", content: "Mid-task pin" });

    const next = await session.prepareRequest(HEADER, [
      { kind: "text", text: "Continue" },
    ]);
    expect(next.status).toBe("ready");
    if (next.status !== "ready") return;

    expect(JSON.stringify(next.serialized.messages.slice(0, 3))).toBe(
      basePrefixJson,
    );
    expect(adapter.validateWireRequest(next.serialized)).toEqual([]);
    expect(
      next.serialized.messages.some(
        (m) => m.role === "tool" && m.tool_call_id === "call-1",
      ),
    ).toBe(true);
  });

  test("validateWireRequest catches orphaned tool_calls and stray tool messages", () => {
    const adapter = new OpenAIChatCompletionsAdapter({ modelId: "local-llm" });
    const errors = adapter.validateWireRequest({
      model: "local-llm",
      messages: [
        { role: "system", content: "sys" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "missing-result",
              type: "function",
              function: { name: "read_file", arguments: "{}" },
            },
          ],
        },
        { role: "user", content: "interrupted before tool result" },
        { role: "tool", tool_call_id: "stray", content: "orphan" },
      ],
    });
    expect(errors).toHaveLength(2);
  });
});
