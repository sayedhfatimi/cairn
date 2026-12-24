/**
 * Review 2026-12-24 R3-03: replayed thinking is counted in Zone 4 (settled shape 1, owner
 * answer A). The Anthropic adapter reports each tool round's thinking through
 * `ProviderAdapter.replayTexts`; core counts it in the compile pass, its priming list and
 * the Stage-2 reach check.
 */
import { describe, expect, test } from "bun:test";
import {
  AnthropicMessagesAdapter,
  type AnthropicMessagesRequest,
  parseAnthropicResponse,
} from "../../src/adapters/anthropic/index.js";
import {
  DeterministicSummarizer,
  InMemorySessionStore,
  ManualClock,
  MockProviderAdapter,
} from "../../src/adapters/memory/index.js";
import {
  type AtomicTurnGroup,
  asSessionId,
  asToolCallId,
  asTurnId,
  type CompileProjectionInput,
  ContextSession,
  compileProjection,
  createSequentialIdGenerator,
  DEFAULT_BUDGET_CONFIG,
  type HarnessHeader,
  type ProviderAdapter,
  type ToolExchangeGroup,
} from "../../src/core/index.js";

const HEADER: HarnessHeader = { systemPrompt: "Replay counting harness." };

const tokens = (text: string): number => Math.ceil(text.length / 4);

/** A tool round whose reply thought `thinking` (signed `signature`) before calling read_file. */
function thinkingRound(
  n: number,
  thinking: string,
  signature: string,
): ToolExchangeGroup {
  const callId = `call-${n}`;
  return parseAnthropicResponse(
    {
      stop_reason: "tool_use",
      content: [
        { type: "thinking", thinking, signature },
        { type: "text", text: `Reading ${n}.` },
        { type: "redacted_thinking", data: `REDACTED-${n}` },
        {
          type: "tool_use",
          id: callId,
          name: "read_file",
          input: { path: `f${n}.ts` },
        },
      ],
    },
    { turnId: asTurnId(`x-${n}`), timestamp: 10 + n },
  ).toToolExchange([
    {
      kind: "tool_result",
      toolCallId: asToolCallId(callId),
      content: `body ${n}`,
    },
  ]);
}

/** The same adapter without `replayTexts` (as an adapter written before it existed). */
function withoutReplay(
  adapter: AnthropicMessagesAdapter,
): ProviderAdapter<AnthropicMessagesRequest> {
  return {
    id: adapter.id,
    modelId: adapter.modelId,
    capabilities: adapter.capabilities,
    countTokens: (text) => adapter.countTokens(text),
    serialize: (projection) => adapter.serialize(projection),
  };
}

async function openSession(
  provider: ProviderAdapter<AnthropicMessagesRequest>,
  options: { readonly compactionThreshold: number },
) {
  const clock = new ManualClock(1_000);
  const session = await ContextSession.open({
    sessionId: asSessionId("sess-replay"),
    store: new InMemorySessionStore(),
    provider,
    summarizer: new DeterministicSummarizer(),
    clock,
    idGenerator: createSequentialIdGenerator(),
    budget: {
      ...DEFAULT_BUDGET_CONFIG,
      outputReserve: 1_000,
      minWorkingHeadroom: 1_000,
      compactionThreshold: options.compactionThreshold,
      compactionKeepRecentTurns: 1,
    },
  });
  return { session, clock };
}

async function recordRounds(
  session: ContextSession<AnthropicMessagesRequest>,
  clock: ManualClock,
  count: number,
  thinkingChars: number,
): Promise<string[]> {
  const replayed: string[] = [];
  await session.recordTurn({
    kind: "user_turn",
    turnId: asTurnId("u-0"),
    content: [{ kind: "text", text: "Audit the files." }],
    timestamp: clock.advance(10),
  });
  for (let n = 1; n <= count; n += 1) {
    const thinking = `${n}:${"T".repeat(thinkingChars)}`;
    const round = thinkingRound(n, thinking, `SIG-${n}`);
    await session.recordTurn({ ...round, timestamp: clock.advance(10) });
    replayed.push(thinking, `SIG-${n}`, `REDACTED-${n}`);
  }
  return replayed;
}

describe("AnthropicMessagesAdapter.replayTexts", () => {
  const adapter = new AnthropicMessagesAdapter({ modelId: "claude-test" });

  test("lists each thinking block's text and signature and each redacted block's data", () => {
    expect(adapter.replayTexts(thinkingRound(1, "plan", "SIG-1"))).toEqual([
      "plan",
      "SIG-1",
      "REDACTED-1",
    ]);
  });

  test("nothing for a turn that carries no thinking, or a malformed layout", () => {
    const user: AtomicTurnGroup = {
      kind: "user_turn",
      turnId: asTurnId("u"),
      content: [{ kind: "text", text: "hi" }],
      timestamp: 1,
    };
    expect(adapter.replayTexts(user)).toEqual([]);
    const round = thinkingRound(1, "plan", "SIG-1");
    const [use, ...rest] = round.toolUses;
    expect(
      adapter.replayTexts({
        ...round,
        toolUses: [
          {
            ...(use as (typeof round.toolUses)[number]),
            providerMetadata: { anthropicThinking: [{ type: "thinking" }] },
          },
          ...rest,
        ],
      }),
    ).toEqual([]);
    const { providerMetadata: _dropped, ...bare } = use as NonNullable<
      typeof use
    >;
    expect(adapter.replayTexts({ ...round, toolUses: [bare] })).toEqual([]);
  });
});

describe("R3-03: replayed thinking counts in Zone 4", () => {
  test("20 thinking rounds: zone4WorkingMaterial grows by the replayed thinking's tokens", async () => {
    const counted = new AnthropicMessagesAdapter({ modelId: "claude-test" });
    const plain = new AnthropicMessagesAdapter({ modelId: "claude-test" });
    const results = [];
    let replayed: string[] = [];
    for (const provider of [counted, withoutReplay(plain)]) {
      const { session, clock } = await openSession(provider, {
        compactionThreshold: 10_000_000,
      });
      replayed = await recordRounds(session, clock, 20, 20_000);
      const prepared = await session.prepareRequest(HEADER);
      if (prepared.status !== "ready") throw new Error("blocked");
      results.push(prepared.telemetry);
    }
    const [withReplay, without] = results;
    const replayTokens = replayed.reduce((sum, t) => sum + tokens(t), 0);
    expect(replayTokens).toBeGreaterThan(100_000);
    expect(
      (withReplay?.zoneTokens.zone4WorkingMaterial ?? 0) -
        (without?.zoneTokens.zone4WorkingMaterial ?? 0),
    ).toBe(replayTokens);
    expect(
      (withReplay?.zoneTokens.totalInput ?? 0) -
        (without?.zoneTokens.totalInput ?? 0),
    ).toBe(replayTokens);
  });

  test("the overflow check sees it: relief runs for a window the rendered turns fit in", async () => {
    const window = 60_000;
    const counted = new AnthropicMessagesAdapter({
      modelId: "claude-test",
      maxContextWindow: window,
    });
    const { session, clock } = await openSession(counted, {
      compactionThreshold: 10_000_000,
    });
    await recordRounds(session, clock, 20, 20_000);
    const prepared = await session.prepareRequest(HEADER);
    expect(prepared.status).toBe("ready");
    expect(session.state.compactions.length).toBeGreaterThan(0);
    if (prepared.status === "ready") {
      expect(prepared.telemetry.zoneTokens.totalInput).toBeLessThanOrEqual(
        window - 1_000,
      );
    }

    // Before: the ~100K replayed tokens went unseen and nothing was relieved.
    const plain = withoutReplay(
      new AnthropicMessagesAdapter({
        modelId: "claude-test",
        maxContextWindow: window,
      }),
    );
    const before = await openSession(plain, {
      compactionThreshold: 10_000_000,
    });
    await recordRounds(before.session, before.clock, 20, 20_000);
    expect((await before.session.prepareRequest(HEADER)).status).toBe("ready");
    expect(before.session.state.compactions).toHaveLength(0);
  });

  test("Stage 2 runs when compacting the thinking rounds gets under the threshold", async () => {
    const counted = new AnthropicMessagesAdapter({ modelId: "claude-test" });
    const { session, clock } = await openSession(counted, {
      compactionThreshold: 3_000,
    });
    await recordRounds(session, clock, 6, 4_000);
    const prepared = await session.prepareRequest(HEADER);
    expect(prepared.status).toBe("ready");
    expect(session.state.compactions.length).toBeGreaterThan(0);
    if (prepared.status === "ready") {
      expect(prepared.telemetry.zoneTokens.zone4WorkingMaterial).toBeLessThan(
        3_000,
      );
    }
  });

  test("an adapter without replayTexts counts as before (no Stage 2: the rendered turns are under the threshold)", async () => {
    const plain = withoutReplay(
      new AnthropicMessagesAdapter({ modelId: "claude-test" }),
    );
    const { session, clock } = await openSession(plain, {
      compactionThreshold: 3_000,
    });
    await recordRounds(session, clock, 6, 4_000);
    const prepared = await session.prepareRequest(HEADER);
    expect(prepared.status).toBe("ready");
    expect(session.state.compactions).toHaveLength(0);
  });

  test("compileProjection counts replayTexts only when given, for uncompacted turns", async () => {
    const mock = new MockProviderAdapter();
    const { session, clock } = await openSession(
      mock as unknown as ProviderAdapter<AnthropicMessagesRequest>,
      { compactionThreshold: 10_000_000 },
    );
    const replayed = await recordRounds(session, clock, 2, 400);
    const input: CompileProjectionInput = {
      state: session.state,
      harnessHeader: HEADER,
      capabilities: mock.capabilities,
      modelId: mock.modelId,
      now: clock.now(),
      countTokens: tokens,
    };
    const adapter = new AnthropicMessagesAdapter({ modelId: "claude-test" });
    const base = compileProjection(input);
    const withReplay = compileProjection({
      ...input,
      replayTexts: (turn) => adapter.replayTexts(turn),
    });
    expect(
      withReplay.telemetry.zoneTokens.zone4WorkingMaterial -
        base.telemetry.zoneTokens.zone4WorkingMaterial,
    ).toBe(replayed.reduce((sum, t) => sum + tokens(t), 0));
  });
});
