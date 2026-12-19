import { createInterface } from "node:readline/promises";
import {
  AnthropicMessagesAdapter,
  type AnthropicMessagesRequest,
} from "../src/adapters/anthropic/index.js";
import { JsonlSessionStore } from "../src/adapters/jsonl/index.js";
import {
  DeterministicSummarizer,
  ManualClock,
  MockProviderAdapter,
  type MockWireRequest,
} from "../src/adapters/memory/index.js";
import {
  asSessionId,
  ContextSession,
  DEFAULT_BUDGET_CONFIG,
  type HarnessHeader,
} from "../src/core/index.js";
import { CairnCliController, type CliModelResponder } from "./cli-engine.js";

const args = new Set(process.argv.slice(2));
const useMock = args.has("--mock") || !process.env.ANTHROPIC_API_KEY;
const sessionName =
  process.argv
    .find((a) => a.startsWith("--session="))
    ?.slice("--session=".length) ?? "cairn-demo";

const store = new JsonlSessionStore({
  directory: "./.cairn-demo-sessions",
  recoverTruncatedTail: true,
});

const header: HarnessHeader = {
  systemPrompt:
    "You are a concise coding assistant inside the cairn reference CLI.",
  standingRules: ["Honor all Active Pins and the Living Plan."],
};

async function createController(): Promise<CairnCliController<unknown>> {
  const sessionId = asSessionId(sessionName);
  const exists = await store.exists(sessionId);

  if (useMock) {
    const clock = new ManualClock(Date.now());
    const provider = new MockProviderAdapter({
      modelId: "mock-demo-v1",
      cacheTTLMs: 5 * 60 * 1_000,
    });
    const session = exists
      ? await ContextSession.resume({
          sessionId,
          store,
          provider,
          summarizer: new DeterministicSummarizer(),
          clock,
        })
      : await ContextSession.open({
          sessionId,
          store,
          provider,
          summarizer: new DeterministicSummarizer(),
          clock,
          coldCacheMode: "confirm",
          budget: { ...DEFAULT_BUDGET_CONFIG, coldCacheThresholdTokens: 10 },
        });

    const responder: CliModelResponder<MockWireRequest> = {
      async respond(wire, userMessage) {
        const pinCount = wire.workingMaterial.filter(
          (e) => e.kind === "in_place_pin",
        ).length;
        return `[mock] Received "${userMessage}" (prefix=${wire.prefixFingerprint.slice(0, 8)}, workingEntries=${wire.workingMaterial.length}, inPlacePins=${pinCount}).`;
      },
    };
    return new CairnCliController({
      session: session as ContextSession<unknown>,
      header,
      responder: responder as CliModelResponder<unknown>,
      clock,
    });
  }

  const apiKey = process.env.ANTHROPIC_API_KEY ?? "";
  const modelId = process.env.CAIRN_ANTHROPIC_MODEL ?? "claude-sonnet-4-6";
  const provider = new AnthropicMessagesAdapter({ modelId, maxTokens: 512 });
  const session = exists
    ? await ContextSession.resume({
        sessionId,
        store,
        provider,
        summarizer: new DeterministicSummarizer(),
      })
    : await ContextSession.open({
        sessionId,
        store,
        provider,
        summarizer: new DeterministicSummarizer(),
        coldCacheMode: "confirm",
      });

  const responder: CliModelResponder<AnthropicMessagesRequest> = {
    async respond(wire) {
      const res = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify(wire),
      });
      const body = (await res.json()) as {
        content?: readonly { type: string; text?: string }[];
        error?: { message?: string };
      };
      if (!res.ok) {
        throw new Error(body.error?.message ?? `HTTP ${res.status}`);
      }
      return (body.content ?? [])
        .filter((b) => b.type === "text")
        .map((b) => b.text ?? "")
        .join("\n")
        .trim();
    },
  };

  return new CairnCliController({
    session: session as ContextSession<unknown>,
    header,
    responder: responder as CliModelResponder<unknown>,
  });
}

const controller = await createController();
const rl = createInterface({ input: process.stdin, output: process.stdout });

console.log(
  `cairn reference CLI (${useMock ? "mock mode — try /plan, /pin, /sleep 10, /close, /inspect" : "live Anthropic mode"}). Type /help for commands.`,
);

try {
  while (true) {
    const line = await rl.question("cairn> ");
    try {
      const res = await controller.handleLine(line);
      if (res.output.length > 0) {
        console.log(res.output);
      }
      if (res.exit) {
        break;
      }
    } catch (err) {
      console.error(
        `[error] ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
} finally {
  rl.close();
}
