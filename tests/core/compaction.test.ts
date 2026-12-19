import { describe, expect, test } from "bun:test";
import {
  buildCompactionEvent,
  planStage2CompactionSpans,
} from "../../src/core/compiler/compaction.js";
import { compileProjection } from "../../src/core/compiler/compile.js";
import { DEFAULT_BUDGET_CONFIG } from "../../src/core/domain/budget.js";
import {
  asEventId,
  asPinId,
  asSessionId,
  asTaskId,
  asToolCallId,
  asTurnId,
} from "../../src/core/domain/ids.js";
import { foldAll } from "../../src/core/domain/state.js";
import {
  CAIRN_SCHEMA_VERSION,
  type HarnessHeader,
} from "../../src/core/domain/types.js";
import type { ProviderCapabilities } from "../../src/core/ports/provider-adapter.js";
import { createSequentialIdGenerator } from "../../src/core/ports/runtime.js";

const SESSION = asSessionId("sess-comp");
const TASK_1 = asTaskId("task-1");
const HEADER: HarnessHeader = { systemPrompt: "System" };
const CAPS: ProviderCapabilities = {
  maxContextWindow: 100_000,
  cacheTTLMs: 300_000,
  supportsExplicitCacheBreakpoints: true,
};
const countTokens = (text: string): number => Math.ceil(text.length / 4);

describe("Stage-2 pin-safe & tool-group-safe span segmentation", () => {
  test("partitions Zone 4 into unpinned spans around turn-anchored and standalone in-place pins, keeping recent turns and atomic tool groups intact", () => {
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
          compactionKeepRecentTurns: 1,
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
      // Span 1: t1, t2 (unpinned)
      {
        eventId: asEventId("ev-3"),
        seq: 3,
        timestamp: 3_000,
        schemaVersion: 1,
        type: "TurnRecorded",
        taskId: TASK_1,
        turnGroup: {
          kind: "user_turn",
          turnId: asTurnId("t1"),
          content: [{ kind: "text", text: "Explore option A" }],
          timestamp: 3_000,
        },
      },
      {
        eventId: asEventId("ev-4"),
        seq: 4,
        timestamp: 4_000,
        schemaVersion: 1,
        type: "TurnRecorded",
        taskId: TASK_1,
        turnGroup: {
          kind: "tool_exchange",
          turnId: asTurnId("t2"),
          toolUses: [
            {
              kind: "tool_use",
              toolCallId: asToolCallId("c2"),
              name: "read_file",
              input: { path: "foo.ts" },
            },
          ],
          toolResults: [
            {
              kind: "tool_result",
              toolCallId: asToolCallId("c2"),
              content: "foo content",
            },
          ],
          timestamp: 4_000,
        },
      },
      // Turn t3 anchored by an active in-place pin -> MUST stay intact as barrier
      {
        eventId: asEventId("ev-5"),
        seq: 5,
        timestamp: 5_000,
        schemaVersion: 1,
        type: "TurnRecorded",
        taskId: TASK_1,
        turnGroup: {
          kind: "tool_exchange",
          turnId: asTurnId("t3"),
          toolUses: [
            {
              kind: "tool_use",
              toolCallId: asToolCallId("c3"),
              name: "fetch_schema",
              input: {},
            },
          ],
          toolResults: [
            {
              kind: "tool_result",
              toolCallId: asToolCallId("c3"),
              content: '{"wire":"exact"}',
            },
          ],
          timestamp: 5_000,
        },
      },
      {
        eventId: asEventId("ev-6"),
        seq: 6,
        timestamp: 6_000,
        schemaVersion: 1,
        type: "PinCreated",
        pinId: asPinId("pin-t3"),
        kind: "verbatim",
        content: '{"wire":"exact"}',
        placement: "in-place",
        provenance: {
          sourceTaskId: TASK_1,
          sourceTurnId: asTurnId("t3"),
          toolCallId: asToolCallId("c3"),
        },
        createdTaskId: TASK_1,
      },
      // Span 2: t4 (unpinned)
      {
        eventId: asEventId("ev-7"),
        seq: 7,
        timestamp: 7_000,
        schemaVersion: 1,
        type: "TurnRecorded",
        taskId: TASK_1,
        turnGroup: {
          kind: "assistant_turn",
          turnId: asTurnId("t4"),
          content: [{ kind: "text", text: "Trying draft 2" }],
          timestamp: 7_000,
        },
      },
      // Standalone in-place pin between t4 and t5 -> barrier!
      {
        eventId: asEventId("ev-8"),
        seq: 8,
        timestamp: 8_000,
        schemaVersion: 1,
        type: "PinCreated",
        pinId: asPinId("pin-standalone"),
        kind: "distilled",
        content: "Use strict UTC timestamps",
        placement: "in-place",
        provenance: { sourceTaskId: TASK_1 },
        createdTaskId: TASK_1,
      },
      // Span 3: t5 (unpinned)
      {
        eventId: asEventId("ev-9"),
        seq: 9,
        timestamp: 9_000,
        schemaVersion: 1,
        type: "TurnRecorded",
        taskId: TASK_1,
        turnGroup: {
          kind: "user_turn",
          turnId: asTurnId("t5"),
          content: [{ kind: "text", text: "Continue draft 3" }],
          timestamp: 9_000,
        },
      },
      // Recent turn t6 -> kept untouched by compactionKeepRecentTurns = 1
      {
        eventId: asEventId("ev-10"),
        seq: 10,
        timestamp: 10_000,
        schemaVersion: 1,
        type: "TurnRecorded",
        taskId: TASK_1,
        turnGroup: {
          kind: "assistant_turn",
          turnId: asTurnId("t6"),
          content: [{ kind: "text", text: "Latest active output" }],
          timestamp: 10_000,
        },
      },
    ]);

    const spans = planStage2CompactionSpans(state);
    expect(spans.map((s) => s.turnIds)).toEqual([
      [asTurnId("t1"), asTurnId("t2")],
      [asTurnId("t4")],
      [asTurnId("t5")],
    ]);

    const before = compileProjection({
      state,
      harnessHeader: HEADER,
      capabilities: CAPS,
      modelId: "m1",
      now: 11_000,
      countTokens,
    });
    expect(before.status).toBe("ready");
    if (before.status !== "ready") return;

    // Apply all 3 compaction spans and compile -> verify order, pin preservation, and identical prefixFingerprint
    const ids = createSequentialIdGenerator();
    let nextState = state;
    for (const [idx, span] of spans.entries()) {
      const ev = buildCompactionEvent({
        state: nextState,
        span,
        summaryText: `Summary of span ${idx + 1}`,
        idGenerator: ids,
        now: 11_000 + idx,
      });
      nextState = foldAll([ev], nextState);
    }

    const after = compileProjection({
      state: nextState,
      harnessHeader: HEADER,
      capabilities: CAPS,
      modelId: "m1",
      now: 12_000,
      countTokens,
    });
    expect(after.status).toBe("ready");
    if (after.status !== "ready") return;

    // Prefix through Zone 3 MUST stay identical
    expect(after.projection.prefixFingerprint).toBe(
      before.projection.prefixFingerprint,
    );

    // Zone 4 preserves exact chronological ordering around pinned t3, both in-place pins, and recent t6
    expect(after.projection.zone4WorkingMaterial.map((e) => e.kind)).toEqual([
      "compaction_summary", // t1+t2
      "turn_group", // t3 (pinned tool exchange intact!)
      "in_place_pin", // pin-t3
      "compaction_summary", // t4
      "in_place_pin", // pin-standalone
      "compaction_summary", // t5
      "turn_group", // t6 (recent)
    ]);

    // Running Stage-2 planner again returns 0 spans (all eligible spans already compacted)
    expect(planStage2CompactionSpans(nextState)).toEqual([]);
  });
});
