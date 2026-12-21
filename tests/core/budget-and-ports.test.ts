import { describe, expect, test } from "bun:test";
import {
  DEFAULT_BUDGET_CONFIG,
  validateBudgetConfig,
} from "../../src/core/domain/budget.js";
import {
  InvariantViolationError,
  LessonCapExceededError,
} from "../../src/core/domain/errors.js";
import {
  asEventId,
  asLessonId,
  asPinId,
  asProposalId,
  asSessionId,
  asTaskId,
} from "../../src/core/domain/ids.js";
import { fold, foldAll } from "../../src/core/domain/state.js";
import { CAIRN_SCHEMA_VERSION } from "../../src/core/domain/types.js";
import {
  createDefaultIdGenerator,
  createSequentialIdGenerator,
  defaultClock,
} from "../../src/core/ports/runtime.js";

describe("BudgetConfig validation & runtime ports", () => {
  test("accepts DEFAULT_BUDGET_CONFIG and rejects negative or non-finite values", () => {
    expect(() => validateBudgetConfig(DEFAULT_BUDGET_CONFIG)).not.toThrow();
    expect(() =>
      validateBudgetConfig({ ...DEFAULT_BUDGET_CONFIG, lessonsCap: -1 }),
    ).toThrow(InvariantViolationError);
    expect(() =>
      validateBudgetConfig({
        ...DEFAULT_BUDGET_CONFIG,
        compactionThreshold: Number.POSITIVE_INFINITY,
      }),
    ).toThrow(InvariantViolationError);
  });

  test("sequential and default ID generators emit distinct prefixed IDs", () => {
    const seq = createSequentialIdGenerator();
    expect(seq.next("pin")).toBe("pin-1");
    expect(seq.next("pin")).toBe("pin-2");
    expect(seq.next("task")).toBe("task-3");

    const gen = createDefaultIdGenerator();
    const a = gen.next("ev");
    const b = gen.next("ev");
    expect(a.startsWith("ev-")).toBe(true);
    expect(b.startsWith("ev-")).toBe(true);
    expect(a).not.toBe(b);
    expect(typeof defaultClock.now()).toBe("number");
  });
});

describe("fold() additional authority & negative-path guards", () => {
  const sessionId = asSessionId("sess-neg");
  const taskId = asTaskId("task-1");

  const opened = foldAll([
    {
      eventId: asEventId("ev-1"),
      seq: 1,
      timestamp: 1_000,
      schemaVersion: CAIRN_SCHEMA_VERSION,
      type: "SessionOpened",
      sessionId,
      approvalMode: "strict",
      coldCacheMode: "advisory",
      budget: { ...DEFAULT_BUDGET_CONFIG, lessonsCap: 50 },
    },
    {
      eventId: asEventId("ev-2"),
      seq: 2,
      timestamp: 2_000,
      schemaVersion: 1,
      type: "TaskStarted",
      taskId,
    },
  ]);

  test("rejects resolving a proposal twice", () => {
    const withProposal = foldAll(
      [
        {
          eventId: asEventId("ev-3"),
          seq: 3,
          timestamp: 3_000,
          schemaVersion: 1,
          type: "ProposalCreated",
          proposalId: asProposalId("prop-1"),
          payload: { kind: "pin", pinKind: "verbatim", content: "Keep X" },
          provenance: { sourceTaskId: taskId },
          createdTaskId: taskId,
        },
        {
          eventId: asEventId("ev-4"),
          seq: 4,
          timestamp: 4_000,
          schemaVersion: 1,
          type: "ProposalResolved",
          proposalId: asProposalId("prop-1"),
          decision: "rejected",
        },
      ],
      opened,
    );

    expect(() =>
      fold(withProposal, {
        eventId: asEventId("ev-5"),
        seq: 5,
        timestamp: 5_000,
        schemaVersion: 1,
        type: "ProposalResolved",
        proposalId: asProposalId("prop-1"),
        decision: "approved",
        appliedArtifact: {
          kind: "pin",
          pinId: asPinId("p1"),
          placement: "in-place",
        },
      }),
    ).toThrow(InvariantViolationError);
  });

  test("rejects approving a lesson proposal that breaches lessonsCap without mutating state", () => {
    const withLessonProposal = foldAll(
      [
        {
          eventId: asEventId("ev-3"),
          seq: 3,
          timestamp: 3_000,
          schemaVersion: 1,
          type: "LessonAdded",
          lessonId: asLessonId("l1"),
          content: "Existing lesson",
          tokenCount: 40,
          sourceTaskId: taskId,
        },
        {
          eventId: asEventId("ev-4"),
          seq: 4,
          timestamp: 4_000,
          schemaVersion: 1,
          type: "ProposalCreated",
          proposalId: asProposalId("prop-l2"),
          payload: { kind: "lesson", content: "Too big lesson" },
          provenance: { sourceTaskId: taskId },
          createdTaskId: taskId,
        },
      ],
      opened,
    );

    expect(() =>
      fold(withLessonProposal, {
        eventId: asEventId("ev-5"),
        seq: 5,
        timestamp: 5_000,
        schemaVersion: 1,
        type: "ProposalResolved",
        proposalId: asProposalId("prop-l2"),
        decision: "approved",
        appliedArtifact: {
          kind: "lesson",
          lessonId: asLessonId("l2"),
          tokenCount: 25,
        },
      }),
    ).toThrow(LessonCapExceededError);

    expect(withLessonProposal.lessons.size).toBe(1);
    expect(
      withLessonProposal.proposals.get(asProposalId("prop-l2"))?.status,
    ).toBe("proposed");
  });

  test("rejects consolidating an in-place pin that has not been promoted to Zone 3", () => {
    const withInPlace = fold(opened, {
      eventId: asEventId("ev-3"),
      seq: 3,
      timestamp: 3_000,
      schemaVersion: 1,
      type: "PinCreated",
      pinId: asPinId("p-in-place"),
      kind: "verbatim",
      content: "Mid-task pin",
      placement: "in-place",
      provenance: { sourceTaskId: taskId },
      createdTaskId: taskId,
    });

    expect(() =>
      fold(withInPlace, {
        eventId: asEventId("ev-4"),
        seq: 4,
        timestamp: 4_000,
        schemaVersion: 1,
        type: "ConsolidationCommitted",
        consolidationId: "cons-1" as never,
        sourcePinIds: [asPinId("p-in-place")],
        mergedPins: [
          {
            pinId: asPinId("p-merged"),
            kind: "distilled",
            content: "Merged",
            provenance: { sourceTaskId: taskId },
            createdTaskId: taskId,
            mergedFrom: [asPinId("p-in-place")],
          },
        ],
      }),
    ).toThrow(InvariantViolationError);
  });
});
