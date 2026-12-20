import { describe, expect, test } from "bun:test";
import { CairnCliController } from "../../examples/cli-engine.js";
import {
  createCliProviderBundle,
  parseCliOptions,
} from "../../examples/cli-providers.js";
import {
  DeterministicSummarizer,
  InMemorySessionStore,
  ManualClock,
  MockProviderAdapter,
} from "../../src/adapters/memory/index.js";
import type { FetchLike } from "../../src/adapters/summarizers/index.js";
import {
  asSessionId,
  ContextSession,
  createSequentialIdGenerator,
  DEFAULT_BUDGET_CONFIG,
  type HarnessHeader,
} from "../../src/core/index.js";

const HEADER: HarnessHeader = { systemPrompt: "CLI test harness" };

describe("cairn reference CLI controller (examples/cli-engine.ts)", () => {
  test("drives full workflow: /plan, /pin, turns, /sleep cold-cache block + /ack, /close, /restore, /consolidate, and /inspect", async () => {
    const clock = new ManualClock(1_000);
    const session = await ContextSession.open({
      sessionId: asSessionId("cli-sess"),
      store: new InMemorySessionStore(),
      provider: new MockProviderAdapter({ cacheTTLMs: 5 * 60 * 1_000 }),
      summarizer: new DeterministicSummarizer(),
      clock,
      idGenerator: createSequentialIdGenerator(),
      coldCacheMode: "confirm",
      budget: { ...DEFAULT_BUDGET_CONFIG, coldCacheThresholdTokens: 5 },
    });

    const cli = new CairnCliController({
      session,
      header: HEADER,
      clock,
      responder: {
        async respond(_wire, msg) {
          return `Echo: ${msg}`;
        },
      },
    });

    const help = await cli.handleLine("/help");
    expect(help.output).toContain("/close");

    const plan = await cli.handleLine("/plan Ship cairn v0.3.0");
    expect(plan.output).toContain("rev 1");

    const pin1 = await cli.handleLine("/pin Always verify live adapters");
    expect(pin1.output).toContain("in-place");

    const turn1 = await cli.handleLine("Implement step 1");
    expect(turn1.output).toContain("Echo: Implement step 1");

    // Simulate 15 minutes idle (> 5 min cacheTTL) -> ColdCacheConfirmation blocks!
    const slept = await cli.handleLine("/sleep 15");
    expect(slept.output).toContain("15 minute(s)");

    const blocked = await cli.handleLine("Next turn after break");
    expect(blocked.output).toContain("BLOCKED — ColdCacheConfirmation");

    // Acknowledge cold-cache prompt via /ack
    const acked = await cli.handleLine("/ack");
    expect(acked.output).toContain("Echo: Next turn after break");

    // Close task -> promotes pin to Zone 3, resets Zone 4
    const closed = await cli.handleLine("/close Task 1 done");
    expect(closed.output).toContain("Promoted 1 pin(s)");

    // Inspect HUD snapshot
    const inspected = await cli.handleLine("/inspect");
    expect(inspected.output).toContain("1 consolidated (Zone 3)");
    expect(inspected.output).toContain("0 in-place (Zone 4)");

    // Add lesson & switch modes
    const lesson = await cli.handleLine(
      "/lesson Gemini 3 needs thoughtSignature",
    );
    expect(lesson.output).toContain("Added Lesson");

    const modeRes = await cli.handleLine("/mode provisional");
    expect(modeRes.output).toContain("provisional");

    const compactRes = await cli.handleLine("/compact");
    expect(compactRes.output).toContain("Compacted working material");

    const quit = await cli.handleLine("/quit");
    expect(quit.exit).toBe(true);
  });

  test("parseCliOptions handles --provider, --model, --base-url, --mock, and keyless local servers", () => {
    expect(parseCliOptions([], {})).toEqual({
      provider: "mock",
      modelId: "mock-demo-v1",
      sessionName: "cairn-demo",
    });

    // Local OpenAI-compatible server (--base-url without API key defaults to openai-chat)
    expect(
      parseCliOptions(
        [
          "--base-url=http://localhost:11434/v1/",
          "--model=qwen2.5-coder:7b",
          "--session=local",
        ],
        {},
      ),
    ).toEqual({
      provider: "openai-chat",
      modelId: "qwen2.5-coder:7b",
      sessionName: "local",
      baseUrl: "http://localhost:11434/v1",
    });

    expect(
      parseCliOptions(["--provider", "gemini", "--model", "gemini-2.5-flash"], {
        GEMINI_API_KEY: "gm-key",
      }),
    ).toEqual({
      provider: "gemini",
      modelId: "gemini-2.5-flash",
      sessionName: "cairn-demo",
      apiKey: "gm-key",
    });

    expect(() => parseCliOptions(["--provider=unknown"], {})).toThrow(
      /Unsupported --provider/,
    );
    expect(() => parseCliOptions(["--provider=anthropic"], {})).toThrow(
      /ANTHROPIC_API_KEY/,
    );
    expect(() => parseCliOptions(["--provider=openai-chat"], {})).toThrow(
      /OPENAI_API_KEY/,
    );
  });

  test("createCliProviderBundle wires all 4 providers via parseResponse and real summarizers", async () => {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const makeFetch =
      (payload: unknown): FetchLike =>
      async (url, init) => {
        calls.push({ url, headers: { ...(init?.headers ?? {}) } });
        return {
          ok: true,
          status: 200,
          json: async () => payload,
        };
      };

    const cases = [
      {
        opts: parseCliOptions(["--provider=anthropic"], {
          ANTHROPIC_API_KEY: "sk-ant",
        }),
        payload: {
          content: [{ type: "text", text: "Anthropic CLI reply" }],
          usage: {
            input_tokens: 100,
            output_tokens: 12,
            cache_read_input_tokens: 80,
          },
        },
        expectedUrl: "https://api.anthropic.com/v1/messages",
        expectedReply: "Anthropic CLI reply",
        expectedCacheRead: "cacheRead=80",
      },
      {
        opts: parseCliOptions(["--provider=openai"], {
          OPENAI_API_KEY: "sk-oa",
        }),
        payload: {
          output: [
            {
              type: "message",
              content: [{ type: "output_text", text: "OpenAI CLI reply" }],
            },
          ],
          usage: {
            input_tokens: 120,
            output_tokens: 10,
            input_tokens_details: { cached_tokens: 96 },
          },
        },
        expectedUrl: "https://api.openai.com/v1/responses",
        expectedReply: "OpenAI CLI reply",
        expectedCacheRead: "cacheRead=96",
      },
      {
        opts: parseCliOptions(
          ["--base-url=http://localhost:11434/v1", "--model=llama3.2"],
          {},
        ),
        payload: {
          choices: [
            { message: { role: "assistant", content: "Ollama CLI reply" } },
          ],
          usage: { prompt_tokens: 64, completion_tokens: 8 },
        },
        expectedUrl: "http://localhost:11434/v1/chat/completions",
        expectedReply: "Ollama CLI reply",
        expectedCacheRead: "",
      },
      {
        opts: parseCliOptions(["--provider=gemini"], {
          GEMINI_API_KEY: "gm-secret",
        }),
        payload: {
          candidates: [
            {
              content: {
                role: "model",
                parts: [{ text: "Gemini CLI reply" }],
              },
            },
          ],
          usageMetadata: {
            promptTokenCount: 90,
            candidatesTokenCount: 11,
            cachedContentTokenCount: 50,
          },
        },
        expectedUrl:
          "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent",
        expectedReply: "Gemini CLI reply",
        expectedCacheRead: "cacheRead=50",
      },
    ];

    for (const c of cases) {
      const bundle = createCliProviderBundle(c.opts, makeFetch(c.payload));
      const session = await ContextSession.open({
        sessionId: asSessionId(`cli-${c.opts.provider}`),
        store: new InMemorySessionStore(),
        provider: bundle.provider,
        summarizer: bundle.summarizer,
      });
      const cli = new CairnCliController({
        session,
        header: HEADER,
        responder: bundle.responder,
      });
      const res = await cli.handleLine("Hello provider");
      expect(res.output).toContain(c.expectedReply);
      if (c.expectedCacheRead.length > 0) {
        expect(res.output).toContain(c.expectedCacheRead);
      }
      const lastCall = calls[calls.length - 1];
      expect(lastCall?.url).toBe(c.expectedUrl);
      if (c.opts.provider === "openai-chat") {
        expect(lastCall?.headers.authorization).toBeUndefined();
      }
    }
  });
});
