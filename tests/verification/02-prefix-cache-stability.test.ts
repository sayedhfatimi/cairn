import { describe, expect, test } from "bun:test";
import {
  DeterministicSummarizer,
  InMemorySessionStore,
  ManualClock,
  MockProviderAdapter,
} from "../../src/adapters/memory/index.js";
import {
  asSessionId,
  asToolCallId,
  asTurnId,
  ContextSession,
  DEFAULT_BUDGET_CONFIG,
  type HarnessHeader,
  makeArchiveRef,
} from "../../src/core/index.js";
import { createSequentialIdGenerator } from "../../src/core/ports/runtime.js";

const HEADER: HarnessHeader = {
  systemPrompt: "Prefix stability verification system prompt.",
  standingRules: ["Preserve KV cache prefix across Zone 1-3."],
};

describe("Verification Criterion 2: Prefix-cache stability", () => {
  test("Zone 1–3 prefix is byte/token-identical across turns, mid-task pins, in-place supersede, restores, Stage-1 masking, and Stage-2 compaction; mutates once on closeTask, Zone 3 supersede, updatePlan, or consolidation", async () => {
    const store = new InMemorySessionStore();
    const provider = new MockProviderAdapter({ maxContextWindow: 100_000 });
    const summarizer = new DeterministicSummarizer();
    const clock = new ManualClock(1_000);
    const ids = createSequentialIdGenerator();
    const sessionId = asSessionId("prefix-stability");

    const session = await ContextSession.open({
      sessionId,
      store,
      provider,
      summarizer,
      clock,
      idGenerator: ids,
      budget: {
        ...DEFAULT_BUDGET_CONFIG,
        maskRecencyTurns: 1,
        minMaskTargetTokens: 200,
        minReclaimTokens: 400,
        compactionKeepRecentTurns: 1,
      },
    });

    // Establish Task 1 with one turn & one pin, then close so we have a populated Zone 3 + archived task
    const task1Id = session.state.activeTaskId;
    expect(task1Id).not.toBeNull();
    if (task1Id === null) return;

    await session.updatePlan("Initial Plan v1", "Setup");
    const zone3PinId = await session.pin({
      kind: "verbatim",
      content: "Settled invariant from Task 1",
    });
    await session.recordTurn({
      kind: "user_turn",
      turnId: asTurnId("t1-u1"),
      content: [{ kind: "text", text: "Archived context from Task 1" }],
      timestamp: clock.advance(1_000),
    });
    await session.closeTask({
      outcome: "completed",
      stubLine: "Task 1 done",
    });

    // Start Task 2 and capture baseline Zone 1–3 prefix bytes & fingerprint
    await session.startTask("Task 2");
    const baseline = await session.prepareRequest(HEADER, [
      { kind: "text", text: "Start Task 2" },
    ]);
    expect(baseline.status).toBe("ready");
    if (baseline.status !== "ready") return;
    const baseFp = baseline.projection.prefixFingerprint;
    const baseBytes = baseline.serialized.systemPrefixJson;

    // 1. Normal turns + tool calls -> IDENTICAL prefix
    await session.recordTurn({
      kind: "tool_exchange",
      turnId: asTurnId("t2-tool-1"),
      toolUses: [
        {
          kind: "tool_use",
          toolCallId: asToolCallId("c1"),
          name: "read_file",
          input: { path: "big.ts" },
        },
      ],
      toolResults: [
        {
          kind: "tool_result",
          toolCallId: asToolCallId("c1"),
          content: "D".repeat(3_200),
        },
      ],
      timestamp: clock.advance(1_000),
    });
    await session.recordTurn({
      kind: "assistant_turn",
      turnId: asTurnId("t2-a1"),
      content: [{ kind: "text", text: "Analyzed big.ts" }],
      timestamp: clock.advance(1_000),
    });

    const afterTurns = await session.prepareRequest(HEADER);
    expect(afterTurns.status).toBe("ready");
    if (afterTurns.status !== "ready") return;
    expect(afterTurns.projection.prefixFingerprint).toBe(baseFp);
    expect(afterTurns.serialized.systemPrefixJson).toBe(baseBytes);

    // 2. Mid-task in-place Pin + superseding that in-place pin -> IDENTICAL prefix
    const midPinId = await session.pin({
      kind: "verbatim",
      content: "Mid-task observation v1",
    });
    await session.supersedePin(midPinId, {
      kind: "verbatim",
      content: "Mid-task observation v2",
    });

    const afterMidPin = await session.prepareRequest(HEADER);
    expect(afterMidPin.status).toBe("ready");
    if (afterMidPin.status !== "ready") return;
    expect(afterMidPin.projection.prefixFingerprint).toBe(baseFp);
    expect(afterMidPin.serialized.systemPrefixJson).toBe(baseBytes);

    // 3. Restoring archived Task 1 into Zone 4 -> IDENTICAL prefix
    await session.restore(makeArchiveRef(sessionId, task1Id));
    const afterRestore = await session.prepareRequest(HEADER);
    expect(afterRestore.status).toBe("ready");
    if (afterRestore.status !== "ready") return;
    expect(afterRestore.projection.prefixFingerprint).toBe(baseFp);
    expect(afterRestore.serialized.systemPrefixJson).toBe(baseBytes);

    // 4. Stage-1 batch observation masking -> IDENTICAL prefix
    const stage1Res = await session.compactWorkingMaterial({
      runStage1: true,
      runStage2: false,
    });
    expect(stage1Res.stage1MaskedCount).toBe(1);
    const afterStage1 = await session.prepareRequest(HEADER);
    expect(afterStage1.status).toBe("ready");
    if (afterStage1.status !== "ready") return;
    expect(afterStage1.projection.prefixFingerprint).toBe(baseFp);
    expect(afterStage1.serialized.systemPrefixJson).toBe(baseBytes);

    // 5. Stage-2 mid-task compaction -> IDENTICAL prefix
    const stage2Res = await session.compactWorkingMaterial({
      runStage1: false,
      runStage2: true,
    });
    expect(stage2Res.stage2SpansCompacted).toBeGreaterThanOrEqual(1);
    const afterStage2 = await session.prepareRequest(HEADER);
    expect(afterStage2.status).toBe("ready");
    if (afterStage2.status !== "ready") return;
    expect(afterStage2.projection.prefixFingerprint).toBe(baseFp);
    expect(afterStage2.serialized.systemPrefixJson).toBe(baseBytes);

    // 6. Mid-task supersede of Zone 3 pin -> mutates ONCE immediately
    await session.supersedePin(zone3PinId, {
      kind: "verbatim",
      content: "Updated invariant from Task 2",
    });
    const afterZone3Supersede = await session.prepareRequest(HEADER);
    expect(afterZone3Supersede.status).toBe("ready");
    if (afterZone3Supersede.status !== "ready") return;
    expect(afterZone3Supersede.projection.prefixFingerprint).not.toBe(baseFp);
    const fpAfterSupersede = afterZone3Supersede.projection.prefixFingerprint;

    // 7. Mid-task updatePlan -> mutates ONCE immediately
    await session.updatePlan("Updated Plan v2", "Mid-task course correction");
    const afterPlanUpdate = await session.prepareRequest(HEADER);
    expect(afterPlanUpdate.status).toBe("ready");
    if (afterPlanUpdate.status !== "ready") return;
    expect(afterPlanUpdate.projection.prefixFingerprint).not.toBe(
      fpAfterSupersede,
    );
    const fpAfterPlan = afterPlanUpdate.projection.prefixFingerprint;

    // 8. closeTask -> repacks Zone 3 survivors ONCE
    await session.closeTask({
      outcome: "completed",
      stubLine: "Task 2 done",
    });
    await session.startTask("Task 3");
    const afterClose = await session.prepareRequest(HEADER);
    expect(afterClose.status).toBe("ready");
    if (afterClose.status !== "ready") return;
    expect(afterClose.projection.prefixFingerprint).not.toBe(fpAfterPlan);

    // And subsequent turns in Task 3 stay locked to the new minimal prefix
    const fpTask3 = afterClose.projection.prefixFingerprint;
    await session.recordTurn({
      kind: "user_turn",
      turnId: asTurnId("t3-u1"),
      content: [{ kind: "text", text: "Hello Task 3" }],
      timestamp: clock.advance(1_000),
    });
    const task3Turn2 = await session.prepareRequest(HEADER);
    expect(task3Turn2.status).toBe("ready");
    if (task3Turn2.status !== "ready") return;
    expect(task3Turn2.projection.prefixFingerprint).toBe(fpTask3);
  });
});

describe("R2-09: Zone 3 changes mid-task (spec property 2)", () => {
  test("a mid-task addLesson rewrites Zone 3 once: an accepted, deliberate cache miss", async () => {
    const clock = new ManualClock(1_000);
    const session = await ContextSession.open({
      sessionId: asSessionId("prefix-lesson"),
      store: new InMemorySessionStore(),
      provider: new MockProviderAdapter(),
      summarizer: new DeterministicSummarizer(),
      clock,
      idGenerator: createSequentialIdGenerator(),
    });
    await session.recordTurn({
      kind: "user_turn",
      turnId: asTurnId("u1"),
      content: [{ kind: "text", text: "working" }],
      timestamp: clock.advance(10),
    });
    const before = await session.prepareRequest(HEADER);
    await session.addLesson("The CI runner has no network access.");
    const after = await session.prepareRequest(HEADER);
    const later = await session.prepareRequest(HEADER);
    if (
      before.status !== "ready" ||
      after.status !== "ready" ||
      later.status !== "ready"
    ) {
      throw new Error("expected ready requests");
    }
    expect(after.projection.prefixFingerprint).not.toBe(
      before.projection.prefixFingerprint,
    );
    expect(
      after.projection.zone3Survivors?.activeLessons.map((l) => l.content),
    ).toEqual(["The CI runner has no network access."]);
    // One miss only: the next request reuses the new prefix.
    expect(later.projection.prefixFingerprint).toBe(
      after.projection.prefixFingerprint,
    );
  });
});

describe("R2-09: a late-approved pin goes in place under the active task", () => {
  test("approving an earlier task's proposal mid-task keeps the prefix, and the pin is promoted at close", async () => {
    const clock = new ManualClock(1_000);
    const session = await ContextSession.open({
      sessionId: asSessionId("prefix-late-approval"),
      store: new InMemorySessionStore(),
      provider: new MockProviderAdapter(),
      summarizer: new DeterministicSummarizer(),
      clock,
      idGenerator: createSequentialIdGenerator(),
    });
    const proposalId = await session.proposePin({
      kind: "verbatim",
      content: "Retry budget is 3.",
    });
    const closed = await session.closeTask({ outcome: "completed" });
    expect(closed.pendingProposals.map((p) => p.proposalId)).toEqual([
      proposalId,
    ]);
    const task2 = await session.startTask("Task 2");
    await session.recordTurn({
      kind: "user_turn",
      turnId: asTurnId("t2-u1"),
      content: [{ kind: "text", text: "working" }],
      timestamp: clock.advance(10),
    });
    const before = await session.prepareRequest(HEADER);
    await session.approveProposal(proposalId);
    const after = await session.prepareRequest(HEADER);
    if (before.status !== "ready" || after.status !== "ready") {
      throw new Error("expected ready requests");
    }
    expect(after.projection.prefixFingerprint).toBe(
      before.projection.prefixFingerprint,
    );
    const pin = [...session.state.pins.values()].find(
      (p) => p.provenance.proposalId === proposalId,
    );
    if (pin === undefined) throw new Error("expected the approved pin");
    expect(pin).toMatchObject({ placement: "in-place", createdTaskId: task2 });
    expect(
      after.projection.zone4WorkingMaterial.some(
        (e) => e.kind === "in_place_pin" && e.pinId === pin.pinId,
      ),
    ).toBe(true);

    const closed2 = await session.closeTask({ outcome: "completed" });
    expect(closed2.promotedPinIds).toEqual([pin.pinId]);
    expect(session.state.pins.get(pin.pinId)?.placement).toBe("consolidated");
  });

  test("with no active task a late approval is consolidated", async () => {
    const session = await ContextSession.open({
      sessionId: asSessionId("prefix-late-approval-idle"),
      store: new InMemorySessionStore(),
      provider: new MockProviderAdapter(),
      summarizer: new DeterministicSummarizer(),
      clock: new ManualClock(1_000),
      idGenerator: createSequentialIdGenerator(),
    });
    const proposalId = await session.proposePin({
      kind: "verbatim",
      content: "x",
    });
    await session.closeTask({ outcome: "completed" });
    await session.approveProposal(proposalId);
    const pin = [...session.state.pins.values()][0];
    expect(pin?.placement).toBe("consolidated");
  });
});
