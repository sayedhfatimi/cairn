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
  createSequentialIdGenerator,
  DEFAULT_BUDGET_CONFIG,
  type HarnessHeader,
} from "../../src/core/index.js";
import {
  GOLDEN_PROJECTION,
  GOLDEN_PROJECTION_LESSONS_ONLY,
  GOLDEN_PROJECTION_MINIMAL,
  GOLDEN_PROJECTION_PLAN_ONLY,
} from "../golden/fixture-projection.js";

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

describe("R3-02: Anthropic caches Zone 4 with a rolling breakpoint", () => {
  type Wire = ReturnType<AnthropicMessagesAdapter["serialize"]>;

  /** Every block carrying cache_control, as "system[i]" / "messages[i].content[j]". */
  function markerPositions(request: Wire): string[] {
    const at: string[] = [];
    request.system.forEach((b, i) => {
      if (b.cache_control !== undefined) at.push(`system[${i}]`);
    });
    request.messages.forEach((m, i) => {
      m.content.forEach((b, j) => {
        if ("cache_control" in b && b.cache_control !== undefined) {
          at.push(`messages[${i}].content[${j}]`);
        }
      });
    });
    return at;
  }

  async function serialized(session: ContextSession<Wire>): Promise<Wire> {
    const prepared = await session.prepareRequest(HEADER);
    if (prepared.status !== "ready") {
      throw new Error(`prepareRequest: ${prepared.status}`);
    }
    return prepared.serialized;
  }

  /** The request with every cache_control marker removed (markers may move freely). */
  function unmarked(request: Wire): unknown {
    return JSON.parse(
      JSON.stringify(request, (key, value) =>
        key === "cache_control" ? undefined : value,
      ),
    );
  }

  test("the last block of the last message carries the fourth breakpoint, and the previous request stays a cacheable prefix", async () => {
    const adapter = new AnthropicMessagesAdapter({
      modelId: "claude-sonnet-5-5",
    });
    const session = await ContextSession.open({
      sessionId: asSessionId("r3-02"),
      store: new InMemorySessionStore(),
      provider: adapter,
      summarizer: new DeterministicSummarizer(),
      clock: new ManualClock(1_000),
      idGenerator: createSequentialIdGenerator(),
    });
    await session.updatePlan("Audit auth", "R3-02");
    await session.pin({
      kind: "verbatim",
      content: "Audience is checkout-api.",
    });
    await session.recordTurn({
      kind: "user_turn",
      turnId: asTurnId("u1"),
      content: [{ kind: "text", text: "Audit auth.ts" }],
      timestamp: 1_000,
    });
    await session.recordTurn({
      kind: "tool_exchange",
      turnId: asTurnId("x1"),
      toolUses: [
        {
          kind: "tool_use",
          toolCallId: asToolCallId("c1"),
          name: "read_file",
          input: { path: "auth.ts" },
        },
      ],
      toolResults: [
        { kind: "tool_result", toolCallId: asToolCallId("c1"), content: "aud" },
      ],
      timestamp: 1_001,
    });
    const first = await serialized(session);
    const last = first.messages.length - 1;
    const lastBlock = (first.messages[last]?.content.length ?? 0) - 1;
    // The system[] breakpoints as before (here Zone 1 and Zone 2), then the last block of
    // the last message.
    expect(markerPositions(first)).toEqual([
      "system[0]",
      "system[1]",
      `messages[${last}].content[${lastBlock}]`,
    ]);
    expect(first.messages[last]?.content[lastBlock]).toEqual({
      type: "tool_result",
      tool_use_id: "c1",
      content: "aud",
      cache_control: { type: "ephemeral" },
    });

    await session.recordTurn({
      kind: "assistant_turn",
      turnId: asTurnId("a1"),
      content: [{ kind: "text", text: "Audience checked." }],
      timestamp: 1_002,
    });
    await session.recordTurn({
      kind: "user_turn",
      turnId: asTurnId("u2"),
      content: [{ kind: "text", text: "Next." }],
      timestamp: 1_003,
    });
    const second = await serialized(session);
    expect(markerPositions(second)).toEqual([
      "system[0]",
      "system[1]",
      `messages[${second.messages.length - 1}].content[0]`,
    ]);
    // Apart from the moving marker, the first request is a byte prefix of the second,
    // so the second reads Zone 4 from the cache the first one wrote.
    const a = unmarked(first) as { messages: unknown[] };
    const b = unmarked(second) as { messages: unknown[] };
    expect(b.messages.slice(0, a.messages.length)).toEqual(a.messages);
    expect({ ...b, messages: [] }).toEqual({ ...a, messages: [] });
  });

  test("never more than four markers, and none on an empty Zone 4", () => {
    const adapter = new AnthropicMessagesAdapter({ modelId: "m" });
    const empty = adapter.serialize({
      schemaVersion: 1,
      zone1Header: { systemPrompt: "S" },
      zone2LivingPlan: { revision: 1, content: "P" },
      zone3Survivors: null,
      primaryCacheBreakpoint: { afterZone: 2 },
      zone4WorkingMaterial: [],
      prefixFingerprint: "sha256:x",
    } as never);
    expect(markerPositions(empty)).toEqual(["system[0]", "system[1]"]);

    // All three Zone 1–3 breakpoints plus the rolling one: Anthropic's maximum.
    const full = adapter.serialize(GOLDEN_PROJECTION);
    expect(markerPositions(full)).toEqual([
      "system[0]",
      "system[1]",
      "system[2]",
      `messages[${full.messages.length - 1}].content[6]`,
    ]);
    for (const projection of [
      GOLDEN_PROJECTION_MINIMAL,
      GOLDEN_PROJECTION_PLAN_ONLY,
      GOLDEN_PROJECTION_LESSONS_ONLY,
    ]) {
      expect(
        markerPositions(adapter.serialize(projection)).length,
      ).toBeLessThanOrEqual(4);
    }
  });
});
