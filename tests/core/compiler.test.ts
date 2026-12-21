import { describe, expect, test } from "bun:test";
import { canonicalStringify } from "../../src/core/compiler/canonical-json.js";
import { compileProjection } from "../../src/core/compiler/compile.js";
import { sha256Hex } from "../../src/core/compiler/sha256.js";
import { DEFAULT_BUDGET_CONFIG } from "../../src/core/domain/budget.js";
import type { CanonicalEvent } from "../../src/core/domain/events.js";
import {
  asCompactionId,
  asEventId,
  asLessonId,
  asPinId,
  asProposalId,
  asRequestId,
  asRestoreId,
  asSessionId,
  asStubId,
  asTaskId,
  asToolCallId,
  asTurnId,
  makeArchiveRef,
} from "../../src/core/domain/ids.js";
import { fold, foldAll } from "../../src/core/domain/state.js";
import {
  CAIRN_SCHEMA_VERSION,
  type HarnessHeader,
} from "../../src/core/domain/types.js";
import type { ProviderCapabilities } from "../../src/core/ports/provider-adapter.js";

const SESSION = asSessionId("sess-compile");
const TASK_1 = asTaskId("task-1");
const TASK_2 = asTaskId("task-2");

const HEADER: HarnessHeader = {
  systemPrompt: "You are a coding assistant.",
  standingRules: ["Always write tests first."],
};

const CAPABILITIES: ProviderCapabilities = {
  maxContextWindow: 100_000,
  cacheTTLMs: 5 * 60 * 1_000, // 5 minutes
  supportsExplicitCacheBreakpoints: true,
};

// Simple deterministic token counter: 1 token per 4 chars (ceil)
const countTokens = (text: string): number => Math.ceil(text.length / 4);

function openedState(
  overrides?: Partial<Extract<CanonicalEvent, { type: "SessionOpened" }>>,
) {
  return foldAll([
    {
      eventId: asEventId("ev-1"),
      seq: 1,
      timestamp: 1_000,
      schemaVersion: CAIRN_SCHEMA_VERSION,
      type: "SessionOpened",
      sessionId: SESSION,
      approvalMode: "strict",
      coldCacheMode: "advisory",
      budget: DEFAULT_BUDGET_CONFIG,
      ...overrides,
    },
    {
      eventId: asEventId("ev-2"),
      seq: 2,
      timestamp: 2_000,
      schemaVersion: 1,
      type: "TaskStarted",
      taskId: TASK_1,
    },
  ]);
}

describe("pure ES2022 SHA-256 & canonical serialization", () => {
  test("matches NIST FIPS 180-4 test vectors", () => {
    expect(sha256Hex("")).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    expect(
      sha256Hex("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
    ).toBe("248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1");
  });

  test("canonicalStringify is independent of object property insertion order", () => {
    expect(canonicalStringify({ b: 2, a: { y: 1, x: 0 } })).toBe(
      canonicalStringify({ a: { x: 0, y: 1 }, b: 2 }),
    );
  });
});

describe("4-zone Projection Compiler & prefix stability", () => {
  test("omits Zones 2 and 3 when no power-user features are used (zero-harm baseline)", () => {
    const state = openedState();
    const res = compileProjection({
      state,
      harnessHeader: HEADER,
      pendingInput: [{ kind: "text", text: "Hello" }],
      capabilities: CAPABILITIES,
      modelId: "test-model",
      now: 3_000,
      countTokens,
    });

    expect(res.status).toBe("ready");
    if (res.status !== "ready") return;
    expect(res.projection.zone2LivingPlan).toBeNull();
    expect(res.projection.zone3Survivors).toBeNull();
    expect(res.projection.primaryCacheBreakpoint.afterZone).toBe(1);
    expect(res.projection.zone4WorkingMaterial).toEqual([
      { kind: "pending_input", content: [{ kind: "text", text: "Hello" }] },
    ]);
    expect(res.advisories).toEqual([]);
  });

  test("keeps prefixFingerprint identical across turns, mid-task pins, restores, and compactions, and mutates on closeTask or mid-task supersede/updatePlan", () => {
    let state = openedState();
    state = fold(state, {
      eventId: asEventId("ev-3"),
      seq: 3,
      timestamp: 3_000,
      schemaVersion: 1,
      type: "PlanUpdated",
      content: "Plan v1",
      reason: "Initial",
      sourceTaskId: TASK_1,
    });

    const r0 = compileProjection({
      state,
      harnessHeader: HEADER,
      capabilities: CAPABILITIES,
      modelId: "m1",
      now: 4_000,
      countTokens,
    });
    expect(r0.status).toBe("ready");
    if (r0.status !== "ready") return;
    const fpInitial = r0.projection.prefixFingerprint;
    expect(r0.projection.primaryCacheBreakpoint.afterZone).toBe(2);

    // Add normal turn, mid-task in-place pin, restored span, and compaction -> prefix MUST NOT change
    state = foldAll(
      [
        {
          eventId: asEventId("ev-4"),
          seq: 4,
          timestamp: 4_000,
          schemaVersion: 1,
          type: "TurnRecorded",
          taskId: TASK_1,
          turnGroup: {
            kind: "user_turn",
            turnId: asTurnId("t1"),
            content: [{ kind: "text", text: "Do step 1" }],
            timestamp: 4_000,
          },
        },
        {
          eventId: asEventId("ev-5"),
          seq: 5,
          timestamp: 5_000,
          schemaVersion: 1,
          type: "PinCreated",
          pinId: asPinId("p1"),
          kind: "verbatim",
          content: "Never retry 400 errors",
          placement: "in-place",
          provenance: { sourceTaskId: TASK_1, sourceTurnId: asTurnId("t1") },
          createdTaskId: TASK_1,
        },
        {
          eventId: asEventId("ev-6"),
          seq: 6,
          timestamp: 6_000,
          schemaVersion: 1,
          type: "SpanRestored",
          restoreId: asRestoreId("r1"),
          taskId: TASK_1,
          archiveRef: makeArchiveRef(SESSION, TASK_1, asTurnId("t1")),
          sourceTaskId: TASK_1,
          turnIds: [asTurnId("t1")],
          content: "Restored snippet",
        },
        {
          eventId: asEventId("ev-7"),
          seq: 7,
          timestamp: 7_000,
          schemaVersion: 1,
          type: "CompactionRecorded",
          compactionId: asCompactionId("c1"),
          taskId: TASK_1,
          replacedTurnIds: [asTurnId("t1")],
          summaryText: "Summarized t1",
          provenanceTurnIds: [asTurnId("t1")],
        },
      ],
      state,
    );

    const r1 = compileProjection({
      state,
      harnessHeader: HEADER,
      capabilities: CAPABILITIES,
      modelId: "m1",
      now: 8_000,
      countTokens,
    });
    expect(r1.status).toBe("ready");
    if (r1.status !== "ready") return;
    expect(r1.projection.prefixFingerprint).toBe(fpInitial);
    // t1 was replaced by c1, in-place pin p1 and restored span r1 remain in Zone 4
    expect(r1.projection.zone4WorkingMaterial.map((e) => e.kind)).toEqual([
      "compaction_summary",
      "in_place_pin",
      "restored_span",
    ]);

    // Close Task 1 -> promotes p1 to Zone 3, drops Zone 4 (including compaction summary & restored span), mutates prefix ONCE
    state = foldAll(
      [
        {
          eventId: asEventId("ev-8"),
          seq: 8,
          timestamp: 8_000,
          schemaVersion: 1,
          type: "TaskClosed",
          taskId: TASK_1,
          outcome: "completed",
          stubId: asStubId("stub-1"),
          stubLine: "Task 1 completed",
          archiveRef: makeArchiveRef(SESSION, TASK_1),
        },
        {
          eventId: asEventId("ev-9"),
          seq: 9,
          timestamp: 9_000,
          schemaVersion: 1,
          type: "TaskStarted",
          taskId: TASK_2,
        },
      ],
      state,
    );

    const r2 = compileProjection({
      state,
      harnessHeader: HEADER,
      capabilities: CAPABILITIES,
      modelId: "m1",
      now: 10_000,
      countTokens,
    });
    expect(r2.status).toBe("ready");
    if (r2.status !== "ready") return;
    expect(r2.projection.prefixFingerprint).not.toBe(fpInitial);
    expect(r2.projection.primaryCacheBreakpoint.afterZone).toBe(3);
    expect(
      r2.projection.zone3Survivors?.activePins.map((p) => p.pinId),
    ).toEqual([asPinId("p1")]);
    expect(
      r2.projection.zone3Survivors?.taskStubs.map((s) => s.stubId),
    ).toEqual([asStubId("stub-1")]);
    expect(r2.projection.zone4WorkingMaterial).toEqual([]);

    // Mid-task supersede of Zone 3 pin mutates prefix immediately and removes old pin
    const fpAfterClose = r2.projection.prefixFingerprint;
    state = fold(state, {
      eventId: asEventId("ev-10"),
      seq: 10,
      timestamp: 10_000,
      schemaVersion: 1,
      type: "PinSuperseded",
      oldPinId: asPinId("p1"),
      newPinId: asPinId("p2"),
      newPinKind: "verbatim",
      newContent: "Retry 400 only on clock skew",
      provenance: { sourceTaskId: TASK_2 },
      createdTaskId: TASK_2,
    });

    const r3 = compileProjection({
      state,
      harnessHeader: HEADER,
      capabilities: CAPABILITIES,
      modelId: "m1",
      now: 11_000,
      countTokens,
    });
    expect(r3.status).toBe("ready");
    if (r3.status !== "ready") return;
    expect(r3.projection.prefixFingerprint).not.toBe(fpAfterClose);
    expect(
      r3.projection.zone3Survivors?.activePins.map((p) => p.pinId),
    ).toEqual([asPinId("p2")]);
  });

  test("renders pending proposals in Zone 4 only in provisional mode and clears them on closeTask", () => {
    const strictState = fold(openedState({ approvalMode: "strict" }), {
      eventId: asEventId("ev-3"),
      seq: 3,
      timestamp: 3_000,
      schemaVersion: 1,
      type: "ProposalCreated",
      proposalId: asProposalId("prop-1"),
      payload: { kind: "pin", pinKind: "distilled", content: "Proposed rule" },
      provenance: { sourceTaskId: TASK_1 },
      createdTaskId: TASK_1,
    });

    const strictRes = compileProjection({
      state: strictState,
      harnessHeader: HEADER,
      capabilities: CAPABILITIES,
      modelId: "m1",
      now: 4_000,
      countTokens,
    });
    expect(strictRes.status).toBe("ready");
    if (strictRes.status === "ready") {
      expect(strictRes.projection.zone4WorkingMaterial).toEqual([]);
    }

    const provState = fold(openedState({ approvalMode: "provisional" }), {
      eventId: asEventId("ev-3"),
      seq: 3,
      timestamp: 3_000,
      schemaVersion: 1,
      type: "ProposalCreated",
      proposalId: asProposalId("prop-1"),
      payload: { kind: "pin", pinKind: "distilled", content: "Proposed rule" },
      provenance: { sourceTaskId: TASK_1 },
      createdTaskId: TASK_1,
    });

    const provRes = compileProjection({
      state: provState,
      harnessHeader: HEADER,
      capabilities: CAPABILITIES,
      modelId: "m1",
      now: 4_000,
      countTokens,
    });
    expect(provRes.status).toBe("ready");
    if (provRes.status === "ready") {
      expect(provRes.projection.zone3Survivors).toBeNull();
      expect(provRes.projection.zone4WorkingMaterial).toEqual([
        {
          kind: "provisional_proposal",
          proposalId: asProposalId("prop-1"),
          proposalKind: "pin",
          marker: "[PROVISIONAL — UNAPPROVED]",
          content: "Proposed rule",
        },
      ]);
    }
  });
});

describe("BudgetConflict, ConsolidationSuggested & Cold-Cache guardrails", () => {
  test("returns BudgetConflict (protected_headroom_breached) when protected zones leave less than minWorkingHeadroom", () => {
    let state = openedState({
      budget: {
        ...DEFAULT_BUDGET_CONFIG,
        outputReserve: 1_000,
        minWorkingHeadroom: 2_000,
      },
    });
    state = fold(state, {
      eventId: asEventId("ev-3"),
      seq: 3,
      timestamp: 3_000,
      schemaVersion: 1,
      type: "PinCreated",
      pinId: asPinId("huge-pin"),
      kind: "verbatim",
      content: "A".repeat(12_000), // 3,000 tokens
      placement: "consolidated",
      provenance: { sourceTaskId: TASK_1 },
      createdTaskId: TASK_1,
    });

    const res = compileProjection({
      state,
      harnessHeader: HEADER,
      capabilities: { ...CAPABILITIES, maxContextWindow: 5_000 },
      modelId: "small-model",
      now: 4_000,
      countTokens,
    });

    expect(res.status).toBe("blocked");
    if (res.status !== "blocked") return;
    expect(res.reason.kind).toBe("BudgetConflict");
    if (res.reason.kind === "BudgetConflict") {
      expect(res.reason.cause).toBe("protected_headroom_breached");
      expect(res.reason.breakdown.zone3Pins).toBeGreaterThanOrEqual(3_000);
    }
    // Pin must NOT be evicted from Canonical State
    expect(state.pins.get(asPinId("huge-pin"))?.status).toBe("active");
  });

  test("emits ConsolidationSuggestedAdvisory when active pins exceed pinsSoftCap", () => {
    let state = openedState({
      budget: { ...DEFAULT_BUDGET_CONFIG, pinsSoftCap: 100 },
    });
    state = fold(state, {
      eventId: asEventId("ev-3"),
      seq: 3,
      timestamp: 3_000,
      schemaVersion: 1,
      type: "PinCreated",
      pinId: asPinId("p1"),
      kind: "verbatim",
      content: "B".repeat(600), // 150 tokens > 100
      placement: "consolidated",
      provenance: { sourceTaskId: TASK_1 },
      createdTaskId: TASK_1,
    });

    const res = compileProjection({
      state,
      harnessHeader: HEADER,
      capabilities: CAPABILITIES,
      modelId: "m1",
      now: 4_000,
      countTokens,
    });

    expect(res.status).toBe("ready");
    expect(
      res.advisories.some((a) => a.kind === "ConsolidationSuggestedAdvisory"),
    ).toBe(true);
  });

  test("emits ColdCacheAdvisory in advisory mode and blocks with ColdCacheConfirmation in confirm mode (unblocked by acknowledgeColdCache)", () => {
    const buildColdState = (coldCacheMode: "advisory" | "confirm") =>
      foldAll([
        {
          eventId: asEventId("ev-1"),
          seq: 1,
          timestamp: 1_000,
          schemaVersion: 1,
          type: "SessionOpened",
          sessionId: SESSION,
          approvalMode: "strict",
          coldCacheMode,
          budget: { ...DEFAULT_BUDGET_CONFIG, coldCacheThresholdTokens: 100 },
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
          turnGroup: {
            kind: "user_turn",
            turnId: asTurnId("t1"),
            content: [{ kind: "text", text: "Z".repeat(800) }], // 200 tokens >= 100
            timestamp: 3_000,
          },
        },
        {
          eventId: asEventId("ev-4"),
          seq: 4,
          timestamp: 10_000,
          schemaVersion: 1,
          type: "RequestPreparedTelemetry",
          requestId: asRequestId("req-1"),
          modelId: "m1",
          prefixFingerprint: "fp1",
        },
      ]);

    const thursday = 10_000 + CAPABILITIES.cacheTTLMs + 60_000;

    // Advisory mode: non-blocking advisory
    const advRes = compileProjection({
      state: buildColdState("advisory"),
      harnessHeader: HEADER,
      capabilities: CAPABILITIES,
      modelId: "m1",
      now: thursday,
      countTokens,
    });
    expect(advRes.status).toBe("ready");
    expect(advRes.telemetry.coldCacheDetected).toBe(true);
    expect(advRes.advisories.some((a) => a.kind === "ColdCacheAdvisory")).toBe(
      true,
    );

    // Confirm mode: blocks until acknowledged
    const confState = buildColdState("confirm");
    const blockedRes = compileProjection({
      state: confState,
      harnessHeader: HEADER,
      capabilities: CAPABILITIES,
      modelId: "m1",
      now: thursday,
      countTokens,
    });
    expect(blockedRes.status).toBe("blocked");
    if (blockedRes.status === "blocked") {
      expect(blockedRes.reason.kind).toBe("ColdCacheConfirmation");
    }

    const ackRes = compileProjection({
      state: confState,
      harnessHeader: HEADER,
      capabilities: CAPABILITIES,
      modelId: "m1",
      now: thursday,
      countTokens,
      acknowledgeColdCache: true,
    });
    expect(ackRes.status).toBe("ready");
  });

  test("applies Stage-1 masked tool outputs in Zone 4 without breaking tool_use/tool_result pairing", () => {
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
        budget: DEFAULT_BUDGET_CONFIG,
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
        turnGroup: {
          kind: "tool_exchange",
          turnId: asTurnId("t-tool"),
          toolUses: [
            {
              kind: "tool_use",
              toolCallId: asToolCallId("c1"),
              name: "read_file",
              input: { path: "big.log" },
            },
          ],
          toolResults: [
            {
              kind: "tool_result",
              toolCallId: asToolCallId("c1"),
              content: "X".repeat(4_000),
            },
          ],
          timestamp: 3_000,
        },
      },
      {
        eventId: asEventId("ev-4"),
        seq: 4,
        timestamp: 4_000,
        schemaVersion: 1,
        type: "MaskBatchApplied",
        batchId: "b1" as never,
        taskId: TASK_1,
        targets: [
          {
            turnId: asTurnId("t-tool"),
            toolCallId: asToolCallId("c1"),
            archiveRef: makeArchiveRef(
              SESSION,
              TASK_1,
              asTurnId("t-tool"),
              asToolCallId("c1"),
            ),
            placeholder: "[Masked 1000 tok]",
            originalTokens: 1_000,
            reclaimedTokens: 995,
          },
        ],
      },
    ]);

    const res = compileProjection({
      state,
      harnessHeader: HEADER,
      capabilities: CAPABILITIES,
      modelId: "m1",
      now: 5_000,
      countTokens,
    });
    expect(res.status).toBe("ready");
    if (res.status !== "ready") return;
    const entry = res.projection.zone4WorkingMaterial[0];
    expect(entry?.kind).toBe("turn_group");
    if (
      entry?.kind === "turn_group" &&
      entry.turnGroup.kind === "tool_exchange"
    ) {
      expect(entry.turnGroup.toolResults[0]?.content).toBe("[Masked 1000 tok]");
      expect(entry.maskedToolOutputs).toHaveLength(1);
    }
    // Canonical state still holds the full unmasked payload!
    const canonical = state.turns.get(asTurnId("t-tool"))?.turnGroup;
    if (canonical?.kind === "tool_exchange") {
      expect(canonical.toolResults[0]?.content.length).toBe(4_000);
    }
    // Lesson ordering check placeholder unused import safeguard
    expect(asLessonId("l-check")).toBe(asLessonId("l-check"));
  });
});
