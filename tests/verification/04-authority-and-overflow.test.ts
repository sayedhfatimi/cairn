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
  ContextSession,
  DEFAULT_BUDGET_CONFIG,
  type HarnessHeader,
  LessonCapExceededError,
} from "../../src/core/index.js";
import { createSequentialIdGenerator } from "../../src/core/ports/runtime.js";

const HEADER: HarnessHeader = { systemPrompt: "Authority & overflow safety" };

describe("Verification Criterion 4: Authority & overflow safety", () => {
  test("no model proposal silently promotes to authoritative status in either strict or provisional mode, even across closeTask", async () => {
    for (const approvalMode of ["strict", "provisional"] as const) {
      const store = new InMemorySessionStore();
      const provider = new MockProviderAdapter();
      const summarizer = new DeterministicSummarizer();
      const clock = new ManualClock(1_000);

      const session = await ContextSession.open({
        sessionId: asSessionId(`auth-${approvalMode}`),
        store,
        provider,
        summarizer,
        clock,
        idGenerator: createSequentialIdGenerator(),
        approvalMode,
      });

      await session.proposePin({
        kind: "verbatim",
        content: "Model proposed pin",
      });
      await session.proposeDistilledPin({
        sourceText: "Model proposed distilled pin",
      });
      await session.proposeLesson("Model proposed lesson");
      await session.proposePlanUpdate("Model proposed plan", "Auto reason");

      const midTask = await session.prepareRequest(HEADER);
      expect(midTask.status).toBe("ready");
      if (midTask.status === "ready") {
        expect(midTask.projection.zone2LivingPlan).toBeNull();
        expect(midTask.projection.zone3Survivors).toBeNull();
        if (approvalMode === "strict") {
          expect(midTask.projection.zone4WorkingMaterial).toEqual([]);
        } else {
          expect(midTask.projection.zone4WorkingMaterial).toHaveLength(4);
          for (const item of midTask.projection.zone4WorkingMaterial) {
            expect(item.kind).toBe("provisional_proposal");
            if (item.kind === "provisional_proposal") {
              expect(item.marker).toBe("[PROVISIONAL — UNAPPROVED]");
            }
          }
        }
      }

      const closed = await session.closeTask({
        outcome: "completed",
        stubLine: "Closed without approving proposals",
      });
      expect(closed.pendingProposals).toHaveLength(4);
      expect(session.state.pins.size).toBe(0);
      expect(session.state.lessons.size).toBe(0);
      expect(session.state.livingPlan).toBeNull();

      // Next task has zero promoted proposals AND zero lingering provisional markers
      await session.startTask("Next task");
      const nextPrep = await session.prepareRequest(HEADER);
      expect(nextPrep.status).toBe("ready");
      if (nextPrep.status === "ready") {
        expect(nextPrep.projection.zone2LivingPlan).toBeNull();
        expect(nextPrep.projection.zone3Survivors?.activePins).toEqual([]);
        expect(nextPrep.projection.zone3Survivors?.activeLessons).toEqual([]);
        expect(nextPrep.projection.zone4WorkingMaterial).toEqual([]);
      }
    }
  });

  test("protected zones breaching minWorkingHeadroom always return BudgetConflict and never silently evict Pins or Lessons (including on model switch)", async () => {
    const store = new InMemorySessionStore();
    const governance = new ScriptedGovernancePort();
    const largeProvider = new MockProviderAdapter({
      modelId: "large-200k",
      maxContextWindow: 200_000,
    });
    const smallProvider = new MockProviderAdapter({
      modelId: "small-4k",
      maxContextWindow: 4_000,
    });

    const session = await ContextSession.open({
      sessionId: asSessionId("overflow-safe"),
      store,
      provider: largeProvider,
      summarizer: new DeterministicSummarizer(),
      governance,
      clock: new ManualClock(1_000),
      idGenerator: createSequentialIdGenerator(),
      budget: {
        ...DEFAULT_BUDGET_CONFIG,
        outputReserve: 500,
        minWorkingHeadroom: 1_500,
        lessonsCap: 400,
      },
    });

    await session.updatePlan("Core architecture plan", "Setup");
    const pin1 = await session.pin({
      kind: "verbatim",
      content: "P".repeat(6_000), // 1,500 tokens
    });
    const pin2 = await session.pin({
      kind: "verbatim",
      content: "Q".repeat(4_000), // 1,000 tokens
    });
    const lesson1 = await session.addLesson("L".repeat(800)); // 200 tokens

    // Lesson cap blocks silent eviction
    await expect(session.addLesson("M".repeat(1_000))).rejects.toThrow(
      LessonCapExceededError,
    );
    expect(session.state.lessons.get(lesson1)?.status).toBe("active");

    await session.closeTask({ outcome: "completed", stubLine: "Task 1" });
    await session.startTask("Task 2");

    // Switch to smaller model: protected (~2,750 tok) + outputReserve (500) leaves ~750 < 1,500 minWorkingHeadroom
    const onSmallModel = session.switchProvider(smallProvider);
    const result = await onSmallModel.prepareRequest(HEADER);

    expect(result.status).toBe("blocked");
    if (result.status === "blocked") {
      expect(result.reason.kind).toBe("BudgetConflict");
      if (result.reason.kind === "BudgetConflict") {
        expect(result.reason.cause).toBe("protected_headroom_breached");
      }
    }
    expect(governance.presentedConflicts).toHaveLength(1);

    // Every Pin, Lesson, and Living Plan remains completely intact and active
    expect(session.state.pins.get(pin1)?.status).toBe("active");
    expect(session.state.pins.get(pin2)?.status).toBe("active");
    expect(session.state.lessons.get(lesson1)?.status).toBe("active");
    expect(session.state.livingPlan?.revision).toBe(1);
  });

  test("working-material overflow caused by in-place mid-task pins returns BudgetConflict(working_material_overflow) and never silently drops pins", async () => {
    const store = new InMemorySessionStore();
    const provider = new MockProviderAdapter({ maxContextWindow: 5_000 });

    const session = await ContextSession.open({
      sessionId: asSessionId("in-place-overflow"),
      store,
      provider,
      summarizer: new DeterministicSummarizer(),
      clock: new ManualClock(1_000),
      idGenerator: createSequentialIdGenerator(),
      budget: {
        ...DEFAULT_BUDGET_CONFIG,
        outputReserve: 500,
        minWorkingHeadroom: 1_000,
        compactionThreshold: 2_000,
      },
    });

    const p1 = await session.pin({
      kind: "verbatim",
      content: "R".repeat(12_000), // 3,000 tokens in-place
    });
    const p2 = await session.pin({
      kind: "verbatim",
      content: "S".repeat(8_000), // 2,000 tokens in-place -> exceeds 5,000 window even after compaction
    });

    const res = await session.prepareRequest(HEADER, [
      { kind: "text", text: "Continue" },
    ]);
    expect(res.status).toBe("blocked");
    if (res.status === "blocked") {
      expect(res.reason.kind).toBe("BudgetConflict");
      if (res.reason.kind === "BudgetConflict") {
        expect(res.reason.cause).toBe("working_material_overflow");
        expect(res.reason.inPlacePinTokens).toBeGreaterThanOrEqual(5_000);
      }
    }
    expect(session.state.pins.get(p1)?.status).toBe("active");
    expect(session.state.pins.get(p2)?.status).toBe("active");
  });
});
