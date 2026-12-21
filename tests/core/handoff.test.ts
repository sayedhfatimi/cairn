import { describe, expect, test } from "bun:test";
import {
  exportHandoff,
  planHandoffIngest,
} from "../../src/core/compiler/handoff.js";
import { DEFAULT_BUDGET_CONFIG } from "../../src/core/domain/budget.js";
import { InvariantViolationError } from "../../src/core/domain/errors.js";
import {
  asEventId,
  asLessonId,
  asPinId,
  asProposalId,
  asSessionId,
  asStubId,
  asTaskId,
  asTurnId,
  makeArchiveRef,
} from "../../src/core/domain/ids.js";
import { fold, foldAll } from "../../src/core/domain/state.js";
import { CAIRN_SCHEMA_VERSION } from "../../src/core/domain/types.js";
import { createSequentialIdGenerator } from "../../src/core/ports/runtime.js";

const CHILD_SESSION = asSessionId("child-sess");
const PARENT_SESSION = asSessionId("parent-sess");
const TASK_1 = asTaskId("task-1");
const TASK_2 = asTaskId("task-2");

describe("Lean handoff projections (exportHandoff & planHandoffIngest)", () => {
  const childState = foldAll([
    {
      eventId: asEventId("ev-1"),
      seq: 1,
      timestamp: 1_000,
      schemaVersion: CAIRN_SCHEMA_VERSION,
      type: "SessionOpened",
      sessionId: CHILD_SESSION,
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
      type: "PlanUpdated",
      content: "Implement parser module",
      reason: "Initial scope",
      sourceTaskId: TASK_1,
    },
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
        content: [{ kind: "text", text: "Huge noisy exploration trace" }],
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
      content: "All dates are UTC ISO-8601",
      placement: "in-place",
      provenance: { sourceTaskId: TASK_1 },
      createdTaskId: TASK_1,
    },
    {
      eventId: asEventId("ev-6"),
      seq: 6,
      timestamp: 6_000,
      schemaVersion: 1,
      type: "PinCreated",
      pinId: asPinId("p2"),
      kind: "distilled",
      content: "Drop trailing whitespace on parse",
      placement: "in-place",
      provenance: { sourceTaskId: TASK_1 },
      createdTaskId: TASK_1,
    },
    {
      eventId: asEventId("ev-7"),
      seq: 7,
      timestamp: 7_000,
      schemaVersion: 1,
      type: "LessonAdded",
      lessonId: asLessonId("l1"),
      content: "Fixture 3 uses CRLF line endings",
      tokenCount: 15,
      sourceTaskId: TASK_1,
    },
    {
      eventId: asEventId("ev-8"),
      seq: 8,
      timestamp: 8_000,
      schemaVersion: 1,
      type: "ProposalCreated",
      proposalId: asProposalId("unapproved-prop"),
      payload: {
        kind: "pin",
        pinKind: "distilled",
        content: "Unapproved draft should never leak into handoff",
      },
      provenance: { sourceTaskId: TASK_1 },
      createdTaskId: TASK_1,
    },
    {
      eventId: asEventId("ev-9"),
      seq: 9,
      timestamp: 9_000,
      schemaVersion: 1,
      type: "TaskClosed",
      taskId: TASK_1,
      outcome: "completed",
      stubId: asStubId("stub-1"),
      stubLine: "Parser implemented with 100% pass rate",
      archiveRef: makeArchiveRef(CHILD_SESSION, TASK_1),
    },
  ]);

  test("exportHandoff includes selected surviving knowledge and ZERO working material or unapproved proposals", () => {
    const bundle = exportHandoff(
      childState,
      {
        pinIds: [asPinId("p1")],
        summaryLine: "Child parser session handoff",
      },
      10_000,
    );

    expect(bundle.schemaVersion).toBe(1);
    expect(bundle.sourceSessionId).toBe(CHILD_SESSION);
    expect(bundle.livingPlan?.content).toBe("Implement parser module");
    expect(bundle.activePins.map((p) => p.pinId)).toEqual([asPinId("p1")]);
    expect(bundle.activeLessons.map((l) => l.lessonId)).toEqual([
      asLessonId("l1"),
    ]);
    expect(bundle.taskStubs.map((s) => s.stubId)).toEqual([asStubId("stub-1")]);

    const serialized = JSON.stringify(bundle);
    expect(serialized).not.toContain("Huge noisy exploration trace");
    expect(serialized).not.toContain("Unapproved draft");
    expect(serialized).not.toContain("Drop trailing whitespace");
  });

  test("exportHandoff honors includePlan=false, includeLessons=false, includeStubs=false", () => {
    const lean = exportHandoff(
      childState,
      {
        includePlan: false,
        includeLessons: false,
        includeStubs: false,
      },
      10_000,
    );

    expect(lean.livingPlan).toBeNull();
    expect(lean.activeLessons).toEqual([]);
    expect(lean.taskStubs).toEqual([]);
    expect(lean.activePins).toHaveLength(2);
  });

  test("planHandoffIngest absorbs child outcome as Task Stub + pending Proposals (never bypassing approval)", () => {
    const parentState = foldAll([
      {
        eventId: asEventId("ev-1"),
        seq: 1,
        timestamp: 1_000,
        schemaVersion: 1,
        type: "SessionOpened",
        sessionId: PARENT_SESSION,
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
        taskId: TASK_2,
      },
    ]);

    const bundle = exportHandoff(
      childState,
      { summaryLine: "Child parser completed" },
      10_000,
    );

    const ids = createSequentialIdGenerator();
    const ingestEvent = planHandoffIngest(parentState, bundle, {
      idGenerator: ids,
      now: 12_000,
      includePlanProposal: true,
    });

    const nextParent = fold(parentState, ingestEvent);

    // Zero silent promotion: pins, lessons, and livingPlan remain untouched until approved
    expect(nextParent.pins.size).toBe(0);
    expect(nextParent.lessons.size).toBe(0);
    expect(nextParent.livingPlan).toBeNull();

    // Handoff stub added + 4 pending proposals (2 pins + 1 lesson + 1 plan)
    expect(nextParent.stubs.size).toBe(1);
    const stub = [...nextParent.stubs.values()][0];
    expect(stub?.outcome).toBe("handoff");
    expect(stub?.summaryLine).toBe("Child parser completed");
    expect(stub?.archiveRefs).toEqual([makeArchiveRef(CHILD_SESSION, TASK_1)]);

    expect(nextParent.proposals.size).toBe(4);
    for (const proposal of nextParent.proposals.values()) {
      expect(proposal.status).toBe("proposed");
      expect(proposal.epistemicStatus).toBe("derived");
    }
  });

  test("rejects exportHandoff on an unopened state", () => {
    expect(() =>
      exportHandoff(
        {
          ...childState,
          opened: false,
          sessionId: null,
        },
        undefined,
        10_000,
      ),
    ).toThrow(InvariantViolationError);
  });
});
