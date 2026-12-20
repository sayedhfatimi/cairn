import { describe, expect, test } from "bun:test";
import {
  type AnthropicSdkClientLike,
  runAnthropicSdkTurn,
} from "../../examples/sdk/anthropic-sdk.js";
import {
  type OpenAIResponseStreamEventLike,
  type OpenAISdkClientLike,
  runOpenAISdkTurn,
} from "../../examples/sdk/openai-sdk.js";
import {
  runVercelAiSdkTurn,
  VercelAiProjectionAdapter,
  type VercelAiSdkLike,
} from "../../examples/sdk/vercel-ai-sdk.js";
import {
  AnthropicMessagesAdapter,
  type AnthropicMessagesRequest,
  type AnthropicMessagesResponse,
  parseAnthropicResponse,
} from "../../src/adapters/anthropic/index.js";
import {
  DeterministicSummarizer,
  InMemorySessionStore,
  ManualClock,
} from "../../src/adapters/memory/index.js";
import {
  OpenAIResponsesAdapter,
  type OpenAIResponsesRequest,
  type OpenAIResponsesResponse,
} from "../../src/adapters/openai/index.js";
import {
  asCompactionId,
  asPinId,
  asProposalId,
  asRestoreId,
  asSessionId,
  asTaskId,
  asToolCallId,
  asTurnId,
  CAIRN_SCHEMA_VERSION,
  ContextSession,
  DEFAULT_BUDGET_CONFIG,
  type HarnessHeader,
  makeArchiveRef,
  type RequestProjection,
} from "../../src/core/index.js";

const HEADER: HarnessHeader = {
  systemPrompt: "SDK integration test assistant.",
  standingRules: ["Always preserve settled Pins."],
  toolDefinitions: [
    {
      name: "read_file",
      description: "Read a file",
      inputSchema: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
    },
  ],
};

describe("Host SDK integration examples (examples/sdk/*)", () => {
  test("Anthropic SDK loop: streams text deltas, executes tool calls via parseAnthropicResponse + toToolExchange, and records cache telemetry", async () => {
    const seenRequests: AnthropicMessagesRequest[] = [];
    const streamedDeltas: string[] = [];
    let callCount = 0;

    const fakeClient: AnthropicSdkClientLike = {
      messages: {
        async create(req) {
          seenRequests.push(req);
          throw new Error("Expected stream() path when onTextDelta is set");
        },
        stream(req) {
          seenRequests.push(req);
          callCount += 1;
          const isStep1 = callCount === 1;
          const response: AnthropicMessagesResponse = isStep1
            ? {
                content: [
                  { type: "text", text: "Checking file." },
                  {
                    type: "tool_use",
                    id: "toolu_1",
                    name: "read_file",
                    input: { path: "src/auth.ts" },
                  },
                ],
                stop_reason: "tool_use",
                usage: {
                  input_tokens: 150,
                  output_tokens: 20,
                  cache_read_input_tokens: 100,
                },
              }
            : {
                content: [{ type: "text", text: "Verified JWT HS256 check." }],
                stop_reason: "end_turn",
                usage: {
                  input_tokens: 180,
                  output_tokens: 12,
                  cache_read_input_tokens: 100,
                },
              };

          return {
            on(_event, listener) {
              listener(
                isStep1 ? "Checking file." : "Verified JWT HS256 check.",
              );
            },
            async finalMessage() {
              return response;
            },
          };
        },
      },
    };

    const session = await ContextSession.open({
      sessionId: asSessionId("sdk-ant"),
      store: new InMemorySessionStore(),
      provider: new AnthropicMessagesAdapter({
        modelId: "claude-sonnet-5-5",
        maxTokens: 256,
      }),
      summarizer: new DeterministicSummarizer(),
    });
    await session.updatePlan("Audit auth.ts", "Initial scope");

    const out = await runAnthropicSdkTurn({
      client: fakeClient,
      session,
      header: HEADER,
      userMessage: "Audit src/auth.ts",
      onTextDelta: (d) => streamedDeltas.push(d),
      executeTool: async (use) => {
        const input = use.input as { readonly path?: string };
        return `file(${String(input.path)}): export const ALG = "HS256";`;
      },
    });

    expect(out.status).toBe("completed");
    expect(out.toolStepsExecuted).toBe(1);
    expect(out.text).toBe("Verified JWT HS256 check.");
    expect(streamedDeltas).toEqual([
      "Checking file.",
      "Verified JWT HS256 check.",
    ]);
    // Both steps share byte-identical Zone 1-3 system blocks!
    expect(seenRequests).toHaveLength(2);
    expect(seenRequests[0]?.system).toEqual(seenRequests[1]?.system);
    expect(session.inspect().cumulativeUsage.cacheReadTokens).toBe(200);
  });

  test("OpenAI SDK (Responses API) loop: streams SSE events, runs tool calls, and keeps Zones 1-3 stable", async () => {
    const seenRequests: OpenAIResponsesRequest[] = [];
    const streamedDeltas: string[] = [];
    let callCount = 0;

    async function* makeStream(
      events: readonly OpenAIResponseStreamEventLike[],
    ): AsyncIterable<OpenAIResponseStreamEventLike> {
      for (const ev of events) {
        yield ev;
      }
    }

    const fakeClient: OpenAISdkClientLike = {
      responses: {
        create: ((
          params: OpenAIResponsesRequest & { readonly stream?: boolean },
        ) => {
          seenRequests.push(params);
          callCount += 1;
          if (callCount === 1) {
            const resp1: OpenAIResponsesResponse = {
              output: [
                {
                  type: "function_call",
                  call_id: "fc_1",
                  name: "read_file",
                  arguments: JSON.stringify({ path: "src/retry.ts" }),
                },
              ],
              usage: {
                input_tokens: 200,
                output_tokens: 18,
                input_tokens_details: { cached_tokens: 128 },
              },
            };
            return Promise.resolve(
              makeStream([{ type: "response.completed", response: resp1 }]),
            );
          }
          const resp2: OpenAIResponsesResponse = {
            output: [
              {
                type: "message",
                content: [{ type: "output_text", text: "Retries cap at 3." }],
              },
            ],
            usage: {
              input_tokens: 230,
              output_tokens: 9,
              input_tokens_details: { cached_tokens: 128 },
            },
          };
          return Promise.resolve(
            makeStream([
              { type: "response.output_text.delta", delta: "Retries " },
              { type: "response.output_text.delta", delta: "cap at 3." },
              { type: "response.completed", response: resp2 },
            ]),
          );
        }) as OpenAISdkClientLike["responses"]["create"],
      },
    };

    const session = await ContextSession.open({
      sessionId: asSessionId("sdk-oai"),
      store: new InMemorySessionStore(),
      provider: new OpenAIResponsesAdapter({
        modelId: "gpt-4o-mini",
        maxOutputTokens: 256,
        promptCacheKey: "sdk-test-oai",
      }),
      summarizer: new DeterministicSummarizer(),
    });

    const out = await runOpenAISdkTurn({
      client: fakeClient,
      session,
      header: HEADER,
      userMessage: "Check retry limit",
      stream: true,
      onTextDelta: (d) => streamedDeltas.push(d),
      executeTool: async () => "export const MAX_RETRIES = 3;",
    });

    expect(out.status).toBe("completed");
    expect(out.toolStepsExecuted).toBe(1);
    expect(out.text).toBe("Retries cap at 3.");
    expect(streamedDeltas).toEqual(["Retries ", "cap at 3."]);
    expect(seenRequests).toHaveLength(2);
    expect(seenRequests[0]?.prompt_cache_key).toBe("sdk-test-oai");
    expect(session.inspect().cumulativeUsage.cacheReadTokens).toBe(256);
  });

  test("Vercel AI SDK integration: projects 4 zones via VercelAiProjectionAdapter, streams text, records tool steps, and prunes on closeTask", async () => {
    const capturedSystems: string[] = [];
    const capturedMessageCounts: number[] = [];
    const deltas: string[] = [];

    const fakeSdk: VercelAiSdkLike = {
      streamText(params) {
        capturedSystems.push(params.system);
        capturedMessageCounts.push(params.messages.length);
        async function* gen(): AsyncIterable<string> {
          yield "Plan ";
          yield "acknowledged.";
        }
        return {
          textStream: gen(),
          text: Promise.resolve("Plan acknowledged."),
          steps: Promise.resolve([
            {
              text: "Reading config.",
              toolCalls: [
                {
                  toolCallId: "vai_1",
                  toolName: "read_file",
                  args: { path: "package.json" },
                },
              ],
              toolResults: [{ toolCallId: "vai_1", result: '{"name":"demo"}' }],
            },
          ]),
          usage: Promise.resolve({
            inputTokens: 160,
            outputTokens: 14,
            cachedInputTokens: 96,
          }),
        };
      },
    };

    const session = await ContextSession.open({
      sessionId: asSessionId("sdk-vercel"),
      store: new InMemorySessionStore(),
      provider: new VercelAiProjectionAdapter({ modelId: "claude-sonnet-5-5" }),
      summarizer: new DeterministicSummarizer(),
    });
    await session.updatePlan("Build SDK examples", "Initial plan");
    await session.pin({ kind: "verbatim", content: "ZERO_DEPS_INVARIANT" });

    const out1 = await runVercelAiSdkTurn({
      sdk: fakeSdk,
      model: { provider: "mock" },
      session,
      header: HEADER,
      userMessage: "Start task 1",
      onTextDelta: (d) => deltas.push(d),
    });

    expect(out1.status).toBe("completed");
    expect(out1.toolStepsExecuted).toBe(1);
    expect(deltas).toEqual(["Plan ", "acknowledged."]);
    expect(capturedSystems[0]).toContain("<living_plan");
    expect(session.inspect().cumulativeUsage.cacheReadTokens).toBe(96);

    // Close task -> promotes ZERO_DEPS_INVARIANT to Zone 3 system prefix and resets Zone 4 messages
    await session.closeTask({
      outcome: "completed",
      stubLine: "Task 1 done",
    });
    await session.startTask("Task 2");

    await runVercelAiSdkTurn({
      sdk: fakeSdk,
      model: { provider: "mock" },
      session,
      header: HEADER,
      userMessage: "Start task 2",
      onTextDelta: () => {},
    });

    expect(capturedSystems[1]).toContain("ZERO_DEPS_INVARIANT");
    // Zone 4 was pruned down to just the 1 new Task 2 user message!
    expect(capturedMessageCounts[1]).toBe(1);
  });

  test("SDK edge cases: Anthropic nullable cache usage, strict maxToolSteps cap, blocked status, OpenAI incomplete/failed streams, and Vercel AI v5/tool-only/Zone4 coverage", async () => {
    // 1. Anthropic SDK nullable cache_read_input_tokens / cache_creation_input_tokens
    const parsedNullCache = parseAnthropicResponse(
      {
        content: [{ type: "text", text: "OK" }],
        usage: {
          input_tokens: 50,
          output_tokens: 5,
          cache_read_input_tokens: null,
          cache_creation_input_tokens: null,
        },
      },
      { turnId: asTurnId("null-cache-1"), timestamp: 1_000 },
    );
    expect(parsedNullCache.usage).toEqual({
      inputTokens: 50,
      outputTokens: 5,
    });

    // 2. maxToolSteps cap strictly executes at most maxToolSteps tool calls (not maxToolSteps + 1)
    let antToolsRun = 0;
    const alwaysToolAnt: AnthropicSdkClientLike = {
      messages: {
        async create() {
          return {
            content: [
              {
                type: "tool_use",
                id: `toolu_${antToolsRun + 1}`,
                name: "read_file",
                input: { path: "a.ts" },
              },
            ],
            stop_reason: "tool_use",
          };
        },
      },
    };
    const antSession = await ContextSession.open({
      sessionId: asSessionId("sdk-max-ant"),
      store: new InMemorySessionStore(),
      provider: new AnthropicMessagesAdapter({
        modelId: "claude-sonnet-5-5",
        maxTokens: 128,
      }),
      summarizer: new DeterministicSummarizer(),
    });
    await expect(
      runAnthropicSdkTurn({
        client: alwaysToolAnt,
        session: antSession,
        header: HEADER,
        userMessage: "Loop forever",
        maxToolSteps: 1,
        executeTool: async () => {
          antToolsRun += 1;
          return "ok";
        },
      }),
    ).rejects.toThrow("Exceeded maxToolSteps (1)");
    expect(antToolsRun).toBe(1);

    // 3. Cold-cache blocked status returned cleanly without invoking SDK
    const clock = new ManualClock(1_000);
    const blockedSession = await ContextSession.open({
      sessionId: asSessionId("sdk-blocked"),
      store: new InMemorySessionStore(),
      provider: new OpenAIResponsesAdapter({
        modelId: "gpt-4o-mini",
        cacheTTLMs: 5_000,
      }),
      summarizer: new DeterministicSummarizer(),
      coldCacheMode: "confirm",
      budget: { ...DEFAULT_BUDGET_CONFIG, coldCacheThresholdTokens: 1 },
      clock,
    });
    await blockedSession.recordTurn({
      kind: "user_turn",
      turnId: asTurnId("seed-u1"),
      content: [{ kind: "text", text: "Substantial working material turn." }],
      timestamp: clock.now(),
    });
    await blockedSession.prepareRequest(HEADER, [
      { kind: "text", text: "Seed" },
    ]);
    clock.advance(60_000);
    let oaiCalled = false;
    const oaiBlockedOutcome = await runOpenAISdkTurn({
      client: {
        responses: {
          create: (() => {
            oaiCalled = true;
            throw new Error("Should not call SDK when blocked");
          }) as OpenAISdkClientLike["responses"]["create"],
        },
      },
      session: blockedSession,
      header: HEADER,
      userMessage: "After overnight idle",
    });
    expect(oaiBlockedOutcome.status).toBe("blocked");
    expect(oaiBlockedOutcome.blockReason).toContain("ColdCacheConfirmation");
    expect(oaiCalled).toBe(false);

    // 4. OpenAI stream handles response.incomplete (preserves usage) and throws on response.failed
    async function* streamEvents(
      events: readonly OpenAIResponseStreamEventLike[],
    ): AsyncIterable<OpenAIResponseStreamEventLike> {
      for (const ev of events) {
        yield ev;
      }
    }
    const oaiStreamSession = await ContextSession.open({
      sessionId: asSessionId("sdk-oai-stream-edge"),
      store: new InMemorySessionStore(),
      provider: new OpenAIResponsesAdapter({ modelId: "gpt-4o-mini" }),
      summarizer: new DeterministicSummarizer(),
    });
    const incompleteOut = await runOpenAISdkTurn({
      client: {
        responses: {
          create: (() =>
            Promise.resolve(
              streamEvents([
                { type: "response.output_text.delta", delta: "Partial" },
                {
                  type: "response.incomplete",
                  response: {
                    output_text: "Partial",
                    usage: { input_tokens: 40, output_tokens: 10 },
                  },
                },
              ]),
            )) as OpenAISdkClientLike["responses"]["create"],
        },
      },
      session: oaiStreamSession,
      header: HEADER,
      userMessage: "Long output",
      stream: true,
    });
    expect(incompleteOut.status).toBe("completed");
    expect(incompleteOut.text).toBe("Partial");
    expect(oaiStreamSession.inspect().cumulativeUsage.inputTokens).toBe(40);

    await expect(
      runOpenAISdkTurn({
        client: {
          responses: {
            create: (() =>
              Promise.resolve(
                streamEvents([
                  {
                    type: "response.failed",
                    response: { error: { message: "Rate limit exceeded" } },
                  },
                ]),
              )) as OpenAISdkClientLike["responses"]["create"],
          },
        },
        session: oaiStreamSession,
        header: HEADER,
        userMessage: "Fail now",
        stream: true,
      }),
    ).rejects.toThrow("Rate limit exceeded");

    // 5. Vercel AI SDK v5 (input/output), undefined void tool result, single-step dedup, and tool-only usage retention
    let capturedMaxSteps: number | undefined;
    const v5Sdk: VercelAiSdkLike = {
      async generateText(params) {
        capturedMaxSteps = params.maxSteps;
        return {
          text: "Running check...",
          steps: [
            {
              text: "Running check...",
              toolCalls: [
                {
                  toolCallId: "v5_call_1",
                  toolName: "notify",
                  input: { channel: "ops" },
                },
              ],
              toolResults: [
                {
                  toolCallId: "v5_call_1",
                  output: undefined,
                },
              ],
            },
          ],
          usage: {
            inputTokens: 120,
            outputTokens: 15,
            cachedInputTokens: 80,
          },
        };
      },
    };
    const v5Session = await ContextSession.open({
      sessionId: asSessionId("sdk-vercel-v5"),
      store: new InMemorySessionStore(),
      provider: new VercelAiProjectionAdapter({ modelId: "claude-sonnet-5-5" }),
      summarizer: new DeterministicSummarizer(),
    });
    const v5Out = await runVercelAiSdkTurn({
      sdk: v5Sdk,
      model: { provider: "mock" },
      session: v5Session,
      header: HEADER,
      userMessage: "Notify ops",
      maxSteps: 4,
    });
    expect(capturedMaxSteps).toBe(4);
    expect(v5Out.status).toBe("completed");
    expect(v5Out.toolStepsExecuted).toBe(1);
    // Single-step text+tool was NOT duplicated into an extra assistant_turn, AND usage was preserved!
    expect(v5Session.state.turns.size).toBe(2); // user_turn + tool_exchange
    expect(v5Session.inspect().cumulativeUsage.cacheReadTokens).toBe(80);

    // 6. VercelAiProjectionAdapter serializes all 6 Zone 4 entry variants & wraps array tool inputs
    const adapter = new VercelAiProjectionAdapter({ modelId: "mock-v4" });
    const fullProjection: RequestProjection = {
      schemaVersion: CAIRN_SCHEMA_VERSION,
      zone1Header: HEADER,
      zone2LivingPlan: null,
      zone3Survivors: null,
      zone4WorkingMaterial: [
        {
          kind: "turn_group",
          turnId: asTurnId("z4-tool"),
          turnGroup: {
            kind: "tool_exchange",
            turnId: asTurnId("z4-tool"),
            toolUses: [
              {
                kind: "tool_use",
                toolCallId: asToolCallId("arr-call"),
                name: "batch",
                input: [1, 2, 3],
              },
            ],
            toolResults: [
              {
                kind: "tool_result",
                toolCallId: asToolCallId("arr-call"),
                content: "done",
              },
            ],
            timestamp: 100,
          },
        },
        {
          kind: "in_place_pin",
          pinId: asPinId("p1"),
          pinKind: "verbatim",
          content: "Pin text",
        },
        {
          kind: "compaction_summary",
          compactionId: asCompactionId("cmp_1"),
          summaryText: "Compacted",
          provenanceTurnIds: [asTurnId("t0")],
          epistemicStatus: "derived",
        },
        {
          kind: "restored_span",
          restoreId: asRestoreId("res_1"),
          archiveRef: makeArchiveRef(asSessionId("s1"), asTaskId("t1")),
          sourceTaskId: asTaskId("t1"),
          content: "Archived content",
        },
        {
          kind: "provisional_proposal",
          proposalId: asProposalId("prop_1"),
          proposalKind: "pin",
          marker: "[PROVISIONAL — UNAPPROVED]",
          content: "Draft pin",
        },
        {
          kind: "pending_input",
          content: [{ kind: "text", text: "Next question" }],
        },
      ],
      primaryCacheBreakpoint: { afterZone: 1 },
      prefixFingerprint: "abc",
    };
    const wire = adapter.serialize(fullProjection);
    expect(adapter.validateWireRequest(wire)).toEqual([]);
    expect(wire.messages).toHaveLength(7); // assistant tool-call + tool result + 5 user entries
    const assistantMsg = wire.messages[0];
    expect(assistantMsg?.role).toBe("assistant");
    if (
      assistantMsg?.role === "assistant" &&
      Array.isArray(assistantMsg.content)
    ) {
      const toolCallPart = assistantMsg.content[0];
      expect(toolCallPart?.type).toBe("tool-call");
      if (toolCallPart?.type === "tool-call") {
        expect(toolCallPart.args).toEqual({ value: [1, 2, 3] });
      }
    }
  });
});
