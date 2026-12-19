import { describe, expect, test } from "bun:test";
import { compileProjection } from "../../src/core/compiler/compile.js";
import { planStage1MaskBatch } from "../../src/core/compiler/masking.js";
import { DEFAULT_BUDGET_CONFIG } from "../../src/core/domain/budget.js";
import {
  asEventId,
  asPinId,
  asSessionId,
  asTaskId,
  asToolCallId,
  asTurnId,
} from "../../src/core/domain/ids.js";
import { fold, foldAll } from "../../src/core/domain/state.js";
import {
  CAIRN_SCHEMA_VERSION,
  type HarnessHeader,
} from "../../src/core/domain/types.js";
import type { ProviderCapabilities } from "../../src/core/ports/provider-adapter.js";
import { createSequentialIdGenerator } from "../../src/core/ports/runtime.js";

const SESSION = asSessionId("sess-mask");
const TASK_1 = asTaskId("task-1");
const countTokens = (text: string): number => Math.ceil(text.length / 4);
const HEADER: HarnessHeader = { systemPrompt: "System prompt" };
const CAPS: ProviderCapabilities = {
  maxContextWindow: 100_000,
  cacheTTLMs: 300_000,
  supportsExplicitCacheBreakpoints: true,
};

function toolTurn(
  turnId: string,
  outputs: readonly { readonly id: string; readonly sizeChars: number }[],
  timestamp: number,
) {
  return {
    kind: "tool_exchange" as const,
    turnId: asTurnId(turnId),
    toolUses: outputs.map((o) => ({
      kind: "tool_use" as const,
      toolCallId: asToolCallId(o.id),
      name: "read_file",
      input: { path: `${o.id}.txt` },
    })),
    toolResults: outputs.map((o) => ({
      kind: "tool_result" as const,
      toolCallId: asToolCallId(o.id),
      content: "A".repeat(o.sizeChars),
    })),
    timestamp,
  };
}

describe("Stage-1 deterministic batch observation masking", () => {
  test("masks all stale large unpinned tool outputs in one batch, respects recency window and pin protection, and keeps prefixFingerprint unchanged", () => {
    const state = foldAll([
      {
        eventId: asEventId("ev-1"),
        seq: 1,
        timestamp: 1_000,
        schemaVersion: CAIRN_SCHEMA_VERSION,
        type: "SessionOpened",
        sessionId: SESSION,
        approvalMode: "strict",
        coldCacheMode: "advisory",
        budget: {
          ...DEFAULT_BUDGET_CONFIG,
          maskRecencyTurns: 2,
          minMaskTargetTokens: 200,
          minReclaimTokens: 500,
        },
      },
      {
        eventId: asEventId("ev-2"),
        seq: 2,
        timestamp: 2_000,
        schemaVersion: 1,
        type: "TaskStarted",
        taskId: TASK_1,
      },
      // Turn 1 (stale): two large tool outputs; c1a is verbatim-pinned, c1b is unpinned
      {
        eventId: asEventId("ev-3"),
        seq: 3,
        timestamp: 3_000,
        schemaVersion: 1,
        type: "TurnRecorded",
        taskId: TASK_1,
        turnGroup: toolTurn(
          "t1",
          [
            { id: "c1a", sizeChars: 2_000 }, // 500 tok, PINNED
            { id: "c1b", sizeChars: 2_000 }, // 500 tok, eligible
          ],
          3_000,
        ),
      },
      {
        eventId: asEventId("ev-4"),
        seq: 4,
        timestamp: 4_000,
        schemaVersion: 1,
        type: "PinCreated",
        pinId: asPinId("pin-c1a"),
        kind: "verbatim",
        content: "Pinned wire excerpt from c1a",
        placement: "in-place",
        provenance: {
          sourceTaskId: TASK_1,
          sourceTurnId: asTurnId("t1"),
          toolCallId: asToolCallId("c1a"),
        },
        createdTaskId: TASK_1,
      },
      // Turn 2 (stale): one tiny output (< 200 tok) and one large output (eligible)
      {
        eventId: asEventId("ev-5"),
        seq: 5,
        timestamp: 5_000,
        schemaVersion: 1,
        type: "TurnRecorded",
        taskId: TASK_1,
        turnGroup: toolTurn(
          "t2",
          [
            { id: "c2-small", sizeChars: 200 }, // 50 tok, below minMaskTargetTokens
            { id: "c2-big", sizeChars: 2_400 }, // 600 tok, eligible
          ],
          5_000,
        ),
      },
      // Turn 3 & Turn 4 (within recency window of 2 -> untouched even though huge)
      {
        eventId: asEventId("ev-6"),
        seq: 6,
        timestamp: 6_000,
        schemaVersion: 1,
        type: "TurnRecorded",
        taskId: TASK_1,
        turnGroup: toolTurn(
          "t3",
          [{ id: "c3-recent", sizeChars: 4_000 }],
          6_000,
        ),
      },
      {
        eventId: asEventId("ev-7"),
        seq: 7,
        timestamp: 7_000,
        schemaVersion: 1,
        type: "TurnRecorded",
        taskId: TASK_1,
        turnGroup: toolTurn(
          "t4",
          [{ id: "c4-recent", sizeChars: 4_000 }],
          7_000,
        ),
      },
    ]);

    const beforeCompile = compileProjection({
      state,
      harnessHeader: HEADER,
      capabilities: CAPS,
      modelId: "m1",
      now: 8_000,
      countTokens,
    });
    expect(beforeCompile.status).toBe("ready");
    if (beforeCompile.status !== "ready") return;

    const ids = createSequentialIdGenerator();
    const plan = planStage1MaskBatch({
      state,
      countTokens,
      idGenerator: ids,
      now: 8_000,
    });

    expect(plan.shouldMask).toBe(true);
    if (!plan.shouldMask) return;

    // Only c1b and c2-big should be masked in ONE batch
    expect(plan.event.targets.map((t) => t.toolCallId)).toEqual([
      asToolCallId("c1b"),
      asToolCallId("c2-big"),
    ]);
    expect(plan.totalReclaimableTokens).toBeGreaterThanOrEqual(500);

    const maskedState = fold(state, plan.event);
    const afterCompile = compileProjection({
      state: maskedState,
      harnessHeader: HEADER,
      capabilities: CAPS,
      modelId: "m1",
      now: 9_000,
      countTokens,
    });
    expect(afterCompile.status).toBe("ready");
    if (afterCompile.status !== "ready") return;

    // Prefix fingerprint through Zone 3 MUST be identical
    expect(afterCompile.projection.prefixFingerprint).toBe(
      beforeCompile.projection.prefixFingerprint,
    );
    // Zone 4 token count dropped significantly
    expect(afterCompile.telemetry.zoneTokens.zone4WorkingMaterial).toBeLessThan(
      beforeCompile.telemetry.zoneTokens.zone4WorkingMaterial,
    );

    // Re-running Stage-1 immediately finds zero eligible candidates (no churn!)
    const secondPlan = planStage1MaskBatch({
      state: maskedState,
      countTokens,
      idGenerator: ids,
      now: 9_000,
    });
    expect(secondPlan.shouldMask).toBe(false);
    if (!secondPlan.shouldMask) {
      expect(secondPlan.reason).toBe("no_eligible_candidates");
    }
  });

  test("refuses to fire when total reclaimable tokens is below minReclaimTokens", () => {
    const state = foldAll([
      {
        eventId: asEventId("ev-1"),
        seq: 1,
        timestamp: 1_000,
        schemaVersion: 1,
        type: "SessionOpened",
        sessionId: SESSION,
        approvalMode: "strict",
        coldCacheMode: "advisory",
        budget: {
          ...DEFAULT_BUDGET_CONFIG,
          maskRecencyTurns: 1,
          minMaskTargetTokens: 100,
          minReclaimTokens: 2_000,
        },
      },
      {
        eventId: asEventId("ev-2"),
        seq: 2,
        timestamp: 2_000,
        schemaVersion: 1,
        type: "TaskStarted",
        taskId: TASK_1,
      },
      {
        eventId: asEventId("ev-3"),
        seq: 3,
        timestamp: 3_000,
        schemaVersion: 1,
        type: "TurnRecorded",
        taskId: TASK_1,
        turnGroup: toolTurn("t1", [{ id: "c1", sizeChars: 1_200 }], 3_000), // 300 tok < 2000 minReclaim
      },
      {
        eventId: asEventId("ev-4"),
        seq: 4,
        timestamp: 4_000,
        schemaVersion: 1,
        type: "TurnRecorded",
        taskId: TASK_1,
        turnGroup: toolTurn("t2", [{ id: "c2", sizeChars: 1_200 }], 4_000),
      },
    ]);

    const plan = planStage1MaskBatch({
      state,
      countTokens,
      idGenerator: createSequentialIdGenerator(),
      now: 5_000,
    });

    expect(plan.shouldMask).toBe(false);
    if (!plan.shouldMask) {
      expect(plan.reason).toBe("below_min_reclaim");
    }
    expect(plan.candidates).toHaveLength(1);
  });
});
