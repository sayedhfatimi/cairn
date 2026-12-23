/**
 * Entry-point validation (review 2026-12-22: R1-01, R1-02, RX-02). New validation lives
 * where a value enters cairn (`recordTurn`, `pin`, `closeTask`, …), never in `fold`, so
 * logs written by earlier versions stay loadable.
 */
import { describe, expect, test } from "bun:test";
import {
  DeterministicSummarizer,
  InMemorySessionStore,
  ManualClock,
  MockProviderAdapter,
} from "../../src/adapters/memory/index.js";
import { ContextSession } from "../../src/core/application/context-session.js";
import { DEFAULT_BUDGET_CONFIG } from "../../src/core/domain/budget.js";
import { InvariantViolationError } from "../../src/core/domain/errors.js";
import {
  asSessionId,
  type ToolCallId,
  type TurnId,
} from "../../src/core/domain/ids.js";
import type { HarnessHeader } from "../../src/core/domain/types.js";
import { createSequentialIdGenerator } from "../../src/core/ports/runtime.js";

const HEADER: HarnessHeader = { systemPrompt: "Entry validation harness." };

async function openSession(
  options: { readonly compactionThreshold?: number } = {},
) {
  const clock = new ManualClock(1_000);
  const store = new InMemorySessionStore();
  const session = await ContextSession.open({
    sessionId: asSessionId("sess-entry"),
    store,
    provider: new MockProviderAdapter(),
    summarizer: new DeterministicSummarizer(),
    clock,
    idGenerator: createSequentialIdGenerator(),
    budget: {
      ...DEFAULT_BUDGET_CONFIG,
      ...(options.compactionThreshold !== undefined
        ? {
            compactionThreshold: options.compactionThreshold,
            minMaskTargetTokens: 10,
            minReclaimTokens: 10,
            maskRecencyTurns: 0,
          }
        : {}),
    },
  });
  return { session, clock, store };
}

function toolExchange(
  turnId: string,
  toolCallId: string,
  output: string,
  timestamp: number,
) {
  return {
    kind: "tool_exchange" as const,
    turnId: turnId as TurnId,
    toolUses: [
      {
        kind: "tool_use" as const,
        toolCallId: toolCallId as ToolCallId,
        name: "read_file",
        input: { path: "a.ts" },
      },
    ],
    toolResults: [
      {
        kind: "tool_result" as const,
        toolCallId: toolCallId as ToolCallId,
        content: output,
      },
    ],
    timestamp,
  };
}

describe("R1-02: recordTurn checks turn and tool-call ids with the ArchiveRef segment rule", () => {
  test("a tool-call id containing '/' is rejected at recordTurn, before it can wedge prepareRequest", async () => {
    const { session, clock } = await openSession({ compactionThreshold: 50 });
    await expect(
      session.recordTurn(
        toolExchange("t1", "call/1", "X".repeat(4_000), clock.advance(10)),
      ),
    ).rejects.toThrow(InvariantViolationError);
    expect(session.state.turns.size).toBe(0);

    // The session stays usable under pressure: nothing unmaskable was recorded.
    await session.recordTurn(
      toolExchange("t2", "call_1", "X".repeat(4_000), clock.advance(10)),
    );
    const prepared = await session.prepareRequest(HEADER);
    expect(prepared.status).toBe("ready");
  });

  test.each([
    ["turn id with '/'", "u/1", "c1"],
    ["whitespace-only turn id", "   ", "c1"],
    ["empty turn id", "", "c1"],
    ["turn id with surrounding whitespace", " u1 ", "c1"],
    ["whitespace-only tool-call id", "u1", "  "],
    ["tool-call id with surrounding whitespace", "u1", "c1 "],
  ])("rejects a %s", async (_label, turnId, toolCallId) => {
    const { session, clock } = await openSession();
    await expect(
      session.recordTurn(
        toolExchange(turnId, toolCallId, "ok", clock.advance(10)),
      ),
    ).rejects.toThrow(InvariantViolationError);
    expect(session.state.turns.size).toBe(0);
  });

  test("rejects a '/' in a user turn id", async () => {
    const { session, clock } = await openSession();
    await expect(
      session.recordTurn({
        kind: "user_turn",
        turnId: "u/1" as TurnId,
        content: [{ kind: "text", text: "hi" }],
        timestamp: clock.advance(10),
      }),
    ).rejects.toThrow("TurnId must not contain '/' characters");
  });
});
