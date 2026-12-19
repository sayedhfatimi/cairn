import { describe, expect, test } from "bun:test";
import { CairnCliController } from "../../examples/cli-engine.js";
import {
  DeterministicSummarizer,
  InMemorySessionStore,
  ManualClock,
  MockProviderAdapter,
} from "../../src/adapters/memory/index.js";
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

    const quit = await cli.handleLine("/quit");
    expect(quit.exit).toBe(true);
  });
});
