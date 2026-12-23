import { describe, expect, test } from "bun:test";
import {
  DeterministicSummarizer,
  InMemorySessionStore,
  ManualClock,
  MockProviderAdapter,
} from "../../src/adapters/memory/index.js";
import { ContextSession } from "../../src/core/application/context-session.js";
import { planStage2CompactionSpans } from "../../src/core/compiler/compaction.js";
import {
  reconcileRecordedTurns,
  turnGroupsEquivalent,
} from "../../src/core/compiler/reconcile.js";
import { InvariantViolationError } from "../../src/core/domain/errors.js";
import type { CanonicalEvent } from "../../src/core/domain/events.js";
import {
  asBatchId,
  asCompactionId,
  asSessionId,
  asToolCallId,
  asTurnId,
  makeArchiveRef,
  type TaskId,
  type TurnId,
} from "../../src/core/domain/ids.js";
import {
  createStateSnapshot,
  isValidStateSnapshot,
  restoreStateFromSnapshot,
} from "../../src/core/domain/snapshot.js";
import {
  type CanonicalSessionState,
  createInitialState,
  fold,
  foldAll,
} from "../../src/core/domain/state.js";
import type {
  AtomicTurnGroup,
  HarnessHeader,
} from "../../src/core/domain/types.js";
import { createSequentialIdGenerator } from "../../src/core/ports/runtime.js";
import {
  apply,
  buildBaseState,
  describeError,
  next,
  SESSION,
  TASK_0,
  TASK_1,
} from "./domain-characterisation.cases.js";

const user = (id: string, text: string, timestamp = 1): AtomicTurnGroup => ({
  kind: "user_turn",
  turnId: asTurnId(id),
  content: [{ kind: "text", text }],
  timestamp,
});

const assistant = (
  id: string,
  text: string,
  timestamp = 1,
): AtomicTurnGroup => ({
  kind: "assistant_turn",
  turnId: asTurnId(id),
  content: [{ kind: "text", text }],
  timestamp,
});

const tool = (
  id: string,
  callId: string,
  result: string | null,
  metadata?: Record<string, unknown>,
): AtomicTurnGroup => ({
  kind: "tool_exchange",
  turnId: asTurnId(id),
  assistantPreamble: [{ kind: "text", text: "reading" }],
  toolUses: [
    {
      kind: "tool_use",
      toolCallId: asToolCallId(callId),
      name: "read",
      input: { path: "a.ts" },
      ...(metadata !== undefined ? { providerMetadata: metadata } : {}),
    },
  ],
  toolResults:
    result === null
      ? []
      : [
          {
            kind: "tool_result",
            toolCallId: asToolCallId(callId),
            content: result,
          },
        ],
  timestamp: 1,
});

const rec = (turnGroup: AtomicTurnGroup, msgIndex?: number) => ({
  turnId: turnGroup.turnId,
  turnGroup,
  ...(msgIndex !== undefined ? { msgIndex } : {}),
});

/** A candidate converted from the host list: a different id and timestamp than recorded. */
const cand = (turnGroup: AtomicTurnGroup, msgIndex?: number) => ({
  turnGroup: {
    ...turnGroup,
    turnId: asTurnId(`c-${turnGroup.turnId}`),
    timestamp: 99,
  },
  ...(msgIndex !== undefined ? { msgIndex } : {}),
});

describe("turnGroupsEquivalent", () => {
  test("ignores turnId and timestamp only", () => {
    expect(turnGroupsEquivalent(user("a", "hi", 1), user("b", "hi", 2))).toBe(
      true,
    );
    expect(turnGroupsEquivalent(user("a", "hi"), user("a", "ho"))).toBe(false);
    expect(turnGroupsEquivalent(user("a", "hi"), assistant("a", "hi"))).toBe(
      false,
    );
  });

  test("compares tool exchanges structurally, providerMetadata included", () => {
    expect(
      turnGroupsEquivalent(
        tool("a", "c1", "out", { sig: "x" }),
        tool("b", "c1", "out", { sig: "x" }),
      ),
    ).toBe(true);
    expect(
      turnGroupsEquivalent(
        tool("a", "c1", "out", { sig: "x" }),
        tool("a", "c1", "out", { sig: "y" }),
      ),
    ).toBe(false);
    expect(
      turnGroupsEquivalent(tool("a", "c1", "out"), tool("a", "c1", "other")),
    ).toBe(false);
    expect(
      turnGroupsEquivalent(tool("a", "c1", "out"), tool("a", "c2", "out")),
    ).toBe(false);
  });

  test("key order does not matter", () => {
    const a = user("a", "hi");
    const reordered = {
      timestamp: 5,
      content: [{ text: "hi", kind: "text" }],
      turnId: asTurnId("z"),
      kind: "user_turn",
    } as AtomicTurnGroup;
    expect(turnGroupsEquivalent(a, reordered)).toBe(true);
  });
});

describe("reconcileRecordedTurns", () => {
  const u1 = user("u1", "fix the bug");
  const t1 = tool("t1", "c1", "file body");
  const a1 = assistant("a1", "done");
  const u2 = user("u2", "thanks");

  test("all match: new candidates follow the last matched turn", () => {
    const result = reconcileRecordedTurns(
      [rec(u1, 0), rec(t1, 1), rec(a1, 3)],
      [cand(u1, 0), cand(t1, 1), cand(a1, 3), cand(u2, 4)],
    );
    expect(result).toEqual({
      outcome: "matched",
      matched: 3,
      divergedAt: null,
      withdrawable: [],
      pendingTail: false,
    });
  });

  test("all match with nothing recorded or nothing new", () => {
    expect(reconcileRecordedTurns([], [cand(u1, 0)])).toEqual({
      outcome: "matched",
      matched: 0,
      divergedAt: null,
      withdrawable: [],
      pendingTail: false,
    });
    expect(reconcileRecordedTurns([rec(u1, 0)], [cand(u1, 0)])).toEqual({
      outcome: "matched",
      matched: 1,
      divergedAt: null,
      withdrawable: [],
      pendingTail: false,
    });
    expect(reconcileRecordedTurns([], [])).toEqual({
      outcome: "matched",
      matched: 0,
      divergedAt: null,
      withdrawable: [],
      pendingTail: false,
    });
  });

  test("shorter with no new content is reported distinctly", () => {
    expect(
      reconcileRecordedTurns(
        [rec(u1, 0), rec(t1, 1), rec(a1, 3)],
        [cand(u1, 0), cand(t1, 1)],
      ),
    ).toEqual({
      outcome: "shorter",
      matched: 2,
      divergedAt: null,
      withdrawable: [],
      pendingTail: false,
    });
    expect(reconcileRecordedTurns([rec(u1, 0)], [])).toEqual({
      outcome: "shorter",
      matched: 0,
      divergedAt: null,
      withdrawable: [],
      pendingTail: false,
    });
  });

  test("divergence mid-list lists the recorded turns from it on", () => {
    expect(
      reconcileRecordedTurns(
        [rec(u1, 0), rec(t1, 1), rec(a1, 3)],
        [cand(u1, 0), cand(user("u1b", "retyped"), 1)],
      ),
    ).toEqual({
      outcome: "diverged",
      matched: 1,
      divergedAt: 1,
      withdrawable: [asTurnId("t1"), asTurnId("a1")],
      pendingTail: false,
    });
  });

  test("same-length revert and retype diverges at the changed turn", () => {
    expect(
      reconcileRecordedTurns(
        [rec(u1, 0), rec(a1, 1)],
        [cand(u1, 0), cand(assistant("x", "different"), 1)],
      ),
    ).toEqual({
      outcome: "diverged",
      matched: 1,
      divergedAt: 1,
      withdrawable: [asTurnId("a1")],
      pendingTail: false,
    });
  });

  test("divergence at 0", () => {
    expect(
      reconcileRecordedTurns(
        [rec(u1, 0), rec(a1, 1)],
        [cand(user("s", "summary"), 0), cand(a1, 1)],
      ),
    ).toEqual({
      outcome: "diverged",
      matched: 0,
      divergedAt: 0,
      withdrawable: [asTurnId("u1"), asTurnId("a1")],
      pendingTail: false,
    });
  });

  test("a recorded turn with no index is skipped (not compared, not withdrawable)", () => {
    const closeFinal = assistant("close-final", "closing");
    expect(
      reconcileRecordedTurns(
        [rec(u1, 0), rec(closeFinal), rec(a1, 1)],
        [cand(u1, 0), cand(a1, 1)],
      ),
    ).toEqual({
      outcome: "matched",
      matched: 2,
      divergedAt: null,
      withdrawable: [],
      pendingTail: false,
    });
    expect(
      reconcileRecordedTurns(
        [rec(u1, 0), rec(a1, 1), rec(closeFinal), rec(u2, 2)],
        [cand(u1, 0), cand(user("other", "other"), 1)],
      ).withdrawable,
    ).toEqual([asTurnId("a1"), asTurnId("u2")]);
  });

  test("a tail tool call with no result is not a divergence", () => {
    const pending = tool("tp", "c9", null);
    expect(
      reconcileRecordedTurns([rec(u1, 0)], [cand(u1, 0), cand(pending, 1)]),
    ).toEqual({
      outcome: "matched",
      matched: 1,
      divergedAt: null,
      withdrawable: [],
      pendingTail: true,
    });
    // Recorded has a turn where the pending call now sits: still not a divergence.
    expect(
      reconcileRecordedTurns(
        [rec(u1, 0), rec(a1, 1)],
        [cand(u1, 0), cand(pending, 1)],
      ),
    ).toEqual({
      outcome: "shorter",
      matched: 1,
      divergedAt: null,
      withdrawable: [],
      pendingTail: true,
    });
  });

  test("a partly answered tail tool call is pending too", () => {
    const partial: AtomicTurnGroup = {
      kind: "tool_exchange",
      turnId: asTurnId("tp"),
      toolUses: [
        {
          kind: "tool_use",
          toolCallId: asToolCallId("c1"),
          name: "read",
          input: {},
        },
        {
          kind: "tool_use",
          toolCallId: asToolCallId("c2"),
          name: "read",
          input: {},
        },
      ],
      toolResults: [
        { kind: "tool_result", toolCallId: asToolCallId("c1"), content: "x" },
      ],
      timestamp: 1,
    };
    const result = reconcileRecordedTurns(
      [rec(u1, 0)],
      [cand(u1, 0), cand(partial, 1)],
    );
    expect(result.outcome).toBe("matched");
    expect(result.pendingTail).toBe(true);
  });

  test("an unanswered tool call before the tail is compared as usual", () => {
    const pending = tool("tp", "c9", null);
    expect(
      reconcileRecordedTurns(
        [rec(u1, 0), rec(t1, 1)],
        [cand(u1, 0), cand(pending, 1), cand(u2, 2)],
      ),
    ).toEqual({
      outcome: "diverged",
      matched: 1,
      divergedAt: 1,
      withdrawable: [asTurnId("t1")],
      pendingTail: false,
    });
  });

  test("equal content under a different index matches (the index is a hint)", () => {
    expect(
      reconcileRecordedTurns(
        [rec(u1, 0), rec(a1, 2)],
        [cand(u1, 3), cand(a1, 7)],
      ),
    ).toEqual({
      outcome: "matched",
      matched: 2,
      divergedAt: null,
      withdrawable: [],
      pendingTail: false,
    });
  });
});

// ---------------------------------------------------------------------------------------
// Fold

/** The base state's active task (task-1) turns: turn-u1, turn-t1, turn-a1. */
const U1 = asTurnId("turn-u1");
const T1 = asTurnId("turn-t1");
const A1 = asTurnId("turn-a1");
const U0 = asTurnId("turn-u0");

const withdraw = (turnIds: readonly TurnId[], taskId: TaskId = TASK_1) => ({
  type: "TurnsWithdrawn" as const,
  taskId,
  turnIds,
});

function refusal(state: CanonicalSessionState, body: object): string {
  return describeError(() => apply(state, body as never));
}

describe("TurnsWithdrawn fold", () => {
  test("marks turns withdrawn and takes them out of the task's turnIds", () => {
    const base = buildBaseState();
    expect(base.tasks.get(TASK_1)?.turnIds).toContain(A1);
    const state = apply(base, withdraw([A1]));
    expect(state.tasks.get(TASK_1)?.turnIds).not.toContain(A1);
    const turn = state.turns.get(A1);
    expect(turn?.withdrawn).toBe(true);
    expect(Object.keys(turn ?? {}).at(-1)).toBe("withdrawn");
    // The input state is untouched.
    expect(base.turns.get(A1)?.withdrawn).toBeUndefined();
    expect(base.tasks.get(TASK_1)?.turnIds).toContain(A1);
  });

  test("refusals", () => {
    const base = buildBaseState();
    const withdrawn = apply(base, withdraw([A1]));
    expect(refusal(base, withdraw([U0], TASK_0))).toBe(
      `InvariantViolationError: TurnsWithdrawn task "task-0" does not match active task "task-1".`,
    );
    expect(refusal(base, withdraw([]))).toBe(
      "InvariantViolationError: TurnsWithdrawn must list at least one turnId.",
    );
    expect(refusal(base, withdraw([A1, A1]))).toBe(
      `InvariantViolationError: TurnsWithdrawn lists turn "turn-a1" more than once.`,
    );
    expect(refusal(base, withdraw([asTurnId("nope")]))).toBe(
      `InvariantViolationError: TurnsWithdrawn turn "nope" does not belong to active task "task-1".`,
    );
    expect(refusal(base, withdraw([U0]))).toBe(
      `InvariantViolationError: TurnsWithdrawn turn "turn-u0" does not belong to active task "task-1".`,
    );
    expect(refusal(withdrawn, withdraw([A1]))).toBe(
      `InvariantViolationError: TurnsWithdrawn turn "turn-a1" has already been withdrawn.`,
    );
    const compacted = apply(base, {
      type: "CompactionRecorded",
      compactionId: asCompactionId("comp-x"),
      taskId: TASK_1,
      replacedTurnIds: [U1],
      summaryText: "summary",
      provenanceTurnIds: [U1],
    } as never);
    expect(refusal(compacted, withdraw([T1, U1]))).toBe(
      `InvariantViolationError: TurnsWithdrawn turn "turn-u1" was replaced by a compaction summary.`,
    );
  });

  test("a refused event changes nothing (fold is all or nothing)", () => {
    const base = buildBaseState();
    expect(() =>
      fold(base, next(base, withdraw([A1, asTurnId("nope")]))),
    ).toThrow(InvariantViolationError);
    expect(base.turns.get(A1)?.withdrawn).toBeUndefined();
    expect(base.tasks.get(TASK_1)?.turnIds).toContain(A1);
  });

  test("a withdrawn id is never recorded again", () => {
    const state = apply(buildBaseState(), withdraw([A1]));
    expect(
      refusal(state, {
        type: "TurnRecorded",
        taskId: TASK_1,
        turnGroup: assistant("turn-a1", "again"),
      }),
    ).toBe(`InvariantViolationError: Duplicate TurnId "turn-a1".`);
  });

  test("mask and compaction folds refuse a withdrawn target", () => {
    const state = apply(buildBaseState(), withdraw([T1, U1]));
    expect(
      refusal(state, {
        type: "MaskBatchApplied",
        batchId: asBatchId("batch-x"),
        taskId: TASK_1,
        targets: [
          {
            turnId: T1,
            toolCallId: asToolCallId("call-1"),
            placeholder: "[masked]",
          },
        ],
      }),
    ).toBe(
      `InvariantViolationError: MaskBatchApplied target turn "turn-t1" has been withdrawn.`,
    );
    expect(
      refusal(state, {
        type: "CompactionRecorded",
        compactionId: asCompactionId("comp-x"),
        taskId: TASK_1,
        replacedTurnIds: [U1],
        summaryText: "summary",
        provenanceTurnIds: [U1],
      }),
    ).toBe(
      `InvariantViolationError: CompactionRecorded turn "turn-u1" has been withdrawn.`,
    );
  });

  test("snapshot round-trip and replay equality with withdrawn turns", () => {
    const base = buildBaseState();
    const events: CanonicalEvent[] = [];
    let state = base;
    for (const body of [
      withdraw([A1]),
      {
        type: "TurnRecorded",
        taskId: TASK_1,
        turnGroup: assistant("turn-a2", "retyped"),
      },
      withdraw([asTurnId("turn-a2"), T1]),
    ]) {
      const event = next(state, body as never);
      events.push(event);
      state = fold(state, event);
    }
    expect(foldAll(events, base)).toEqual(state);

    const snapshot = createStateSnapshot(state, 0);
    expect(isValidStateSnapshot(snapshot, SESSION)).toBe(true);
    const restored = restoreStateFromSnapshot(snapshot);
    expect(restored).toEqual(state);
    expect(JSON.stringify(createStateSnapshot(restored, 0))).toBe(
      JSON.stringify(snapshot),
    );
    expect(restored.turns.get(T1)?.withdrawn).toBe(true);
    expect(restored.tasks.get(TASK_1)?.turnIds).toEqual([U1]);
  });

  test("an unopened stream still refuses it first", () => {
    expect(() =>
      fold(createInitialState(), next(createInitialState(), withdraw([A1]))),
    ).toThrow(`First event must be SessionOpened, received "TurnsWithdrawn".`);
  });
});

// ---------------------------------------------------------------------------------------
// ContextSession

async function openSession(store = new InMemorySessionStore()) {
  const clock = new ManualClock(1_000);
  const deps = {
    sessionId: asSessionId("sess-w"),
    store,
    provider: new MockProviderAdapter(),
    summarizer: new DeterministicSummarizer(),
    clock,
  };
  const session = await ContextSession.open({
    ...deps,
    idGenerator: createSequentialIdGenerator(),
  });
  const resume = () =>
    ContextSession.resume({
      ...deps,
      idGenerator: createSequentialIdGenerator(500),
    });
  return { session, store, clock, resume, sessionId: deps.sessionId };
}

const usage = (inputTokens: number, outputTokens: number) => ({
  inputTokens,
  outputTokens,
  cacheReadTokens: 1,
  cacheWriteTokens: 2,
});

describe("ContextSession.withdrawTurns", () => {
  test("withdraws, persists one event, and resumes from the log and a snapshot", async () => {
    const { session, store, resume, sessionId } = await openSession();
    await session.recordTurn(user("u1", "hi"));
    await session.recordTurn(assistant("a1", "hello"), usage(10, 5));
    await session.recordTurn(user("u2", "more"));
    const before = (await store.loadEvents(sessionId)).length;

    await session.withdrawTurns([asTurnId("a1"), asTurnId("u2")]);

    const events = await store.loadEvents(sessionId);
    expect(events).toHaveLength(before + 1);
    const last = events.at(-1);
    expect(last?.type).toBe("TurnsWithdrawn");
    expect(last).toMatchObject({
      taskId: session.state.activeTaskId,
      turnIds: ["a1", "u2"],
    });
    const taskId = session.state.activeTaskId as TaskId;
    expect(session.state.tasks.get(taskId)?.turnIds).toEqual([asTurnId("u1")]);

    const resumed = await resume();
    expect(resumed.state).toEqual(session.state);

    await session.saveSnapshot();
    const fromSnapshot = await resume();
    expect(fromSnapshot.state).toEqual(session.state);

    // Recording continues after a withdrawal; the withdrawn id stays taken.
    await fromSnapshot.recordTurn(user("u3", "retyped"));
    await expect(fromSnapshot.recordTurn(user("u2", "again"))).rejects.toThrow(
      `Duplicate TurnId "u2".`,
    );
  });

  test("entry validation rejects before anything is persisted", async () => {
    const { session, store, sessionId } = await openSession();
    await session.recordTurn(user("u0", "first"));
    await session.closeTask({ outcome: "completed", stubLine: "first" });
    await expect(session.withdrawTurns([asTurnId("u0")])).rejects.toThrow(
      "Cannot withdraw turns: no task is active.",
    );
    await session.recordTurn(user("u1", "hi"));
    const before = (await store.loadEvents(sessionId)).length;
    const cases: [unknown, string][] = [
      ["u1", "turnIds must be an array."],
      [[], "turnIds must list at least one turn id."],
      [[" "], 'turnIds entry must be a non-empty string (got " ").'],
      [[1], "turnIds entry must be a non-empty string (got 1)."],
      [["u1", "u1"], 'turnIds lists "u1" more than once.'],
    ];
    for (const [input, message] of cases) {
      await expect(
        session.withdrawTurns(input as readonly TurnId[]),
      ).rejects.toThrow(message);
    }
    // Fold refusals reject too and persist nothing.
    await expect(session.withdrawTurns([asTurnId("zz")])).rejects.toThrow(
      InvariantViolationError,
    );
    expect(await store.loadEvents(sessionId)).toHaveLength(before);
  });

  test("the argument is copied at the call", async () => {
    const { session } = await openSession();
    await session.recordTurn(user("u1", "hi"));
    await session.recordTurn(user("u2", "there"));
    const ids: TurnId[] = [asTurnId("u2")];
    const pending = session.withdrawTurns(ids);
    ids.push(asTurnId("u1"));
    await pending;
    const taskId = session.state.activeTaskId as TaskId;
    expect(session.state.tasks.get(taskId)?.turnIds).toEqual([asTurnId("u1")]);
  });

  test("restore by a withdrawn turn's ref is refused like an unknown turn", async () => {
    const { session, sessionId } = await openSession();
    await session.recordTurn(user("u1", "hi"));
    await session.recordTurn(assistant("a1", "hello"));
    const taskId = session.state.activeTaskId as TaskId;
    await session.withdrawTurns([asTurnId("a1")]);
    await session.closeTask({ outcome: "completed", stubLine: "done" });

    const ref = makeArchiveRef(sessionId, taskId, asTurnId("a1"));
    const message = `ArchiveRef references unknown turn "a1" in task "${taskId}".`;
    expect(() => session.readArchive(ref)).toThrow(message);
    await session.startTask("next");
    await expect(session.restore(ref)).rejects.toThrow(message);

    // The task archive leaves the withdrawn turn out.
    const archive = session.readArchive(makeArchiveRef(sessionId, taskId));
    expect(archive.content).toContain("hi");
    expect(archive.content).not.toContain("hello");
  });

  test("inspect: usage of withdrawn turns still counts, the turns do not", async () => {
    const { session } = await openSession();
    await session.recordTurn(user("u1", "hi"));
    await session.recordTurn(assistant("a1", "hello"), usage(10, 5));
    await session.recordTurn(assistant("a2", "again"), usage(20, 7));
    await session.withdrawTurns([asTurnId("a2")]);
    expect(session.inspect().cumulativeUsage).toEqual({
      inputTokens: 30,
      outputTokens: 12,
      cacheReadTokens: 2,
      cacheWriteTokens: 4,
      recordedTurnCount: 2,
    });
  });

  test("masks on a turn withdrawn later are left out of the working view and counts", async () => {
    const state = apply(
      buildBaseState(),
      {
        type: "MaskBatchApplied",
        batchId: asBatchId("batch-w"),
        taskId: TASK_1,
        targets: [
          {
            turnId: T1,
            toolCallId: asToolCallId("call-1"),
            placeholder: "[masked]",
          },
        ],
      } as never,
      withdraw([T1]),
    );
    const { inspectSession } = await import(
      "../../src/core/compiler/inspect.js"
    );
    const { collectStage1Masks } = await import(
      "../../src/core/compiler/working-view.js"
    );
    const masks = collectStage1Masks(state, TASK_1);
    expect(masks.toolMasks.has(T1)).toBe(false);
    const withoutBatch = inspectSession(
      apply(buildBaseState(), withdraw([T1])),
    );
    expect(inspectSession(state).maskBatchCount).toBe(
      withoutBatch.maskBatchCount,
    );
  });
});

// ---------------------------------------------------------------------------------------
// Review round 1

describe("turnGroupsEquivalent normalises converter differences", () => {
  test("isError: false equals an absent isError", () => {
    const withFlag: AtomicTurnGroup = {
      ...tool("a", "c1", "out"),
      toolResults: [
        {
          kind: "tool_result",
          toolCallId: asToolCallId("c1"),
          content: "out",
          isError: false,
        },
      ],
    } as AtomicTurnGroup;
    expect(turnGroupsEquivalent(withFlag, tool("b", "c1", "out"))).toBe(true);
    const failed: AtomicTurnGroup = {
      ...withFlag,
      toolResults: [
        {
          kind: "tool_result",
          toolCallId: asToolCallId("c1"),
          content: "out",
          isError: true,
        },
      ],
    } as AtomicTurnGroup;
    expect(turnGroupsEquivalent(failed, tool("b", "c1", "out"))).toBe(false);
  });

  test("empty providerMetadata equals absent providerMetadata", () => {
    expect(
      turnGroupsEquivalent(tool("a", "c1", "out", {}), tool("b", "c1", "out")),
    ).toBe(true);
    expect(
      turnGroupsEquivalent(
        tool("a", "c1", "out", { sig: "x" }),
        tool("b", "c1", "out"),
      ),
    ).toBe(false);
  });

  test("an empty assistantPreamble equals an absent one", () => {
    const { assistantPreamble: _p, ...bare } = tool("a", "c1", "out") as {
      assistantPreamble?: unknown;
    } & AtomicTurnGroup;
    const empty = { ...bare, assistantPreamble: [] } as AtomicTurnGroup;
    const absent = bare as AtomicTurnGroup;
    expect(turnGroupsEquivalent(empty, absent)).toBe(true);
    expect(turnGroupsEquivalent(tool("b", "c1", "out"), absent)).toBe(false);
  });
});

describe("reconcileRecordedTurns with a no-index recorded turn still in the host list", () => {
  const u1 = user("u1", "question");
  const a1 = assistant("a1", "partial");
  const closeFinal = assistant("close-final", "final");
  const u2 = user("u2", "next");

  test("the no-index turn matches its candidate and keeps the sides aligned", () => {
    expect(
      reconcileRecordedTurns(
        [rec(u1, 0), rec(a1, 1), rec(closeFinal), rec(u2, 3)],
        [cand(u1, 0), cand(a1, 1), cand(closeFinal, 2), cand(u2, 3)],
      ),
    ).toEqual({
      outcome: "matched",
      matched: 4,
      divergedAt: null,
      withdrawable: [],
      pendingTail: false,
    });
  });

  test("before the next turn exists the no-index turn is matched, not re-recorded", () => {
    expect(
      reconcileRecordedTurns(
        [rec(u1, 0), rec(a1, 1), rec(closeFinal)],
        [cand(u1, 0), cand(a1, 1), cand(closeFinal, 2)],
      ),
    ).toEqual({
      outcome: "matched",
      matched: 3,
      divergedAt: null,
      withdrawable: [],
      pendingTail: false,
    });
  });

  test("a no-index turn is never withdrawable, matched or not", () => {
    expect(
      reconcileRecordedTurns(
        [rec(u1, 0), rec(a1, 1), rec(closeFinal), rec(u2, 3)],
        [cand(u1, 0), cand(user("x", "retyped"), 1)],
      ),
    ).toEqual({
      outcome: "diverged",
      matched: 1,
      divergedAt: 1,
      withdrawable: [asTurnId("a1"), asTurnId("u2")],
      pendingTail: false,
    });
    expect(
      reconcileRecordedTurns(
        [rec(u1, 0), rec(closeFinal), rec(u2, 3)],
        [cand(u1, 0), cand(closeFinal, 2), cand(user("x", "retyped"), 3)],
      ),
    ).toEqual({
      outcome: "diverged",
      matched: 2,
      divergedAt: 2,
      withdrawable: [asTurnId("u2")],
      pendingTail: false,
    });
  });

  test("only no-index turns left over is not shorter", () => {
    expect(
      reconcileRecordedTurns([rec(u1, 0), rec(closeFinal)], [cand(u1, 0)]),
    ).toEqual({
      outcome: "matched",
      matched: 1,
      divergedAt: null,
      withdrawable: [],
      pendingTail: false,
    });
  });

  test("recorded turn groups are compared consistently on repeated calls", () => {
    const recorded = [rec(u1, 0), rec(a1, 1)];
    const first = reconcileRecordedTurns(recorded, [cand(u1, 0), cand(a1, 1)]);
    const second = reconcileRecordedTurns(recorded, [
      cand(u1, 0),
      cand(assistant("z", "other"), 1),
    ]);
    expect(first.outcome).toBe("matched");
    expect(second.outcome).toBe("diverged");
  });
});

const HEADER: HarnessHeader = { systemPrompt: "You are a test harness." };

async function preparedText(session: ContextSession<unknown>): Promise<string> {
  const prepared = await session.prepareRequest(HEADER);
  expect(prepared.status).toBe("ready");
  if (prepared.status !== "ready") return "";
  return JSON.stringify(prepared.projection);
}

describe("withdrawn turns leave the request", () => {
  test("a withdrawn turn is absent from the compiled request", async () => {
    const { session } = await openSession();
    await session.recordTurn(user("u1", "hi"));
    await session.recordTurn(assistant("a1", "SECRET"));
    expect(await preparedText(session)).toContain("SECRET");
    await session.withdrawTurns([asTurnId("a1")]);
    const text = await preparedText(session);
    expect(text).not.toContain("SECRET");
    expect(text).toContain("hi");
  });

  test("a restored span holding a withdrawn turn is not rendered, counted or inspected", async () => {
    const { session, sessionId } = await openSession();
    await session.recordTurn(user("u1", "hi"));
    await session.recordTurn(assistant("a1", "SECRET"));
    const taskId = session.state.activeTaskId as TaskId;
    await session.restore(makeArchiveRef(sessionId, taskId, asTurnId("a1")));
    // A span restoring a turn that stays is unaffected.
    await session.restore(makeArchiveRef(sessionId, taskId, asTurnId("u1")));
    expect(session.inspect().restoredSpanCount).toBe(2);
    const estimateBefore = session.inspect().activeTaskEstimatedTokens;

    await session.withdrawTurns([asTurnId("a1")]);

    const text = await preparedText(session);
    expect(text).not.toContain("SECRET");
    expect(text).toContain("hi");
    const inspection = session.inspect();
    expect(inspection.restoredSpanCount).toBe(1);
    expect(inspection.activeTaskEstimatedTokens).toBeLessThan(estimateBefore);
    // The span stays in state; it is skipped, not removed.
    expect(session.state.restoredSpans).toHaveLength(2);
  });

  test("a whole-task restore that includes a withdrawn turn is skipped as one string", async () => {
    const { session, sessionId } = await openSession();
    await session.recordTurn(user("u1", "KEEP"));
    await session.recordTurn(assistant("a1", "SECRET"));
    const taskId = session.state.activeTaskId as TaskId;
    await session.restore(makeArchiveRef(sessionId, taskId));
    await session.recordTurn(user("u2", "after"));
    await session.withdrawTurns([asTurnId("a1")]);
    const text = await preparedText(session);
    expect(text).not.toContain("SECRET");
    // The span is one string, so the surviving turn's restored copy goes too; the
    // recorded turn itself is still there once.
    expect(text.split("KEEP")).toHaveLength(2);
    expect(session.inspect().restoredSpanCount).toBe(0);
  });

  test("planStage2CompactionSpans leaves withdrawn turns out and ignores a skipped span as a barrier", async () => {
    const { session, sessionId } = await openSession();
    await session.recordTurn(user("u1", "one"));
    await session.recordTurn(user("u2", "two"));
    await session.recordTurn(assistant("a1", "SECRET"));
    const taskId = session.state.activeTaskId as TaskId;
    await session.restore(makeArchiveRef(sessionId, taskId, asTurnId("a1")));
    await session.recordTurn(user("u3", "three"));
    await session.recordTurn(user("u4", "four"));
    const keepNone = (state: CanonicalSessionState): CanonicalSessionState => ({
      ...state,
      budget: { ...state.budget, compactionKeepRecentTurns: 0 },
    });
    const before = planStage2CompactionSpans(keepNone(session.state));
    expect(before.map((span) => span.turnIds)).toEqual([
      [asTurnId("u1"), asTurnId("u2"), asTurnId("a1")],
      [asTurnId("u3"), asTurnId("u4")],
    ]);

    await session.withdrawTurns([asTurnId("a1")]);
    const after = planStage2CompactionSpans(keepNone(session.state));
    expect(after.map((span) => span.turnIds)).toEqual([
      [asTurnId("u1"), asTurnId("u2"), asTurnId("u3"), asTurnId("u4")],
    ]);
  });
});

describe("withdrawing a whole task", () => {
  test("closing it gives a stub whose archive restores nothing, like an empty task", async () => {
    const { session, sessionId } = await openSession();
    await session.recordTurn(user("u1", "hi"));
    const withdrawnTask = session.state.activeTaskId as TaskId;
    await session.withdrawTurns([asTurnId("u1")]);
    await session.closeTask({ outcome: "abandoned", stubLine: "gone" });
    const emptyTask = await session.startTask("empty");
    await session.closeTask({ outcome: "abandoned", stubLine: "empty" });
    for (const taskId of [withdrawnTask, emptyTask]) {
      expect(() =>
        session.readArchive(makeArchiveRef(sessionId, taskId)),
      ).toThrow(`Archived task "${taskId}" has no recorded turns to restore.`);
    }
  });
});

describe("reconcileRecordedTurns round 2", () => {
  const a0 = assistant("a0", "answer");
  const reply = assistant("close-final", "closing reply");
  const replyAgain = assistant("a1", "closing reply");
  const u = user("u2", "next");

  test("pendingTail is false when the last candidate is answered or not a tool call", () => {
    expect(
      reconcileRecordedTurns([], [cand(tool("t", "c1", "out"), 0)]).pendingTail,
    ).toBe(false);
    expect(reconcileRecordedTurns([], []).pendingTail).toBe(false);
    // Only the last candidate counts: an earlier unanswered exchange is compared.
    expect(
      reconcileRecordedTurns([], [cand(tool("t", "c1", null), 0), cand(u, 1)])
        .pendingTail,
    ).toBe(false);
  });

  test("pendingTail is true when the unanswered last candidate is the only one", () => {
    expect(
      reconcileRecordedTurns([], [cand(tool("t", "c1", null), 0)]),
    ).toEqual({
      outcome: "matched",
      matched: 0,
      divergedAt: null,
      withdrawable: [],
      pendingTail: true,
    });
  });

  test("a no-index turn wins a candidate an indexed duplicate also equals", () => {
    // Old logs: the close reply was recorded twice, once without an index.
    expect(
      reconcileRecordedTurns(
        [rec(a0, 0), rec(reply), rec(replyAgain, 1), rec(u, 2)],
        [cand(a0, 0), cand(replyAgain, 1), cand(u, 2)],
      ),
    ).toEqual({
      outcome: "diverged",
      matched: 2,
      divergedAt: 2,
      withdrawable: [asTurnId("a1"), asTurnId("u2")],
      pendingTail: false,
    });
  });
});

// ---------------------------------------------------------------------------------------
// Drift-aware comparison (moved from the plugins)

const multiPart = (id: string, parts: readonly string[]): AtomicTurnGroup => ({
  kind: "assistant_turn",
  turnId: asTurnId(id),
  content: parts.map((text) => ({ kind: "text" as const, text })),
  timestamp: 1,
});

const DRIFT = { drift: true } as const;
const LOOSE = { looseShape: true } as const;
const BOTH = { drift: true, looseShape: true } as const;

describe("reconcileRecordedTurns options", () => {
  const u1 = user("u1", "fix the bug");
  const t1 = tool("t1", "c1", "file body");
  const a1 = assistant("a1", "done");
  const u2 = user("u2", "and the test");
  const a2 = assistant("a2", "test fixed");
  const result = (
    outcome: "matched" | "shorter" | "diverged",
    matched: number,
    divergedAt: number | null,
    withdrawable: readonly string[],
  ) => ({
    outcome,
    matched,
    divergedAt,
    withdrawable: withdrawable.map(asTurnId),
    pendingTail: false,
  });

  test("defaults (no options, empty options, both false) are today's behaviour", () => {
    const recorded = [rec(u1, 0), rec(t1, 1)];
    const cleared = [cand(u1, 0), cand(tool("t1", "c1", "[cleared]"), 1)];
    const expected = result("diverged", 1, 1, ["t1"]);
    expect(reconcileRecordedTurns(recorded, cleared)).toEqual(expected);
    expect(reconcileRecordedTurns(recorded, cleared, {})).toEqual(expected);
    expect(
      reconcileRecordedTurns(recorded, cleared, {
        drift: false,
        looseShape: false,
      }),
    ).toEqual(expected);
  });

  test("drift: tool output cleared in place matches; without drift it diverges", () => {
    const recorded = [rec(u1, 0), rec(t1, 1), rec(a1, 2)];
    const candidates = [
      cand(u1, 0),
      cand(tool("t1", "c1", "[old tool output cleared]"), 1),
      cand(a1, 2),
    ];
    expect(reconcileRecordedTurns(recorded, candidates, DRIFT)).toEqual(
      result("matched", 3, null, []),
    );
    expect(reconcileRecordedTurns(recorded, candidates)).toEqual(
      result("diverged", 1, 1, ["t1", "a1"]),
    );
  });

  test("drift still compares tool calls, call ids and isError", () => {
    const recorded = [rec(u1, 0), rec(t1, 1)];
    expect(
      reconcileRecordedTurns(
        recorded,
        [cand(u1, 0), cand(tool("t1", "c2", "file body"), 1)],
        DRIFT,
      ).divergedAt,
    ).toBe(1);
    const failed: AtomicTurnGroup = {
      ...tool("t1", "c1", "file body"),
      toolResults: [
        {
          kind: "tool_result",
          toolCallId: asToolCallId("c1"),
          content: "x",
          isError: true,
        },
      ],
    } as AtomicTurnGroup;
    expect(
      reconcileRecordedTurns(recorded, [cand(u1, 0), cand(failed, 1)], DRIFT)
        .divergedAt,
    ).toBe(1);
  });

  test("drift: a prompt rewritten per request matches when the next pair matches", () => {
    const recorded = [rec(u1, 0), rec(a1, 1)];
    const candidates = [
      cand(user("x", "fix the bug\n<injected context>"), 0),
      cand(a1, 1),
    ];
    expect(reconcileRecordedTurns(recorded, candidates, DRIFT)).toEqual(
      result("matched", 2, null, []),
    );
    expect(reconcileRecordedTurns(recorded, candidates)).toEqual(
      result("diverged", 0, 0, ["u1", "a1"]),
    );
  });

  test("drift: a real same-length revert-and-retype diverges at the prompt", () => {
    expect(
      reconcileRecordedTurns(
        [rec(u1, 0), rec(a1, 1), rec(u2, 2), rec(a2, 3)],
        [
          cand(u1, 0),
          cand(a1, 1),
          cand(user("x", "something else"), 2),
          cand(assistant("y", "another reply"), 3),
        ],
        DRIFT,
      ),
    ).toEqual(result("diverged", 2, 2, ["u2", "a2"]));
  });

  test("drift followed by a real revert diverges at the revert, not at the drift", () => {
    expect(
      reconcileRecordedTurns(
        [rec(u1, 0), rec(a1, 1), rec(u2, 2), rec(a2, 3)],
        [
          cand(user("x", "fix the bug [rewritten]"), 0),
          cand(a1, 1),
          cand(user("y", "retyped"), 2),
          cand(assistant("z", "new reply"), 3),
        ],
        DRIFT,
      ),
    ).toEqual(result("diverged", 2, 2, ["u2", "a2"]));
  });

  test("drift: a rewritten last user turn with nothing after it diverges", () => {
    expect(
      reconcileRecordedTurns(
        [rec(u1, 0), rec(a1, 1), rec(u2, 2)],
        [cand(u1, 0), cand(a1, 1), cand(user("x", "and the test!"), 2)],
        DRIFT,
      ),
    ).toEqual(result("diverged", 2, 2, ["u2"]));
    // Recorded has a next turn but the host list ends at the rewritten prompt.
    expect(
      reconcileRecordedTurns(
        [rec(u1, 0), rec(a1, 1)],
        [cand(user("x", "rewritten"), 0)],
        DRIFT,
      ),
    ).toEqual(result("diverged", 0, 0, ["u1", "a1"]));
  });

  test("drift needs an indexed next recorded turn and a compared next candidate", () => {
    const closeFinal = assistant("close-final", "closing");
    expect(
      reconcileRecordedTurns(
        [rec(u1, 0), rec(closeFinal)],
        [cand(user("x", "rewritten"), 0), cand(closeFinal, 1)],
        DRIFT,
      ),
    ).toEqual(result("diverged", 0, 0, ["u1"]));
    // The immediately next recorded turn must itself have an index: a no-index turn
    // between the prompt and its reply blocks the fold.
    expect(
      reconcileRecordedTurns(
        [rec(u1, 0), rec(closeFinal), rec(a1, 1)],
        [cand(user("x", "rewritten"), 0), cand(a1, 1)],
        DRIFT,
      ),
    ).toEqual(result("diverged", 0, 0, ["u1", "a1"]));
    // A pending tail is never the next pair of a drift.
    const pending = tool("tp", "c9", null);
    const viaPending = reconcileRecordedTurns(
      [rec(u1, 0), rec(pending, 1)],
      [cand(user("x", "rewritten"), 0), cand(pending, 1)],
      DRIFT,
    );
    expect(viaPending.outcome).toBe("diverged");
    expect(viaPending.divergedAt).toBe(0);
    expect(viaPending.pendingTail).toBe(true);
  });

  test("drift: a fold followed by a no-index recorded turn matched opportunistically", () => {
    const closeFinal = assistant("close-final", "closing");
    expect(
      reconcileRecordedTurns(
        [rec(u1, 0), rec(a1, 1), rec(closeFinal)],
        [cand(user("x", "rewritten"), 0), cand(a1, 1), cand(closeFinal, 2)],
        DRIFT,
      ),
    ).toEqual(result("matched", 3, null, []));
  });

  test("drift: a fold whose next candidate precedes a pending tail", () => {
    expect(
      reconcileRecordedTurns(
        [rec(u1, 0), rec(a1, 1)],
        [
          cand(user("x", "rewritten"), 0),
          cand(a1, 1),
          cand(tool("tp", "c9", null), 2),
        ],
        DRIFT,
      ),
    ).toEqual({ ...result("matched", 2, null, []), pendingTail: true });
  });

  test("looseShape: a multi-part reply equals the same text as one joined block", () => {
    const recorded = [rec(u1, 0), rec(multiPart("a1", ["first", "second"]), 1)];
    const candidates = [
      cand(u1, 0),
      cand(multiPart("x", ["first\nsecond"]), 1),
    ];
    expect(reconcileRecordedTurns(recorded, candidates, LOOSE)).toEqual(
      result("matched", 2, null, []),
    );
    expect(reconcileRecordedTurns(recorded, candidates)).toEqual(
      result("diverged", 1, 1, ["a1"]),
    );
    // Joined with "\n" exactly: another separator still differs.
    expect(
      reconcileRecordedTurns(
        recorded,
        [cand(u1, 0), cand(multiPart("x", ["first second"]), 1)],
        LOOSE,
      ).outcome,
    ).toBe("diverged");
  });

  test("looseShape: a multi-part preamble and providerMetadata present vs absent", () => {
    const withMeta = {
      ...tool("t1", "c1", "out", { sig: "x" }),
      assistantPreamble: [
        { kind: "text", text: "a" },
        { kind: "text", text: "b" },
      ],
    } as AtomicTurnGroup;
    const stored = {
      ...tool("t1", "c1", "out"),
      assistantPreamble: [{ kind: "text", text: "a\nb" }],
    } as AtomicTurnGroup;
    expect(
      reconcileRecordedTurns([rec(withMeta, 0)], [cand(stored, 0)], LOOSE),
    ).toEqual(result("matched", 1, null, []));
    expect(
      reconcileRecordedTurns([rec(withMeta, 0)], [cand(stored, 0)]),
    ).toEqual(result("diverged", 0, 0, ["t1"]));
    expect(
      reconcileRecordedTurns([rec(withMeta, 0)], [cand(stored, 0)], DRIFT)
        .outcome,
    ).toBe("diverged");
  });

  test("both options together", () => {
    const recorded = [
      rec(u1, 0),
      rec(tool("t1", "c1", "body", { sig: "x" }), 1),
      rec(multiPart("a1", ["one", "two"]), 2),
    ];
    const candidates = [
      cand(user("x", "fix the bug, rewritten"), 0),
      cand(tool("t1", "c1", "[cleared]"), 1),
      cand(multiPart("y", ["one\ntwo"]), 2),
    ];
    expect(reconcileRecordedTurns(recorded, candidates, BOTH)).toEqual(
      result("matched", 3, null, []),
    );
    // Drift alone: the prompt's next pair differs (providerMetadata), so no drift.
    expect(reconcileRecordedTurns(recorded, candidates, DRIFT).divergedAt).toBe(
      0,
    );
    expect(reconcileRecordedTurns(recorded, candidates, LOOSE).divergedAt).toBe(
      0,
    );
  });

  test("no-index turns are matched opportunistically under each option", () => {
    const closeFinal = multiPart("close-final", ["final", "words"]);
    const recorded = [rec(u1, 0), rec(closeFinal), rec(u2, 2)];
    const candidates = [
      cand(u1, 0),
      cand(multiPart("x", ["final\nwords"]), 1),
      cand(u2, 2),
    ];
    expect(reconcileRecordedTurns(recorded, candidates, LOOSE)).toEqual(
      result("matched", 3, null, []),
    );
    // Without looseShape the joined reply is not the close turn: it is skipped and
    // the reply candidate meets u2 instead.
    expect(reconcileRecordedTurns(recorded, candidates)).toEqual(
      result("diverged", 1, 1, ["u2"]),
    );
    const closeTool = tool("close-final", "c5", "body");
    expect(
      reconcileRecordedTurns(
        [rec(u1, 0), rec(closeTool), rec(u2, 2)],
        [cand(u1, 0), cand(tool("x", "c5", "[cleared]"), 1), cand(u2, 2)],
        DRIFT,
      ),
    ).toEqual(result("matched", 3, null, []));
  });
});

describe("turnGroupsEquivalent options", () => {
  test("drift ignores tool result content only", () => {
    expect(
      turnGroupsEquivalent(tool("a", "c1", "x"), tool("b", "c1", "y"), DRIFT),
    ).toBe(true);
    expect(
      turnGroupsEquivalent(tool("a", "c1", "x"), tool("b", "c1", "y")),
    ).toBe(false);
    // A user turn whose text differs needs the next pair: not equivalent on its own.
    expect(
      turnGroupsEquivalent(user("a", "one"), user("b", "two"), DRIFT),
    ).toBe(false);
  });

  test("looseShape joins text blocks and ignores providerMetadata", () => {
    expect(
      turnGroupsEquivalent(
        multiPart("a", ["x", "y"]),
        multiPart("b", ["x\ny"]),
        LOOSE,
      ),
    ).toBe(true);
    expect(
      turnGroupsEquivalent(
        tool("a", "c1", "o", { sig: "1" }),
        tool("b", "c1", "o", { sig: "2" }),
        LOOSE,
      ),
    ).toBe(true);
    expect(
      turnGroupsEquivalent(
        multiPart("a", ["x", "y"]),
        multiPart("b", ["x\ny"]),
      ),
    ).toBe(false);
    expect(
      turnGroupsEquivalent(
        tool("a", "c1", "o", { sig: "1" }),
        tool("b", "c1", "o", { sig: "2" }),
      ),
    ).toBe(false);
  });

  test("the same group object compares correctly under each option (per-option cache)", () => {
    const a = tool("a", "c1", "x");
    const b = tool("b", "c1", "y");
    expect(turnGroupsEquivalent(a, b, DRIFT)).toBe(true);
    expect(turnGroupsEquivalent(a, b)).toBe(false);
    expect(turnGroupsEquivalent(a, b, LOOSE)).toBe(false);
    expect(turnGroupsEquivalent(a, b, BOTH)).toBe(true);
  });
});
