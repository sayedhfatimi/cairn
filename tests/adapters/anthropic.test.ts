import { describe, expect, test } from "bun:test";
import {
  AnthropicMessagesAdapter,
  inferAnthropicCacheWriteToReadRatio,
} from "../../src/adapters/anthropic/index.js";
import {
  DeterministicSummarizer,
  InMemorySessionStore,
  ManualClock,
} from "../../src/adapters/memory/index.js";
import {
  asSessionId,
  asToolCallId,
  asTurnId,
  ContextSession,
  DEFAULT_BUDGET_CONFIG,
  type HarnessHeader,
} from "../../src/core/index.js";
import { createSequentialIdGenerator } from "../../src/core/ports/runtime.js";

const HEADER: HarnessHeader = {
  systemPrompt: "You are an expert TypeScript engineer.",
  standingRules: ["Prefer pure functions in domain modules."],
  toolDefinitions: [
    {
      name: "read_file",
      description: "Read a file from disk",
      inputSchema: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
    },
  ],
};

describe("AnthropicMessagesAdapter (cairn/adapters/anthropic)", () => {
  test("serializes Zones 1–3 into ordered system[] blocks with ephemeral cache_control breakpoints, keeps system[] byte-identical across mid-task operations, and enforces strict alternation + tool_result leading order", async () => {
    const store = new InMemorySessionStore();
    const adapter = new AnthropicMessagesAdapter({
      modelId: "claude-sonnet-4-5",
      maxTokens: 8_192,
    });
    const clock = new ManualClock(1_000);

    const session = await ContextSession.open({
      sessionId: asSessionId("anth-1"),
      store,
      provider: adapter,
      summarizer: new DeterministicSummarizer(),
      clock,
      idGenerator: createSequentialIdGenerator(),
      approvalMode: "provisional",
      budget: {
        ...DEFAULT_BUDGET_CONFIG,
        maskRecencyTurns: 1,
        minMaskTargetTokens: 100,
        minReclaimTokens: 200,
      },
    });

    // Populate Zones 2 and 3 via Task 1 -> closeTask
    await session.updatePlan("Ship Anthropic adapter", "Phase 6");
    await session.pin({
      kind: "verbatim",
      content: "Keep cache_control on Zone 3 boundary",
    });
    await session.addLesson("tool_result blocks must precede trailing text");
    await session.closeTask({
      outcome: "completed",
      stubLine: "Task 1 completed",
    });

    // Task 2: capture baseline system[] JSON
    await session.startTask("Task 2");
    const base = await session.prepareRequest(HEADER, [
      { kind: "text", text: "Begin Task 2" },
    ]);
    expect(base.status).toBe("ready");
    if (base.status !== "ready") return;

    const baseSystemJson = JSON.stringify(base.serialized.system);
    expect(base.serialized.model).toBe("claude-sonnet-4-5");
    expect(base.serialized.max_tokens).toBe(8_192);
    expect(base.serialized.tools).toHaveLength(1);
    expect(base.serialized.system).toHaveLength(3);
    // Final block (Zone 3) MUST carry cache_control: { type: "ephemeral" }
    expect(base.serialized.system[2]?.cache_control).toEqual({
      type: "ephemeral",
    });
    expect(adapter.validateWireRequest(base.serialized)).toEqual([]);

    // Now add tool_exchange followed immediately by an in-place pin, a provisional proposal, AND pending_input
    // -> tests coalescing consecutive user blocks while keeping tool_result blocks strictly LEADING!
    await session.recordTurn({
      kind: "tool_exchange",
      turnId: asTurnId("t2-tool"),
      assistantPreamble: [{ kind: "text", text: "Reading config" }],
      toolUses: [
        {
          kind: "tool_use",
          toolCallId: asToolCallId("tc-1"),
          name: "read_file",
          input: { path: "config.json" },
        },
      ],
      toolResults: [
        {
          kind: "tool_result",
          toolCallId: asToolCallId("tc-1"),
          content: "K".repeat(1_200),
        },
      ],
      timestamp: clock.advance(1_000),
    });
    await session.pin({
      kind: "distilled",
      content: "Mid-task pin sits in Zone 4",
    });
    await session.proposePin({
      kind: "distilled",
      content: "Provisional draft pin",
    });

    const midTask = await session.prepareRequest(HEADER, [
      { kind: "text", text: "Proceed with edit" },
    ]);
    expect(midTask.status).toBe("ready");
    if (midTask.status !== "ready") return;

    // 1. system[] JSON stays byte-identical across turns, mid-task pins, and provisional proposals
    expect(JSON.stringify(midTask.serialized.system)).toBe(baseSystemJson);

    // 2. Wire validator passes with zero errors (strict alternation, leading user role, tool_result leads coalesced user turn)
    expect(adapter.validateWireRequest(midTask.serialized)).toEqual([]);
    expect(midTask.serialized.messages[0]?.role).toBe("user");

    // Verify tool_result is at index 0 of the user message following assistant tool_use, followed by coalesced text blocks
    const toolResultMsg = midTask.serialized.messages.find(
      (m) =>
        m.role === "user" && m.content.some((b) => b.type === "tool_result"),
    );
    expect(toolResultMsg).toBeDefined();
    if (toolResultMsg !== undefined) {
      expect(toolResultMsg.content[0]?.type).toBe("tool_result");
      expect(toolResultMsg.content.length).toBeGreaterThan(1);
    }
  });

  test("validateWireRequest catches orphaned tool_use, role alternation violation, and text-before-tool_result", () => {
    const adapter = new AnthropicMessagesAdapter({
      modelId: "claude-sonnet-4-5",
    });
    const errors = adapter.validateWireRequest({
      model: "claude-sonnet-4-5",
      max_tokens: 4_096,
      system: [{ type: "text", text: "sys" }],
      messages: [
        {
          role: "assistant",
          content: [
            { type: "tool_use", id: "orphan-1", name: "read", input: {} },
          ],
        },
        {
          role: "user",
          content: [
            { type: "text", text: "text before tool_result is invalid" },
            {
              type: "tool_result",
              tool_use_id: "wrong-id",
              content: "oops",
            },
          ],
        },
      ],
    });
    expect(errors.length).toBeGreaterThanOrEqual(3);
  });

  test("inferAnthropicCacheWriteToReadRatio detects Claude 5.x (including haiku, Vertex, Bedrock, reversed) and validates overrides", () => {
    expect(inferAnthropicCacheWriteToReadRatio("claude-sonnet-5-5")).toBe(25);
    expect(inferAnthropicCacheWriteToReadRatio("claude-opus-5")).toBe(25);
    expect(inferAnthropicCacheWriteToReadRatio("claude-haiku-5-20260514")).toBe(
      25,
    );
    expect(
      inferAnthropicCacheWriteToReadRatio(
        "publishers/anthropic/models/claude-sonnet-5@20260514",
      ),
    ).toBe(25);
    expect(
      inferAnthropicCacheWriteToReadRatio("anthropic.claude-opus-5:0"),
    ).toBe(25);
    expect(inferAnthropicCacheWriteToReadRatio("claude-5-sonnet")).toBe(25);
    expect(inferAnthropicCacheWriteToReadRatio("claude-sonnet-4-6")).toBe(12.5);
    expect(inferAnthropicCacheWriteToReadRatio("claude-3-7-sonnet")).toBe(12.5);

    const custom = new AnthropicMessagesAdapter({
      modelId: "claude-sonnet-5-5",
      cacheWriteToReadRatio: 0,
    });
    expect(custom.capabilities.cacheWriteToReadRatio).toBe(0);

    expect(
      () =>
        new AnthropicMessagesAdapter({
          modelId: "claude-sonnet-5-5",
          cacheWriteToReadRatio: -1,
        }),
    ).toThrow();
    expect(
      () =>
        new AnthropicMessagesAdapter({
          modelId: "claude-sonnet-5-5",
          cacheWriteToReadRatio: Number.NaN,
        }),
    ).toThrow();
  });
});
