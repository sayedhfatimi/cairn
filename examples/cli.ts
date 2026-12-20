import { createInterface } from "node:readline/promises";
import { JsonlSessionStore } from "../src/adapters/jsonl/index.js";
import {
  asSessionId,
  ContextSession,
  DEFAULT_BUDGET_CONFIG,
  type HarnessHeader,
} from "../src/core/index.js";
import { CairnCliController } from "./cli-engine.js";
import { createCliProviderBundle, parseCliOptions } from "./cli-providers.js";

const cliOptions = parseCliOptions(process.argv.slice(2), process.env);
const bundle = createCliProviderBundle(cliOptions);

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
  const sessionId = asSessionId(cliOptions.sessionName);
  const exists = await store.exists(sessionId);

  const session = exists
    ? await ContextSession.resume({
        sessionId,
        store,
        provider: bundle.provider,
        summarizer: bundle.summarizer,
        ...(bundle.clock !== undefined ? { clock: bundle.clock } : {}),
      })
    : await ContextSession.open({
        sessionId,
        store,
        provider: bundle.provider,
        summarizer: bundle.summarizer,
        ...(bundle.clock !== undefined ? { clock: bundle.clock } : {}),
        coldCacheMode: "confirm",
        ...(bundle.providerName === "mock"
          ? {
              budget: {
                ...DEFAULT_BUDGET_CONFIG,
                coldCacheThresholdTokens: 10,
              },
            }
          : {}),
      });

  return new CairnCliController({
    session,
    header,
    responder: bundle.responder,
    ...(bundle.clock !== undefined ? { clock: bundle.clock } : {}),
  });
}

const controller = await createController();
const rl = createInterface({ input: process.stdin, output: process.stdout });

console.log(`cairn reference CLI (${bundle.label}). Type /help for commands.`);

try {
  while (true) {
    let line: string;
    try {
      line = await rl.question("cairn> ");
    } catch {
      // Clean exit on stdin EOF / Ctrl-D
      break;
    }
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
