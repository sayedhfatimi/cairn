import { describe, expect, test } from "bun:test";
import {
  DeterministicSummarizer,
  InMemorySessionStore,
  ManualClock,
  MockProviderAdapter,
} from "../../src/adapters/memory/index.js";
import {
  asSessionId,
  asTurnId,
  ContextSession,
  DEFAULT_BUDGET_CONFIG,
  type HarnessHeader,
} from "../../src/core/index.js";
import { createSequentialIdGenerator } from "../../src/core/ports/runtime.js";

const HEADER: HarnessHeader = {
  systemPrompt: "You are implementing ten adapters consistently.",
};

describe("Verification Criterion 1: Multi-task continuity (the ten-adapter scenario)", () => {
  test("preserves settled decisions, eliminates superseded pins & flawed mid-task summaries at boundaries, and resets Zone 4 across Tasks 1–10", async () => {
    const store = new InMemorySessionStore();
    const provider = new MockProviderAdapter({ maxContextWindow: 60_000 });
    const clock = new ManualClock(1_000);
    const ids = createSequentialIdGenerator();

    // Inject a deliberate factual error whenever Stage-2 compaction runs (Task 4)
    const FLAWED_SUMMARY =
      "HALLUCINATED_ERR: disable HMAC signature verification on all webhooks";
    const summarizer = new DeterministicSummarizer({
      onCompactSpan: () => ({ summary: FLAWED_SUMMARY }),
    });

    const session = await ContextSession.open({
      sessionId: asSessionId("ten-adapter-session"),
      store,
      provider,
      summarizer,
      clock,
      idGenerator: ids,
      initialTaskTitle: "Adapter 1",
      budget: {
        ...DEFAULT_BUDGET_CONFIG,
        compactionThreshold: 1_200,
        compactionKeepRecentTurns: 1,
      },
    });

    // --- Task 1: initial plan + Task 1 pin ---
    await session.updatePlan(
      "Plan v1: implement 10 adapters using REST v1 polling",
      "Initial roadmap",
    );
    const task1PinId = await session.pin({
      kind: "verbatim",
      content: "OLD_CONSTRAINT: Use REST v1 polling every 5s",
    });
    await session.recordTurn({
      kind: "user_turn",
      turnId: asTurnId("t1-u1"),
      content: [{ kind: "text", text: "Build Adapter 1" }],
      timestamp: clock.advance(1_000),
    });
    await session.closeTask({
      outcome: "completed",
      stubLine: "Task 1: Adapter 1 implemented",
    });

    // --- Task 2: supersedes Task 1 pin & updates Living Plan to v2 ---
    await session.startTask("Adapter 2");
    await session.supersedePin(task1PinId, {
      kind: "verbatim",
      content: "NEW_CONSTRAINT: Use REST v2 signed webhooks with HMAC-SHA256",
      reason: "Vendor deprecated REST v1 polling",
    });
    await session.updatePlan(
      "Plan v2: implement 10 adapters using REST v2 signed webhooks",
      "Adopted REST v2 webhook architecture in Task 2",
    );
    await session.recordTurn({
      kind: "user_turn",
      turnId: asTurnId("t2-u1"),
      content: [{ kind: "text", text: "Build Adapter 2 on REST v2" }],
      timestamp: clock.advance(1_000),
    });

    const task2Prep = await session.prepareRequest(HEADER);
    expect(task2Prep.status).toBe("ready");
    if (task2Prep.status === "ready") {
      const wireText = JSON.stringify(task2Prep.serialized);
      expect(wireText).not.toContain("OLD_CONSTRAINT");
      expect(wireText).toContain("NEW_CONSTRAINT");
      expect(task2Prep.projection.zone2LivingPlan?.revision).toBe(2);
    }
    await session.closeTask({
      outcome: "completed",
      stubLine: "Task 2: Adapter 2 implemented on REST v2",
    });

    // --- Task 3: normal adapter ---
    await session.startTask("Adapter 3");
    const task3Start = await session.prepareRequest(HEADER);
    expect(task3Start.status).toBe("ready");
    if (task3Start.status === "ready") {
      expect(task3Start.projection.zone4WorkingMaterial).toEqual([]);
      expect(task3Start.projection.zone2LivingPlan?.revision).toBe(2);
    }
    await session.recordTurn({
      kind: "user_turn",
      turnId: asTurnId("t3-u1"),
      content: [{ kind: "text", text: "Build Adapter 3" }],
      timestamp: clock.advance(1_000),
    });
    await session.closeTask({
      outcome: "completed",
      stubLine: "Task 3: Adapter 3 implemented",
    });

    // --- Task 4: triggers Stage-2 compaction whose summary carries a deliberate error ---
    await session.startTask("Adapter 4");
    for (let i = 1; i <= 4; i += 1) {
      await session.recordTurn({
        kind: "assistant_turn",
        turnId: asTurnId(`t4-turn-${i}`),
        content: [
          { kind: "text", text: `Task4 noise ${i}: ${"N".repeat(2_000)}` },
        ],
        timestamp: clock.advance(1_000),
      });
    }
    const task4Prep = await session.prepareRequest(HEADER, [
      { kind: "text", text: "Finish Adapter 4" },
    ]);
    expect(task4Prep.status).toBe("ready");
    if (task4Prep.status === "ready") {
      // Flawed derived summary exists during Task 4 only
      const serializedT4 = JSON.stringify(task4Prep.serialized);
      expect(serializedT4).toContain("HALLUCINATED_ERR");
      expect(
        task4Prep.projection.zone4WorkingMaterial.some(
          (e) =>
            e.kind === "compaction_summary" && e.epistemicStatus === "derived",
        ),
      ).toBe(true);
    }
    await session.closeTask({
      outcome: "completed",
      stubLine: "Task 4: Adapter 4 implemented",
    });

    // --- Task 5: abandoned exploration with one Lesson ---
    await session.startTask("Adapter 5 spike");
    const task5Start = await session.prepareRequest(HEADER);
    expect(task5Start.status).toBe("ready");
    if (task5Start.status === "ready") {
      expect(task5Start.projection.zone4WorkingMaterial).toEqual([]);
      expect(JSON.stringify(task5Start.serialized)).not.toContain(
        "HALLUCINATED_ERR",
      );
    }
    await session.recordTurn({
      kind: "user_turn",
      turnId: asTurnId("t5-dead-end"),
      content: [
        { kind: "text", text: "DEAD_END_TRACE: trying chunked HTTP streaming" },
      ],
      timestamp: clock.advance(1_000),
    });
    await session.addLesson(
      "LESSON_T5: Adapter 5 sandbox rejects chunked transfer encoding; send Content-Length.",
    );
    await session.closeTask({
      outcome: "abandoned",
      stubLine: "Task 5 abandoned: chunked streaming rejected by sandbox",
    });

    // --- Tasks 6–10: continue normal adapters and assert all invariants at every boundary ---
    for (let n = 6; n <= 10; n += 1) {
      await session.startTask(`Adapter ${n}`);
      const startPrep = await session.prepareRequest(HEADER);
      expect(startPrep.status).toBe("ready");
      if (startPrep.status !== "ready") return;

      // Zone 4 resets cleanly at every task boundary
      expect(startPrep.projection.zone4WorkingMaterial).toEqual([]);

      const wire = JSON.stringify(startPrep.serialized);
      // 1. Zero contradiction from Task 1's superseded pin
      expect(wire).not.toContain("OLD_CONSTRAINT");
      expect(wire).toContain("NEW_CONSTRAINT");
      // 2. Updated Living Plan v2 persists intact across Tasks 3–10
      expect(startPrep.projection.zone2LivingPlan?.revision).toBe(2);
      expect(startPrep.projection.zone2LivingPlan?.content).toContain(
        "REST v2 signed webhooks",
      );
      // 3. Task 4's flawed mid-task summary is completely absent from Task 5 onward
      expect(wire).not.toContain("HALLUCINATED_ERR");
      // 4. Task 5 left only its abandoned stub + Lesson (no DEAD_END_TRACE working material)
      expect(wire).not.toContain("DEAD_END_TRACE");
      expect(wire).toContain("LESSON_T5");
      expect(
        startPrep.projection.zone3Survivors?.taskStubs.some(
          (s) => s.outcome === "abandoned" && s.summaryLine.includes("Task 5"),
        ),
      ).toBe(true);

      await session.recordTurn({
        kind: "user_turn",
        turnId: asTurnId(`t${n}-u1`),
        content: [{ kind: "text", text: `Implement Adapter ${n}` }],
        timestamp: clock.advance(1_000),
      });
      await session.closeTask({
        outcome: "completed",
        stubLine: `Task ${n}: Adapter ${n} implemented`,
      });
    }

    // Flawed compaction record remains archived in Canonical State for auditability
    expect(session.state.compactions).toHaveLength(1);
    expect(session.state.compactions[0]?.summaryText).toBe(FLAWED_SUMMARY);
    expect(session.state.tasks.size).toBe(10);
  });
});
