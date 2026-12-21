import { describe, expect, test } from "bun:test";
import type { Lesson } from "../../src/core/domain/entities.js";
import {
  InvariantViolationError,
  LessonCapExceededError,
} from "../../src/core/domain/errors.js";
import {
  asLessonId,
  asSessionId,
  asTaskId,
  asToolCallId,
  asTurnId,
  makeArchiveRef,
  parseArchiveRef,
} from "../../src/core/domain/ids.js";
import {
  assertLessonCap,
  assertNoOrphanedToolBlocks,
  validateAtomicTurnGroup,
} from "../../src/core/domain/invariants.js";
import type { AtomicTurnGroup } from "../../src/core/domain/types.js";

describe("domain branded IDs & ArchiveRef", () => {
  test("rejects empty or whitespace-only branded IDs", () => {
    expect(() => asSessionId("")).toThrow(InvariantViolationError);
    expect(() => asTaskId("   ")).toThrow(InvariantViolationError);
    expect(() => asTurnId("\t\n")).toThrow(InvariantViolationError);
    expect(() => asToolCallId("")).toThrow(InvariantViolationError);
  });

  test("round-trips task, turn, and tool-output ArchiveRefs", () => {
    const s = asSessionId("sess-1");
    const t = asTaskId("task-2");
    const turn = asTurnId("turn-9");
    const call = asToolCallId("call-abc");

    const taskRef = makeArchiveRef(s, t);
    expect(parseArchiveRef(taskRef)).toEqual({ sessionId: s, taskId: t });

    const turnRef = makeArchiveRef(s, t, turn);
    expect(parseArchiveRef(turnRef)).toEqual({
      sessionId: s,
      taskId: t,
      turnId: turn,
    });

    const toolRef = makeArchiveRef(s, t, turn, call);
    expect(parseArchiveRef(toolRef)).toEqual({
      sessionId: s,
      taskId: t,
      turnId: turn,
      toolCallId: call,
    });
  });

  test("rejects malformed ArchiveRefs", () => {
    expect(() => parseArchiveRef("not-a-ref" as never)).toThrow(
      InvariantViolationError,
    );
    expect(() => parseArchiveRef("cairn://only-session" as never)).toThrow(
      InvariantViolationError,
    );
  });
});

describe("AtomicTurnGroup structural invariants", () => {
  test("accepts valid user_turn and assistant_turn", () => {
    const userTurn: AtomicTurnGroup = {
      kind: "user_turn",
      turnId: asTurnId("turn-1"),
      content: [{ kind: "text", text: "Fix the adapter retry loop" }],
      timestamp: 1_000,
    };
    const assistantTurn: AtomicTurnGroup = {
      kind: "assistant_turn",
      turnId: asTurnId("turn-2"),
      content: [{ kind: "text", text: "Inspecting retry loop now." }],
      timestamp: 2_000,
    };

    expect(() => validateAtomicTurnGroup(userTurn)).not.toThrow();
    expect(() => validateAtomicTurnGroup(assistantTurn)).not.toThrow();
  });

  test("rejects empty content in user_turn or assistant_turn", () => {
    const emptyUser: AtomicTurnGroup = {
      kind: "user_turn",
      turnId: asTurnId("turn-1"),
      content: [],
      timestamp: 1_000,
    };
    expect(() => validateAtomicTurnGroup(emptyUser)).toThrow(
      InvariantViolationError,
    );
  });

  test("accepts tool_exchange with 1-to-1 matching toolCallIds (regardless of result order)", () => {
    const exchange: AtomicTurnGroup = {
      kind: "tool_exchange",
      turnId: asTurnId("turn-3"),
      assistantPreamble: [{ kind: "text", text: "Reading two files" }],
      toolUses: [
        {
          kind: "tool_use",
          toolCallId: asToolCallId("call-1"),
          name: "read_file",
          input: { path: "a.ts" },
        },
        {
          kind: "tool_use",
          toolCallId: asToolCallId("call-2"),
          name: "read_file",
          input: { path: "b.ts" },
        },
      ],
      toolResults: [
        {
          kind: "tool_result",
          toolCallId: asToolCallId("call-2"),
          content: "contents of b",
        },
        {
          kind: "tool_result",
          toolCallId: asToolCallId("call-1"),
          content: "contents of a",
        },
      ],
      timestamp: 3_000,
    };

    expect(() => validateAtomicTurnGroup(exchange)).not.toThrow();
  });

  test("rejects orphaned tool_use", () => {
    const orphanedUse: AtomicTurnGroup = {
      kind: "tool_exchange",
      turnId: asTurnId("turn-4"),
      toolUses: [
        {
          kind: "tool_use",
          toolCallId: asToolCallId("call-1"),
          name: "read_file",
          input: {},
        },
        {
          kind: "tool_use",
          toolCallId: asToolCallId("call-missing"),
          name: "grep",
          input: {},
        },
      ],
      toolResults: [
        {
          kind: "tool_result",
          toolCallId: asToolCallId("call-1"),
          content: "ok",
        },
      ],
      timestamp: 4_000,
    };

    expect(() => validateAtomicTurnGroup(orphanedUse)).toThrow(
      InvariantViolationError,
    );
  });

  test("rejects orphaned tool_result", () => {
    const orphanedResult: AtomicTurnGroup = {
      kind: "tool_exchange",
      turnId: asTurnId("turn-5"),
      toolUses: [
        {
          kind: "tool_use",
          toolCallId: asToolCallId("call-1"),
          name: "read_file",
          input: {},
        },
      ],
      toolResults: [
        {
          kind: "tool_result",
          toolCallId: asToolCallId("call-1"),
          content: "ok",
        },
        {
          kind: "tool_result",
          toolCallId: asToolCallId("call-stray"),
          content: "stray",
        },
      ],
      timestamp: 5_000,
    };

    expect(() => validateAtomicTurnGroup(orphanedResult)).toThrow(
      InvariantViolationError,
    );
  });

  test("rejects duplicate toolCallId in toolUses or toolResults", () => {
    const dupUse: AtomicTurnGroup = {
      kind: "tool_exchange",
      turnId: asTurnId("turn-6"),
      toolUses: [
        {
          kind: "tool_use",
          toolCallId: asToolCallId("call-dup"),
          name: "a",
          input: {},
        },
        {
          kind: "tool_use",
          toolCallId: asToolCallId("call-dup"),
          name: "b",
          input: {},
        },
      ],
      toolResults: [
        {
          kind: "tool_result",
          toolCallId: asToolCallId("call-dup"),
          content: "ok",
        },
      ],
      timestamp: 6_000,
    };

    expect(() => validateAtomicTurnGroup(dupUse)).toThrow(
      InvariantViolationError,
    );
  });

  test("assertNoOrphanedToolBlocks rejects unpaired tool_use or tool_result sequences", () => {
    expect(() =>
      assertNoOrphanedToolBlocks([
        { kind: "tool_use", toolCallId: asToolCallId("c1") },
        { kind: "tool_result", toolCallId: asToolCallId("c1") },
      ]),
    ).not.toThrow();

    expect(() =>
      assertNoOrphanedToolBlocks([
        { kind: "tool_use", toolCallId: asToolCallId("c1") },
      ]),
    ).toThrow(InvariantViolationError);

    expect(() =>
      assertNoOrphanedToolBlocks([
        { kind: "tool_result", toolCallId: asToolCallId("c2") },
      ]),
    ).toThrow(InvariantViolationError);
  });
});

describe("Lesson token-cap invariant", () => {
  const mkLesson = (id: string, tokens: number): Lesson => ({
    lessonId: asLessonId(id),
    content: `Lesson ${id}`,
    tokenCount: tokens,
    status: "active",
    epistemicStatus: "authoritative",
    sourceTaskId: asTaskId("task-1"),
    createdAt: 1_000,
    createdSeq: 2,
  });

  test("allows adding a lesson within cap and blocks silent eviction above cap", () => {
    const active = [mkLesson("l1", 120), mkLesson("l2", 150)];
    expect(() => assertLessonCap(active, 30, 300)).not.toThrow();

    try {
      assertLessonCap(active, 40, 300);
      expect.unreachable("should have thrown LessonCapExceededError");
    } catch (err) {
      expect(err).toBeInstanceOf(LessonCapExceededError);
      const capErr = err as LessonCapExceededError;
      expect(capErr.currentTokens).toBe(270);
      expect(capErr.attemptedTokens).toBe(310);
      expect(capErr.capTokens).toBe(300);
      expect(capErr.activeLessonIds).toEqual([
        asLessonId("l1"),
        asLessonId("l2"),
      ]);
    }
  });

  test("allows replacing existing lessons to fit under cap and rejects unknown replacement IDs", () => {
    const active = [mkLesson("l1", 120), mkLesson("l2", 150)];
    expect(() =>
      assertLessonCap(active, 100, 300, [asLessonId("l1")]),
    ).not.toThrow();

    expect(() =>
      assertLessonCap(active, 50, 300, [asLessonId("does-not-exist")]),
    ).toThrow(InvariantViolationError);
  });
});
