import { describe, expect, test } from "bun:test";
import {
  DeterministicSummarizer,
  InMemorySessionStore,
  ManualClock,
  MockProviderAdapter,
  ScriptedGovernancePort,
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
  systemPrompt: "Standard coding harness prompt.",
};

describe("Verification Criterion 6: Zero-harm progressive disclosure baseline", () => {
  test("passes through transparently with omitted Zones 2–3, zero blocking prompts, zero hidden LLM calls, and natural Stage-1/Stage-2 fallback under pressure", async () => {
    const store = new InMemorySessionStore();
    const provider = new MockProviderAdapter({ maxContextWindow: 50_000 });
    const summarizer = new DeterministicSummarizer();
    const governance = new ScriptedGovernancePort();
    const clock = new ManualClock(1_000);

    // Average user opens a default session and never touches Living Plan, Pins, Lessons, or Task boundaries
    const session = await ContextSession.open({
      sessionId: asSessionId("zero-harm-user"),
      store,
      provider,
      summarizer,
      governance,
      clock,
      idGenerator: createSequentialIdGenerator(),
      budget: {
        ...DEFAULT_BUDGET_CONFIG,
        compactionThreshold: 2_500,
        minMaskTargetTokens: 300,
        minReclaimTokens: 500,
        maskRecencyTurns: 1,
        compactionKeepRecentTurns: 1,
      },
    });

    // Normal conversation turns: Zones 2 & 3 omitted, zero advisories, zero blocks, zero LLM calls
    for (let i = 1; i <= 3; i += 1) {
      const prep = await session.prepareRequest(HEADER, [
        { kind: "text", text: `User question ${i}` },
      ]);
      expect(prep.status).toBe("ready");
      if (prep.status !== "ready") return;
      expect(prep.projection.zone2LivingPlan).toBeNull();
      expect(prep.projection.zone3Survivors).toBeNull();
      expect(prep.projection.primaryCacheBreakpoint.afterZone).toBe(1);
      expect(prep.advisories).toEqual([]);

      await session.recordTurn({
        kind: "user_turn",
        turnId: asTurnId(`u-${i}`),
        content: [{ kind: "text", text: `User question ${i}` }],
        timestamp: clock.advance(1_000),
      });
      await session.recordResponse({
        kind: "assistant_turn",
        turnId: asTurnId(`a-${i}`),
        content: [{ kind: "text", text: `Helpful answer ${i}` }],
        timestamp: clock.advance(1_000),
      });
    }

    expect(summarizer.calls).toHaveLength(0);
    expect(governance.presentedProposals).toHaveLength(0);
    expect(governance.presentedConflicts).toHaveLength(0);
    expect(governance.presentedDiffs).toHaveLength(0);

    // Under natural context pressure (large tool reads), Stage-1 batch masking engages transparently without blocking the user
    for (let i = 1; i <= 3; i += 1) {
      await session.recordTurn({
        kind: "tool_exchange",
        turnId: asTurnId(`tool-${i}`),
        toolUses: [
          {
            kind: "tool_use",
            toolCallId: asToolCallId(`tc-${i}`),
            name: "read_file",
            input: { path: `file-${i}.ts` },
          },
        ],
        toolResults: [
          {
            kind: "tool_result",
            toolCallId: asToolCallId(`tc-${i}`),
            content: "C".repeat(4_800), // 1,200 tokens each -> 3,600 > 2,500 threshold
          },
        ],
        timestamp: clock.advance(1_000),
      });
    }

    const underPressure = await session.prepareRequest(HEADER, [
      { kind: "text", text: "Fix the bug" },
    ]);
    expect(underPressure.status).toBe("ready");
    expect(session.state.maskBatches).toHaveLength(1);
    expect(summarizer.calls).toHaveLength(0); // Stage-1 relieved pressure with ZERO LLM tokens!
    expect(governance.presentedConflicts).toHaveLength(0);
  });
});
