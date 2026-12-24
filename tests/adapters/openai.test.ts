import { describe, expect, test } from "bun:test";
import {
  DeterministicSummarizer,
  InMemorySessionStore,
  ManualClock,
} from "../../src/adapters/memory/index.js";
import {
  type OpenAIReasoningItem,
  OpenAIResponsesAdapter,
  type OpenAIResponsesRequest,
  parseOpenAIResponsesResponse,
} from "../../src/adapters/openai/index.js";
import {
  asSessionId,
  asToolCallId,
  asTurnId,
  ContextSession,
  createSequentialIdGenerator,
  type HarnessHeader,
} from "../../src/core/index.js";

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

describe("Review 2026-12-24 R3-04: Responses reasoning items go back with their function calls", () => {
  const REASONING_1: OpenAIReasoningItem = {
    type: "reasoning",
    id: "rs_1",
    summary: [{ type: "summary_text", text: "Need the config first." }],
    encrypted_content: "ENC-1",
  };
  const REASONING_2: OpenAIReasoningItem = {
    type: "reasoning",
    id: "rs_2",
    summary: [],
    encrypted_content: "ENC-2",
  };

  /** A reply that reasons, says something and calls read_file `path`. */
  function reply(n: number, reasoning: OpenAIReasoningItem) {
    return parseOpenAIResponsesResponse(
      {
        status: "completed",
        output: [
          reasoning,
          {
            type: "message",
            content: [{ type: "output_text", text: `Reading ${n}.` }],
          },
          {
            type: "function_call",
            call_id: `call_${n}`,
            name: "read_file",
            arguments: JSON.stringify({ path: `f${n}.ts` }),
          },
        ],
      },
      { turnId: asTurnId(`x-${n}`), timestamp: 10 + n },
    );
  }

  function exchange(n: number, reasoning: OpenAIReasoningItem) {
    return {
      kind: "turn_group",
      turnId: asTurnId(`x-${n}`),
      turnGroup: reply(n, reasoning).toToolExchange([
        {
          kind: "tool_result",
          toolCallId: asToolCallId(`call_${n}`),
          content: `body ${n}`,
        },
      ]),
    } as const;
  }

  const prompt = {
    kind: "turn_group",
    turnId: asTurnId("u-1"),
    turnGroup: {
      kind: "user_turn",
      turnId: asTurnId("u-1"),
      content: [{ kind: "text", text: "Read the files." }],
      timestamp: 1,
    },
  } as const;

  function projection(plan: string, entries: readonly unknown[]) {
    return {
      schemaVersion: 1,
      zone1Header: HEADER,
      zone2LivingPlan: { revision: 1, content: plan },
      zone3Survivors: null,
      primaryCacheBreakpoint: { afterZone: 2 },
      zone4WorkingMaterial: entries,
      prefixFingerprint: "sha256:r3-04",
    } as never;
  }

  const reasoningIds = (request: OpenAIResponsesRequest): string[] =>
    request.input.flatMap((item) =>
      item.type === "reasoning" ? [String(item.id)] : [],
    );

  test("the parser keeps the reply's reasoning layout on its first function call", () => {
    const parsed = reply(1, REASONING_1);
    expect(parsed.toolUses[0]?.providerMetadata).toEqual({
      openaiReasoning: [
        REASONING_1,
        { type: "message" },
        { type: "function_call", call_id: "call_1" },
      ],
    });
    // A reply without function calls keeps nothing.
    const textOnly = parseOpenAIResponsesResponse(
      {
        output: [
          REASONING_1,
          { type: "message", content: [{ type: "output_text", text: "Hi" }] },
        ],
      },
      { turnId: asTurnId("a-1") },
    );
    expect(textOnly.toolUses).toEqual([]);
    expect(textOnly.assistantTurn?.content).toEqual([
      { kind: "text", text: "Hi" },
    ]);
  });

  test("an append-only request replays each reasoning item where its reply had it (wire fixture)", () => {
    const adapter = new OpenAIResponsesAdapter({ modelId: "gpt-5.4-mini" });
    const x1 = exchange(1, REASONING_1);
    // The request that produced x1's reply, then the one that sends x1 back.
    adapter.serialize(projection("P", [prompt]));
    const first = adapter.serialize(projection("P", [prompt, x1]));
    expect(first.input).toEqual([
      {
        type: "message",
        role: "developer",
        content: [{ type: "input_text", text: "[Living Plan rev 1]\nP" }],
      },
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "Read the files." }],
      },
      // The reply was [reasoning, message, function_call]: that order goes back.
      REASONING_1,
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "Reading 1." }],
      },
      {
        type: "function_call",
        call_id: "call_1",
        name: "read_file",
        arguments: '{"path":"f1.ts"}',
      },
      {
        type: "function_call_output",
        call_id: "call_1",
        output: "body 1",
      },
    ]);
    expect(adapter.validateWireRequest(first)).toEqual([]);

    const second = adapter.serialize(
      projection("P", [prompt, x1, exchange(2, REASONING_2)]),
    );
    expect(reasoningIds(second)).toEqual(["rs_1", "rs_2"]);
    // The previous request is a prefix of this one.
    expect(second.input.slice(0, first.input.length)).toEqual([...first.input]);
  });

  test("a prefix edit drops the reasoning at and after it, and keeps it before", () => {
    const adapter = new OpenAIResponsesAdapter({ modelId: "gpt-5.4-mini" });
    const x1 = exchange(1, REASONING_1);
    const x2 = exchange(2, REASONING_2);
    adapter.serialize(projection("P", [prompt]));
    adapter.serialize(projection("P", [prompt, x1]));
    expect(
      reasoningIds(adapter.serialize(projection("P", [prompt, x1, x2]))),
    ).toEqual(["rs_1", "rs_2"]);
    // Zone 2 changed: a difference before every round.
    expect(
      reasoningIds(adapter.serialize(projection("P rev 2", [prompt, x1, x2]))),
    ).toEqual([]);
    // A fresh adapter can't know the prefix the reasoning was bound to.
    const fresh = new OpenAIResponsesAdapter({ modelId: "gpt-5.4-mini" });
    expect(
      reasoningIds(fresh.serialize(projection("P", [prompt, x1, x2]))),
    ).toEqual([]);

    const editing = new OpenAIResponsesAdapter({ modelId: "gpt-5.4-mini" });
    editing.serialize(projection("P", [prompt]));
    editing.serialize(projection("P", [prompt, x1]));
    expect(
      reasoningIds(editing.serialize(projection("P", [prompt, x1, x2]))),
    ).toEqual(["rs_1", "rs_2"]);
    // x1's output masked: x1's reasoning precedes the edit and keeps it; x2 loses it.
    const masked = {
      ...x1,
      turnGroup: {
        ...x1.turnGroup,
        toolResults: [{ ...x1.turnGroup.toolResults[0], content: "[Masked]" }],
      },
    };
    expect(
      reasoningIds(editing.serialize(projection("P", [prompt, masked, x2]))),
    ).toEqual(["rs_1"]);
  });

  test("a round without stored reasoning, or a malformed item, sends none", () => {
    const adapter = new OpenAIResponsesAdapter({ modelId: "gpt-5.4-mini" });
    const x1 = exchange(1, REASONING_1);
    const bare = {
      ...x1,
      turnGroup: {
        ...x1.turnGroup,
        toolUses: x1.turnGroup.toolUses.map(
          ({ providerMetadata: _m, ...use }) => use,
        ),
      },
    };
    const broken = {
      ...x1,
      turnGroup: {
        ...x1.turnGroup,
        toolUses: x1.turnGroup.toolUses.map((use) => ({
          ...use,
          providerMetadata: { openaiReasoning: [{ type: "message" }] },
        })),
      },
    };
    adapter.serialize(projection("P", [prompt]));
    expect(
      reasoningIds(adapter.serialize(projection("P", [prompt, bare]))),
    ).toEqual([]);
    const other = new OpenAIResponsesAdapter({ modelId: "gpt-5.4-mini" });
    other.serialize(projection("P", [prompt]));
    expect(
      other
        .serialize(projection("P", [prompt, broken]))
        .input.some((item) => item.type === "reasoning"),
    ).toBe(false);
  });

  /** The input items of a second request carrying one round parsed from `output`. */
  function replayedOrder(output: readonly Record<string, unknown>[]): string[] {
    const parsed = parseOpenAIResponsesResponse(
      { status: "completed", output: output as never },
      { turnId: asTurnId("x-o"), timestamp: 5 },
    );
    const round = {
      kind: "turn_group",
      turnId: asTurnId("x-o"),
      turnGroup: parsed.toToolExchange(
        parsed.toolUses.map((use) => ({
          kind: "tool_result" as const,
          toolCallId: use.toolCallId,
          content: "ok",
        })),
      ),
    } as const;
    const adapter = new OpenAIResponsesAdapter({ modelId: "gpt-5.4-mini" });
    adapter.serialize(projection("P", [prompt]));
    return adapter
      .serialize(projection("P", [prompt, round]))
      .input.slice(2)
      .map((item) =>
        item.type === "reasoning"
          ? `rs:${String(item.id)}`
          : item.type === "function_call"
            ? `fc:${item.call_id}`
            : item.type === "function_call_output"
              ? `out:${item.call_id}`
              : `msg:${item.role}`,
      );
  }

  const rs = (id: string) => ({ type: "reasoning", id, summary: [] });
  const fc = (id: string) => ({
    type: "function_call",
    call_id: id,
    name: "read_file",
    arguments: "{}",
  });
  const msg = (text: string) => ({
    type: "message",
    content: [{ type: "output_text", text }],
  });

  test("each reasoning item goes back before the item it preceded in the reply (review L4)", () => {
    expect(replayedOrder([rs("rs_1"), msg("Hi"), fc("c1")])).toEqual([
      "rs:rs_1",
      "msg:assistant",
      "fc:c1",
      "out:c1",
    ]);
    expect(replayedOrder([msg("Hi"), rs("rs_1"), fc("c1")])).toEqual([
      "msg:assistant",
      "rs:rs_1",
      "fc:c1",
      "out:c1",
    ]);
    // Interleaved reasoning stays interleaved.
    expect(replayedOrder([rs("rs_1"), fc("c1"), rs("rs_2"), fc("c2")])).toEqual(
      ["rs:rs_1", "fc:c1", "rs:rs_2", "fc:c2", "out:c1", "out:c2"],
    );
  });

  test("a round the request can't render in the reply's order goes back without reasoning", () => {
    // Two messages separated by reasoning render as one assistant message.
    expect(replayedOrder([msg("A"), rs("rs_1"), msg("B"), fc("c1")])).toEqual([
      "msg:assistant",
      "fc:c1",
      "out:c1",
    ]);
  });
});
