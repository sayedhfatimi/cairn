import { describe, expect, test } from "bun:test";
import {
  DeterministicSummarizer,
  InMemorySessionStore,
  ManualClock,
} from "../../src/adapters/memory/index.js";
import { OpenAIResponsesAdapter } from "../../src/adapters/openai/index.js";
import {
  asSessionId,
  asToolCallId,
  asTurnId,
  ContextSession,
  type HarnessHeader,
} from "../../src/core/index.js";
import { createSequentialIdGenerator } from "../../src/core/ports/runtime.js";

const HEADER: HarnessHeader = {
  systemPrompt: "You are a coding harness running on OpenAI Responses.",
  standingRules: ["Keep prefix blocks deterministic."],
  toolDefinitions: [
    {
      name: "read_file",
      description: "Read file",
      inputSchema: { type: "object", properties: { path: { type: "string" } } },
    },
  ],
};

describe("OpenAIResponsesAdapter (cairn/adapters/openai)", () => {
  test("maps Zone 1 to instructions, Zones 2–3 to stable leading developer items, and pairs function_call / function_call_output 1-to-1", async () => {
    const store = new InMemorySessionStore();
    const adapter = new OpenAIResponsesAdapter({
      modelId: "gpt-5-codex",
      maxOutputTokens: 8_192,
      promptCacheKey: "cairn-session-oai-1",
    });
    const clock = new ManualClock(1_000);

    const session = await ContextSession.open({
      sessionId: asSessionId("oai-1"),
      store,
      provider: adapter,
      summarizer: new DeterministicSummarizer(),
      clock,
      idGenerator: createSequentialIdGenerator(),
    });

    await session.updatePlan("Ship OpenAI adapter", "Phase 6");
    await session.pin({
      kind: "verbatim",
      content: "Use strict call_id pairs",
    });
    await session.closeTask({ outcome: "completed", stubLine: "Task 1 done" });
    await session.startTask("Task 2");

    const base = await session.prepareRequest(HEADER, [
      { kind: "text", text: "Start Task 2" },
    ]);
    expect(base.status).toBe("ready");
    if (base.status !== "ready") return;

    expect(base.serialized.instructions).toContain("OpenAI Responses");
    expect(base.serialized.tools).toHaveLength(1);
    const basePrefixItems = base.serialized.input.slice(0, 2);
    expect(
      basePrefixItems.every(
        (i) => i.type === "message" && i.role === "developer",
      ),
    ).toBe(true);
    const basePrefixJson = JSON.stringify(basePrefixItems);

    // Add tool exchange + mid-task pin -> leading developer prefix items stay byte-identical
    await session.recordTurn({
      kind: "tool_exchange",
      turnId: asTurnId("t2-tool"),
      toolUses: [
        {
          kind: "tool_use",
          toolCallId: asToolCallId("call-99"),
          name: "read_file",
          input: { path: "index.ts" },
        },
      ],
      toolResults: [
        {
          kind: "tool_result",
          toolCallId: asToolCallId("call-99"),
          content: "export const ok = true;",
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

    expect(JSON.stringify(next.serialized.input.slice(0, 2))).toBe(
      basePrefixJson,
    );
    expect(adapter.validateWireRequest(next.serialized)).toEqual([]);
    expect(
      next.serialized.input.some(
        (i) => i.type === "function_call" && i.call_id === "call-99",
      ),
    ).toBe(true);
    expect(
      next.serialized.input.some(
        (i) => i.type === "function_call_output" && i.call_id === "call-99",
      ),
    ).toBe(true);
  });

  test("validateWireRequest catches orphaned function_call and orphaned function_call_output", () => {
    const adapter = new OpenAIResponsesAdapter({ modelId: "gpt-5-codex" });
    const errors = adapter.validateWireRequest({
      model: "gpt-5-codex",
      instructions: "sys",
      input: [
        {
          type: "function_call",
          call_id: "orphan-call",
          name: "read_file",
          arguments: "{}",
        },
        {
          type: "function_call_output",
          call_id: "stray-output",
          output: "nope",
        },
      ],
    });
    expect(errors).toHaveLength(2);
  });
});
