import { describe, expect, test } from "bun:test";
import {
  AnthropicMessagesAdapter,
  inferAnthropicCacheWriteToReadRatio,
  parseAnthropicResponse,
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

describe("R3-01: Anthropic thinking blocks are replayed with their tool rounds", () => {
  type Wire = ReturnType<AnthropicMessagesAdapter["serialize"]>;
  const SIG_A = "SIG-A";
  const SIG_B = "SIG-B";

  const user = (id: string, text: string) =>
    ({
      kind: "turn_group",
      turnId: asTurnId(id),
      turnGroup: {
        kind: "user_turn",
        turnId: asTurnId(id),
        content: [{ kind: "text", text }],
        timestamp: 1,
      },
    }) as const;

  function projection(plan: string, entries: readonly unknown[]) {
    return {
      schemaVersion: 1,
      zone1Header: HEADER,
      zone2LivingPlan: { revision: 1, content: plan },
      zone3Survivors: null,
      primaryCacheBreakpoint: { afterZone: 2 },
      zone4WorkingMaterial: entries,
      prefixFingerprint: "sha256:r3-01",
    } as never;
  }

  /** A reply that thinks, says something, thinks again and calls read_file. */
  function exchangeFromReply(
    turnId: string,
    callId: string,
    signature: string,
  ) {
    const parsed = parseAnthropicResponse(
      {
        stop_reason: "tool_use",
        content: [
          { type: "thinking", thinking: "", signature: `${signature}-1` },
          { type: "text", text: "Reading it." },
          { type: "thinking", thinking: "plan", signature },
          {
            type: "tool_use",
            id: callId,
            name: "read_file",
            input: { path: "a.ts" },
          },
        ],
      },
      { turnId: asTurnId(turnId), timestamp: 2 },
    );
    return {
      kind: "turn_group",
      turnId: asTurnId(turnId),
      turnGroup: parsed.toToolExchange([
        {
          kind: "tool_result",
          toolCallId: asToolCallId(callId),
          content: "export {}",
        },
      ]),
    } as const;
  }

  const thinkingIn = (request: Wire): string[] =>
    request.messages.flatMap((m) =>
      m.content.flatMap((b) =>
        b.type === "thinking" ? [(b as { signature: string }).signature] : [],
      ),
    );

  test("the open round goes back with its thinking, in the reply's block order, and no marker on it", () => {
    const adapter = new AnthropicMessagesAdapter({
      modelId: "claude-opus-5-6",
    });
    const u1 = user("u1", "Audit a.ts");
    adapter.serialize(projection("P", [u1])); // the request the model answered
    const x1 = exchangeFromReply("a1", "c1", SIG_A);
    const second = adapter.serialize(projection("P", [u1, x1]));

    expect(second.messages[1]).toEqual({
      role: "assistant",
      content: [
        { type: "thinking", thinking: "", signature: `${SIG_A}-1` },
        { type: "text", text: "Reading it." },
        { type: "thinking", thinking: "plan", signature: SIG_A },
        {
          type: "tool_use",
          id: "c1",
          name: "read_file",
          input: { path: "a.ts" },
        },
      ],
    });
    expect(second.messages[2]?.content).toEqual([
      {
        type: "tool_result",
        tool_use_id: "c1",
        content: "export {}",
        cache_control: { type: "ephemeral" },
      },
    ]);
    expect(adapter.validateWireRequest(second)).toEqual([]);
    // Serialising the same projection again is idempotent.
    expect(adapter.serialize(projection("P", [u1, x1]))).toEqual(second);
  });

  test("in the next round both rounds keep their thinking (history is append-only)", () => {
    const adapter = new AnthropicMessagesAdapter({
      modelId: "claude-opus-5-6",
    });
    const u1 = user("u1", "Audit a.ts");
    adapter.serialize(projection("P", [u1]));
    const x1 = exchangeFromReply("a1", "c1", SIG_A);
    adapter.serialize(projection("P", [u1, x1]));
    const x2 = exchangeFromReply("a2", "c2", SIG_B);
    const third = adapter.serialize(projection("P", [u1, x1, x2]));
    expect(thinkingIn(third)).toEqual([
      `${SIG_A}-1`,
      SIG_A,
      `${SIG_B}-1`,
      SIG_B,
    ]);
  });

  test("kept when the round is no longer last; dropped after a prefix edit or with no request history", () => {
    const u1 = user("u1", "Audit a.ts");
    const x1 = exchangeFromReply("a1", "c1", SIG_A);

    const closed = new AnthropicMessagesAdapter({ modelId: "m" });
    closed.serialize(projection("P", [u1]));
    closed.serialize(projection("P", [u1, x1]));
    expect(
      thinkingIn(
        closed.serialize(projection("P", [u1, x1, user("u2", "Thanks")])),
      ),
    ).toEqual([`${SIG_A}-1`, SIG_A]);

    // cairn edited the prefix (here Zone 2) since the request that produced the reply.
    const edited = new AnthropicMessagesAdapter({ modelId: "m" });
    edited.serialize(projection("P", [u1]));
    expect(
      thinkingIn(edited.serialize(projection("P rev 2", [u1, x1]))),
    ).toEqual([]);

    // Masking or compaction rewrote an earlier Zone 4 turn.
    const masked = new AnthropicMessagesAdapter({ modelId: "m" });
    masked.serialize(projection("P", [u1]));
    expect(
      thinkingIn(
        masked.serialize(projection("P", [user("u1", "[masked]"), x1])),
      ),
    ).toEqual([]);

    // A fresh adapter cannot know the prefix the thinking was bound to.
    expect(
      thinkingIn(
        new AnthropicMessagesAdapter({ modelId: "m" }).serialize(
          projection("P", [u1, x1]),
        ),
      ),
    ).toEqual([]);
  });

  test("the parser keeps the reply's thinking on the first tool_use, and a moved cache marker is not an edit", () => {
    const x1 = exchangeFromReply("a1", "c1", SIG_A);
    const uses =
      x1.turnGroup.kind === "tool_exchange" ? x1.turnGroup.toolUses : [];
    expect(uses[0]?.providerMetadata?.anthropicThinking).toBeDefined();

    const adapter = new AnthropicMessagesAdapter({ modelId: "m" });
    const u1 = user("u1", "Audit a.ts");
    // Zone 2's breakpoint moves (afterZone 1 vs 2) between the two requests.
    adapter.serialize({
      ...(projection("P", [u1]) as object),
      primaryCacheBreakpoint: { afterZone: 1 },
    } as never);
    expect(thinkingIn(adapter.serialize(projection("P", [u1, x1])))).toEqual([
      `${SIG_A}-1`,
      SIG_A,
    ]);
  });
});

describe("R3-01 review: thinking is replayed for every round newer than the last prefix edit", () => {
  type Wire = ReturnType<AnthropicMessagesAdapter["serialize"]>;
  type Entry = Record<string, unknown>;

  const user = (id: string, text: string): Entry => ({
    kind: "turn_group",
    turnId: asTurnId(id),
    turnGroup: {
      kind: "user_turn",
      turnId: asTurnId(id),
      content: [{ kind: "text", text }],
      timestamp: 1,
    },
  });

  const assistant = (id: string, text: string): Entry => ({
    kind: "turn_group",
    turnId: asTurnId(id),
    turnGroup: {
      kind: "assistant_turn",
      turnId: asTurnId(id),
      content: [{ kind: "text", text }],
      timestamp: 1,
    },
  });

  function projection(
    entries: readonly Entry[],
    plan = "P",
    survivors: unknown = null,
  ) {
    return {
      schemaVersion: 1,
      zone1Header: HEADER,
      zone2LivingPlan: { revision: 1, content: plan },
      zone3Survivors: survivors,
      primaryCacheBreakpoint: { afterZone: 2 },
      zone4WorkingMaterial: entries,
      prefixFingerprint: "sha256:r3-01-review",
    } as never;
  }

  /** A tool round whose reply thought before and after its preamble. */
  function round(n: number, result = `result ${n}`): Entry {
    const parsed = parseAnthropicResponse(
      {
        stop_reason: "tool_use",
        content: [
          { type: "thinking", thinking: "", signature: `S${n}a` },
          { type: "text", text: `Round ${n}.` },
          { type: "thinking", thinking: "", signature: `S${n}b` },
          {
            type: "tool_use",
            id: `c${n}`,
            name: "read_file",
            input: { path: `${n}.ts` },
          },
        ],
      },
      { turnId: asTurnId(`x${n}`), timestamp: 2 },
    );
    return {
      kind: "turn_group",
      turnId: asTurnId(`x${n}`),
      turnGroup: parsed.toToolExchange([
        {
          kind: "tool_result",
          toolCallId: asToolCallId(`c${n}`),
          content: result,
        },
      ]),
    };
  }

  const signatures = (request: Wire): string[] =>
    request.messages.flatMap((m) =>
      m.content.flatMap((b) =>
        b.type === "thinking" ? [(b as { signature: string }).signature] : [],
      ),
    );

  const unmarked = (request: Wire): Wire =>
    JSON.parse(
      JSON.stringify(request, (key, value) =>
        key === "cache_control" ? undefined : value,
      ),
    );

  /** Marked blocks never are thinking blocks, and there are at most four. */
  function expectMarkersOffThinking(request: Wire): void {
    const marked = [
      ...request.system.filter((b) => b.cache_control !== undefined),
      ...request.messages.flatMap((m) =>
        m.content.filter((b) => "cache_control" in b),
      ),
    ];
    expect(marked.length).toBeLessThanOrEqual(4);
    for (const block of marked) {
      expect(["thinking", "redacted_thinking"]).not.toContain(block.type);
    }
  }

  /** Requests of a session that thinks in every round: user, 3 rounds, answer, user, round. */
  function conversation(adapter: AnthropicMessagesAdapter): Wire[] {
    const steps: Entry[][] = [];
    const entries: Entry[] = [user("u1", "Audit the repo")];
    steps.push([...entries]);
    for (const n of [1, 2, 3]) {
      entries.push(round(n));
      steps.push([...entries]);
    }
    entries.push(assistant("a1", "Done."), user("u2", "One more."));
    steps.push([...entries]);
    entries.push(round(4));
    steps.push([...entries]);
    return steps.map((e) => adapter.serialize(projection(e)));
  }

  test("append-only history: every request is a byte prefix of the next, cache markers aside", () => {
    const requests = conversation(
      new AnthropicMessagesAdapter({ modelId: "claude-opus-5-6" }),
    );
    for (let i = 0; i + 1 < requests.length; i += 1) {
      const a = unmarked(requests[i] as Wire);
      const b = unmarked(requests[i + 1] as Wire);
      expect({ ...b, messages: [] }).toEqual({ ...a, messages: [] });
      expect(b.messages.slice(0, a.messages.length)).toEqual([...a.messages]);
    }
    expect(signatures(requests[requests.length - 1] as Wire)).toEqual([
      "S1a",
      "S1b",
      "S2a",
      "S2b",
      "S3a",
      "S3b",
      "S4a",
      "S4b",
    ]);
    for (const request of requests) {
      expectMarkersOffThinking(request);
    }
  });

  test("a Zone 4 edit drops thinking at and after it and keeps it before", () => {
    const adapter = new AnthropicMessagesAdapter({ modelId: "m" });
    const u1 = user("u1", "Audit the repo");
    adapter.serialize(projection([u1]));
    adapter.serialize(projection([u1, round(1)]));
    adapter.serialize(projection([u1, round(1), round(2)]));
    adapter.serialize(projection([u1, round(1), round(2), round(3)]));
    // Masking rewrites round 2's tool result: round 2's assistant message comes before
    // the edit, round 3's after it.
    const masked = adapter.serialize(
      projection([u1, round(1), round(2, "[masked]"), round(3)]),
    );
    expect(signatures(masked)).toEqual(["S1a", "S1b", "S2a", "S2b"]);
    expectMarkersOffThinking(masked);
    // The next request appends to the edited history: what it kept, it keeps.
    const next = adapter.serialize(
      projection([u1, round(1), round(2, "[masked]"), round(3), round(4)]),
    );
    expect(signatures(next)).toEqual([
      "S1a",
      "S1b",
      "S2a",
      "S2b",
      "S4a",
      "S4b",
    ]);
  });

  test("compaction, a Zone 2 or Zone 3 change, or another session on the same adapter drops thinking from the edit on", () => {
    const history = [user("u1", "Audit the repo"), round(1), round(2)];
    const warmed = (): AnthropicMessagesAdapter => {
      const adapter = new AnthropicMessagesAdapter({ modelId: "m" });
      adapter.serialize(projection(history.slice(0, 1)));
      adapter.serialize(projection(history.slice(0, 2)));
      adapter.serialize(projection(history));
      return adapter;
    };
    expect(signatures(warmed().serialize(projection(history)))).toEqual([
      "S1a",
      "S1b",
      "S2a",
      "S2b",
    ]);

    const compacted = warmed().serialize(
      projection([
        {
          kind: "compaction_summary",
          compactionId: "cmp-1",
          summaryText: "Audited.",
          provenanceTurnIds: [asTurnId("u1"), asTurnId("x1")],
          epistemicStatus: "derived",
        },
        round(2),
      ]),
    );
    expect(signatures(compacted)).toEqual([]);

    expect(
      signatures(warmed().serialize(projection(history, "P rev 2"))),
    ).toEqual([]);
    expect(
      signatures(
        warmed().serialize(
          projection(history, "P", {
            activePins: [],
            activeLessons: [],
            taskStubs: [
              {
                stubId: "stub-1",
                taskId: "task-1",
                outcome: "completed",
                summaryLine: "Done",
                archiveRefs: ["cairn://s/task-1"],
                status: "active",
                createdAt: 1,
                createdSeq: 1,
              },
            ],
          }),
        ),
      ),
    ).toEqual([]);

    // Two sessions sharing one adapter: each request follows the other session's.
    const shared = warmed();
    const other = [user("o1", "Other session"), round(9)];
    expect(signatures(shared.serialize(projection(other)))).toEqual([]);
    expect(signatures(shared.serialize(projection(history)))).toEqual([]);
  });
});

describe("R3-01 review 2: a round never gets back thinking an earlier request dropped", () => {
  type Wire = ReturnType<AnthropicMessagesAdapter["serialize"]>;
  type Entry = Record<string, unknown>;

  const user = (id: string, text = id): Entry => ({
    kind: "turn_group",
    turnId: asTurnId(id),
    turnGroup: {
      kind: "user_turn",
      turnId: asTurnId(id),
      content: [{ kind: "text", text }],
      timestamp: 1,
    },
  });
  const assistant = (id: string): Entry => ({
    kind: "turn_group",
    turnId: asTurnId(id),
    turnGroup: {
      kind: "assistant_turn",
      turnId: asTurnId(id),
      content: [{ kind: "text", text: id }],
      timestamp: 1,
    },
  });
  const projection = (entries: readonly Entry[], plan = "P") =>
    ({
      schemaVersion: 1,
      zone1Header: HEADER,
      zone2LivingPlan: { revision: 1, content: plan },
      zone3Survivors: null,
      primaryCacheBreakpoint: { afterZone: 2 },
      zone4WorkingMaterial: entries,
      prefixFingerprint: "sha256:r3-01-review-2",
    }) as never;

  /** A tool round; with `think`, its reply carried one thinking block `S<n>`. */
  function round(n: number, think = true, result = `result ${n}`): Entry {
    const parsed = parseAnthropicResponse(
      {
        stop_reason: "tool_use",
        content: [
          ...(think
            ? [{ type: "thinking", thinking: "", signature: `S${n}` }]
            : []),
          { type: "tool_use", id: `c${n}`, name: "read_file", input: {} },
        ],
      },
      { turnId: asTurnId(`x${n}`), timestamp: 2 },
    );
    return {
      kind: "turn_group",
      turnId: asTurnId(`x${n}`),
      turnGroup: parsed.toToolExchange([
        {
          kind: "tool_result",
          toolCallId: asToolCallId(`c${n}`),
          content: result,
        },
      ]),
    };
  }

  const signatures = (request: Wire): string[] =>
    request.messages.flatMap((m) =>
      m.content.flatMap((b) =>
        b.type === "thinking" ? [(b as { signature: string }).signature] : [],
      ),
    );

  test("a shorter request in between (another session's first turn) does not reset what was dropped", () => {
    const adapter = new AnthropicMessagesAdapter({ modelId: "m" });
    const u1 = user("u1", "Audit the repo");
    adapter.serialize(projection([u1]));
    adapter.serialize(projection([u1, round(1)]));
    adapter.serialize(projection([u1, round(1), round(2)]));
    adapter.serialize(projection([u1, round(1), round(2), round(3)]));
    const masked = adapter.serialize(
      projection([u1, round(1), round(2, true, "[masked]"), round(3)]),
    );
    expect(signatures(masked)).toEqual(["S1", "S2"]);
    adapter.serialize(projection([u1])); // same harness, same first prompt
    const next = adapter.serialize(
      projection([
        u1,
        round(1),
        round(2, true, "[masked]"),
        round(3),
        round(4),
      ]),
    );
    expect(signatures(next)).toEqual(["S1", "S2", "S4"]);
  });

  test("history first sent on a fresh instance keeps its early rounds without thinking", () => {
    const adapter = new AnthropicMessagesAdapter({ modelId: "m" });
    const u1 = user("u1", "Audit the repo");
    expect(
      signatures(adapter.serialize(projection([u1, round(1), round(2)]))),
    ).toEqual([]);
    expect(
      signatures(
        adapter.serialize(projection([u1, round(1), round(2), round(3)])),
      ),
    ).toEqual(["S3"]);
    adapter.serialize(projection([u1]));
    expect(
      signatures(
        adapter.serialize(
          projection([u1, round(1), round(2), round(3), round(4)]),
        ),
      ),
    ).toEqual(["S3", "S4"]);
  });

  test("fuzz: every thinking block is sent only after the exact prefix that produced it", () => {
    type Msg = Wire["messages"][number];
    const strip = (m: Msg): string =>
      JSON.stringify(
        {
          role: m.role,
          content: m.content.filter((b) => b.type !== "thinking"),
        },
        (k, v) => (k === "cache_control" ? undefined : v),
      );
    const headOf = (r: Wire): string =>
      JSON.stringify([r.system, r.tools], (k, v) =>
        k === "cache_control" ? undefined : v,
      );
    const thinkingSeq = (msgs: readonly Msg[]): string[] =>
      msgs.flatMap((m) =>
        m.content.flatMap((b) =>
          b.type === "thinking" ? [(b as { signature: string }).signature] : [],
        ),
      );

    let seed = 7;
    const rnd = (): number => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed / 2_147_483_648;
    };
    let invalid = 0;
    let checked = 0;
    for (let run = 0; run < 200; run += 1) {
      const adapter = new AnthropicMessagesAdapter({ modelId: "m" });
      const entries: Entry[] = [user("u0")];
      let plan = "P";
      let n = 0;
      // Where each signature was produced: the request's head, messages and thinking.
      const produced = new Map<
        string,
        { head: string; before: string[]; chain: string[] }
      >();
      for (let step = 0; step < 25; step += 1) {
        const request = adapter.serialize(projection(entries, plan)) as Wire;
        request.messages.forEach((m, i) => {
          for (const b of m.content) {
            if (b.type !== "thinking") continue;
            checked += 1;
            const origin = produced.get((b as { signature: string }).signature);
            const before = request.messages.slice(0, i);
            const chain = thinkingSeq(before);
            const prefixOk =
              origin !== undefined &&
              origin.head === headOf(request) &&
              JSON.stringify(before.map(strip)) ===
                JSON.stringify(origin.before);
            // Earlier blocks may be a dropped leading run, never a gap in the middle.
            const chainOk =
              origin !== undefined &&
              JSON.stringify(
                origin.chain.slice(origin.chain.length - chain.length),
              ) === JSON.stringify(chain);
            if (!prefixOk || !chainOk) invalid += 1;
          }
        });
        const r = rnd();
        if (r < 0.55) {
          n += 1;
          const think = rnd() < 0.7;
          if (think) {
            produced.set(`S${n}`, {
              head: headOf(request),
              before: request.messages.map(strip),
              chain: thinkingSeq(request.messages),
            });
          }
          entries.push(round(n, think, `r${n}`));
        } else if (r < 0.65) {
          entries.push(assistant(`a${step}`), user(`u${step}`));
        } else if (r < 0.75) {
          // Mask an earlier round's result (its thinking metadata stays).
          const idx = entries.findIndex(
            (e, k) =>
              k > 0 &&
              (e.turnGroup as { kind?: string } | undefined)?.kind ===
                "tool_exchange" &&
              rnd() < 0.3,
          );
          const target = entries[idx];
          if (idx > 0 && target !== undefined) {
            const group = target.turnGroup as {
              toolResults: readonly Record<string, unknown>[];
            };
            entries[idx] = {
              ...target,
              turnGroup: {
                ...group,
                toolResults: group.toolResults.map((x) => ({
                  ...x,
                  content: "[masked]",
                })),
              },
            };
          }
        } else if (r < 0.8) {
          plan = `${plan}!`;
        } else if (r < 0.9) {
          // Another session on the same adapter serialises its first turn.
          adapter.serialize(projection(entries.slice(0, 1), plan));
        } else {
          entries.push(user(`v${step}`));
        }
      }
    }
    expect(checked).toBeGreaterThan(500);
    expect(invalid).toBe(0);
  });
});
