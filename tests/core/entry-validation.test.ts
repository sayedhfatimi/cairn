/**
 * Entry-point validation (review 2026-12-22: R1-01, R1-02, RX-02). New validation lives
 * where a value enters cairn (`recordTurn`, `pin`, `closeTask`, …), never in `fold`, so
 * logs written by earlier versions stay loadable.
 */
import { describe, expect, test } from "bun:test";
import {
  DeterministicSummarizer,
  InMemorySessionStore,
  ManualClock,
  MockProviderAdapter,
} from "../../src/adapters/memory/index.js";
import { ContextSession } from "../../src/core/application/context-session.js";
import { planHandoffIngest } from "../../src/core/compiler/handoff.js";
import { DEFAULT_BUDGET_CONFIG } from "../../src/core/domain/budget.js";
import type {
  HandoffBundle,
  PinKind,
  TaskCloseOutcome,
} from "../../src/core/domain/entities.js";
import { InvariantViolationError } from "../../src/core/domain/errors.js";
import type { CanonicalEvent } from "../../src/core/domain/events.js";
import {
  type ArchiveRef,
  asEventId,
  asPinId,
  asProposalId,
  asSessionId,
  asStubId,
  asTaskId,
  asTurnId,
  type LessonId,
  makeArchiveRef,
  type SessionId,
  type TaskId,
  type ToolCallId,
  type TurnId,
} from "../../src/core/domain/ids.js";
import {
  createStateSnapshot,
  isValidStateSnapshot,
} from "../../src/core/domain/snapshot.js";
import {
  type CanonicalSessionState,
  foldAll,
} from "../../src/core/domain/state.js";
import {
  type ApprovalMode,
  type AtomicTurnGroup,
  CAIRN_SCHEMA_VERSION,
  type ColdCacheMode,
  type HarnessHeader,
} from "../../src/core/domain/types.js";
import { createSequentialIdGenerator } from "../../src/core/ports/runtime.js";

const HEADER: HarnessHeader = { systemPrompt: "Entry validation harness." };

async function openSession(
  options: { readonly compactionThreshold?: number } = {},
) {
  const clock = new ManualClock(1_000);
  const store = new InMemorySessionStore();
  const session = await ContextSession.open({
    sessionId: asSessionId("sess-entry"),
    store,
    provider: new MockProviderAdapter(),
    summarizer: new DeterministicSummarizer(),
    clock,
    idGenerator: createSequentialIdGenerator(),
    budget: {
      ...DEFAULT_BUDGET_CONFIG,
      ...(options.compactionThreshold !== undefined
        ? {
            compactionThreshold: options.compactionThreshold,
            minMaskTargetTokens: 10,
            minReclaimTokens: 10,
            maskRecencyTurns: 0,
          }
        : {}),
    },
  });
  return { session, clock, store };
}

function toolExchange(
  turnId: string,
  toolCallId: string,
  output: string,
  timestamp: number,
) {
  return {
    kind: "tool_exchange" as const,
    turnId: turnId as TurnId,
    toolUses: [
      {
        kind: "tool_use" as const,
        toolCallId: toolCallId as ToolCallId,
        name: "read_file",
        input: { path: "a.ts" },
      },
    ],
    toolResults: [
      {
        kind: "tool_result" as const,
        toolCallId: toolCallId as ToolCallId,
        content: output,
      },
    ],
    timestamp,
  };
}

describe("R1-02: recordTurn checks turn and tool-call ids with the ArchiveRef segment rule", () => {
  test("a tool-call id containing '/' is rejected at recordTurn, before it can wedge prepareRequest", async () => {
    const { session, clock } = await openSession({ compactionThreshold: 50 });
    await expect(
      session.recordTurn(
        toolExchange("t1", "call/1", "X".repeat(4_000), clock.advance(10)),
      ),
    ).rejects.toThrow(InvariantViolationError);
    expect(session.state.turns.size).toBe(0);

    // The session stays usable under pressure: nothing unmaskable was recorded.
    await session.recordTurn(
      toolExchange("t2", "call_1", "X".repeat(4_000), clock.advance(10)),
    );
    const prepared = await session.prepareRequest(HEADER);
    expect(prepared.status).toBe("ready");
  });

  test.each([
    ["turn id with '/'", "u/1", "c1"],
    ["whitespace-only turn id", "   ", "c1"],
    ["empty turn id", "", "c1"],
    ["turn id with surrounding whitespace", " u1 ", "c1"],
    ["whitespace-only tool-call id", "u1", "  "],
    ["tool-call id with surrounding whitespace", "u1", "c1 "],
  ])("rejects a %s", async (_label, turnId, toolCallId) => {
    const { session, clock } = await openSession();
    await expect(
      session.recordTurn(
        toolExchange(turnId, toolCallId, "ok", clock.advance(10)),
      ),
    ).rejects.toThrow(InvariantViolationError);
    expect(session.state.turns.size).toBe(0);
  });

  test("rejects a '/' in a user turn id", async () => {
    const { session, clock } = await openSession();
    await expect(
      session.recordTurn({
        kind: "user_turn",
        turnId: "u/1" as TurnId,
        content: [{ kind: "text", text: "hi" }],
        timestamp: clock.advance(10),
      }),
    ).rejects.toThrow("TurnId must not contain '/' characters");
  });
});

function snapshotIsValid(state: CanonicalSessionState): boolean {
  return isValidStateSnapshot(createStateSnapshot(state, 0));
}

function event(seq: number, body: Record<string, unknown>): CanonicalEvent {
  return {
    eventId: asEventId(`ev-${seq}`),
    seq,
    timestamp: 1_000 + seq,
    schemaVersion: CAIRN_SCHEMA_VERSION,
    ...body,
  } as unknown as CanonicalEvent;
}

const SESSION = asSessionId("sess-parity");
const TASK_A = asTaskId("task-a");
const TASK_B = asTaskId("task-b");

describe("R1-01 / RX-02: entry points reject what the snapshot validator would reject", () => {
  test("open() rejects an unknown approvalMode or coldCacheMode before anything is stored", async () => {
    for (const bad of [
      { approvalMode: "Strict" },
      { coldCacheMode: "Confirm" },
    ]) {
      const store = new InMemorySessionStore();
      await expect(
        ContextSession.open({
          sessionId: SESSION,
          store,
          provider: new MockProviderAdapter(),
          summarizer: new DeterministicSummarizer(),
          ...(bad as object),
        }),
      ).rejects.toThrow(InvariantViolationError);
      expect(await store.loadEvents(SESSION)).toEqual([]);
    }
  });

  test("setApprovalMode / setColdCacheMode reject unknown modes", async () => {
    const { session } = await openSession();
    const lastSeq = session.state.lastSeq;
    await expect(
      session.setApprovalMode("loose" as ApprovalMode),
    ).rejects.toThrow(InvariantViolationError);
    await expect(
      session.setColdCacheMode("x" as ColdCacheMode),
    ).rejects.toThrow(InvariantViolationError);
    expect(session.state.lastSeq).toBe(lastSeq);
  });

  test("pin, proposePin, supersedePin and approveProposal edits reject an unknown pin kind", async () => {
    const { session } = await openSession();
    const bad = "summary" as PinKind;
    await expect(session.pin({ kind: bad, content: "x" })).rejects.toThrow(
      InvariantViolationError,
    );
    await expect(
      session.proposePin({ kind: bad, content: "x" }),
    ).rejects.toThrow(InvariantViolationError);
    const pinId = await session.pin({ kind: "verbatim", content: "x" });
    await expect(
      session.supersedePin(pinId, { kind: bad, content: "y" }),
    ).rejects.toThrow(InvariantViolationError);
    const proposalId = await session.proposePin({
      kind: "verbatim",
      content: "p",
    });
    await expect(
      session.approveProposal(proposalId, { editedPinKind: bad }),
    ).rejects.toThrow(InvariantViolationError);
    expect(session.state.proposals.get(proposalId)?.status).toBe("proposed");
  });

  test("closeTask rejects an outcome outside completed/abandoned", async () => {
    const { session } = await openSession();
    for (const outcome of ["done", "active"]) {
      await expect(
        session.closeTask({ outcome: outcome as TaskCloseOutcome }),
      ).rejects.toThrow(InvariantViolationError);
    }
    expect(session.state.activeTaskId).not.toBeNull();
  });

  test("recordTurn rejects a non-finite timestamp or malformed blocks", async () => {
    const { session } = await openSession();
    const bad: unknown[] = [
      {
        kind: "user_turn",
        turnId: "u1",
        content: [{ kind: "text", text: "x" }],
        timestamp: Number.NaN,
      },
      {
        kind: "user_turn",
        turnId: "u1",
        content: [{ kind: "text", text: 1 }],
        timestamp: 1,
      },
      {
        kind: "user_turn",
        turnId: "u1",
        content: [{ kind: "image", text: "x" }],
        timestamp: 1,
      },
      {
        ...toolExchange("t1", "c1", "x", 1),
        toolResults: [{ kind: "tool_result", toolCallId: "c1", content: 5 }],
      },
      { kind: "system_turn", turnId: "s1", content: [], timestamp: 1 },
    ];
    for (const group of bad) {
      await expect(
        session.recordTurn(group as AtomicTurnGroup),
      ).rejects.toThrow(InvariantViolationError);
    }
    expect(session.state.turns.size).toBe(0);
  });

  test("ingestHandoff rejects an unknown pin kind or a blank stub archiveRef", async () => {
    const { session } = await openSession();
    const bundle: HandoffBundle = {
      schemaVersion: CAIRN_SCHEMA_VERSION,
      sourceSessionId: asSessionId("other"),
      exportedAt: 1,
      summaryLine: "Handoff",
      livingPlan: null,
      activePins: [],
      activeLessons: [],
      taskStubs: [],
    };
    const lastSeq = session.state.lastSeq;
    await expect(
      session.ingestHandoff({
        ...bundle,
        activePins: [
          {
            pinId: asPinId("p1"),
            kind: "summary" as PinKind,
            content: "x",
            provenance: { sourceTaskId: TASK_A },
          },
        ],
      }),
    ).rejects.toThrow(InvariantViolationError);
    await expect(
      session.ingestHandoff({
        ...bundle,
        taskStubs: [
          {
            stubId: asStubId("s1"),
            outcome: "completed",
            summaryLine: "x",
            archiveRefs: [" " as ArchiveRef],
          },
        ],
      }),
    ).rejects.toThrow(InvariantViolationError);
    expect(session.state.lastSeq).toBe(lastSeq);
  });

  test("a blank caller provenance sourceTaskId is rejected", async () => {
    const { session } = await openSession();
    const provenance = { sourceTaskId: " " as TaskId };
    await expect(
      session.pin({ kind: "verbatim", content: "x", provenance }),
    ).rejects.toThrow(InvariantViolationError);
    await expect(
      session.proposePin({ kind: "verbatim", content: "x", provenance }),
    ).rejects.toThrow(InvariantViolationError);
    await expect(
      session.proposeLesson("lesson", { provenance }),
    ).rejects.toThrow(InvariantViolationError);
    await expect(
      session.proposePlanUpdate("plan", "reason", provenance),
    ).rejects.toThrow(InvariantViolationError);
  });
});

describe("R1-01 / RX-02: fold maps values earlier versions could write, and the result snapshots validly", () => {
  const opened = (overrides: Record<string, unknown> = {}) =>
    event(1, {
      type: "SessionOpened",
      sessionId: SESSION,
      approvalMode: "strict",
      coldCacheMode: "advisory",
      budget: DEFAULT_BUDGET_CONFIG,
      ...overrides,
    });

  test("RX-02: an unknown approvalMode / coldCacheMode folds to its default (opencode-cairn <=0.8.1 logs)", () => {
    const state = foldAll([
      opened({ approvalMode: "Strict", coldCacheMode: "Confirm" }),
    ]);
    expect(state.approvalMode).toBe("strict");
    expect(state.coldCacheMode).toBe("advisory");
    expect(snapshotIsValid(state)).toBe(true);

    const updated = foldAll(
      [
        event(2, {
          type: "PolicyUpdated",
          approvalMode: "x",
          coldCacheMode: "y",
        }),
      ],
      foldAll([
        opened({ approvalMode: "provisional", coldCacheMode: "confirm" }),
      ]),
    );
    expect(updated.approvalMode).toBe("strict");
    expect(updated.coldCacheMode).toBe("advisory");
    expect(snapshotIsValid(updated)).toBe(true);
  });

  test("a resumed legacy session snapshots and resumes from the snapshot (RX-02 scenario)", async () => {
    const store = new InMemorySessionStore();
    await store.appendEvents(SESSION, 0, [
      opened({ approvalMode: "Strict" }),
      event(2, { type: "TaskStarted", taskId: TASK_A }),
    ]);
    const deps = {
      sessionId: SESSION,
      store,
      provider: new MockProviderAdapter(),
      summarizer: new DeterministicSummarizer(),
      clock: new ManualClock(5_000),
      idGenerator: createSequentialIdGenerator(),
      snapshotIntervalEvents: 1,
    };
    const session = await ContextSession.resume(deps);
    await session.recordTurn({
      kind: "user_turn",
      turnId: asTurnId("u1"),
      content: [{ kind: "text", text: "hi" }],
      timestamp: 5_001,
    });
    const snapshot = await store.loadSnapshot?.(SESSION);
    expect(snapshot === null || snapshot === undefined).toBe(false);
    expect(isValidStateSnapshot(snapshot, SESSION)).toBe(true);
  });

  test("unknown pin kinds, placements, close outcomes and turn timestamps map to defaults", () => {
    const state = foldAll([
      opened(),
      event(2, { type: "TaskStarted", taskId: TASK_A }),
      event(3, {
        type: "TurnRecorded",
        taskId: TASK_A,
        turnGroup: {
          kind: "user_turn",
          turnId: "u1",
          content: [{ kind: "text", text: "x" }],
          timestamp: Number.NaN,
        },
      }),
      event(4, {
        type: "PinCreated",
        pinId: "pin-1",
        kind: "summary",
        content: "x",
        placement: "zone-9",
        provenance: { sourceTaskId: TASK_A },
        createdTaskId: TASK_A,
      }),
      event(5, {
        type: "PinCreated",
        pinId: "pin-2",
        kind: "verbatim",
        content: "y",
        placement: "consolidated",
        provenance: { sourceTaskId: TASK_A },
        createdTaskId: TASK_A,
      }),
      event(6, {
        type: "PinSuperseded",
        oldPinId: "pin-2",
        newPinId: "pin-3",
        newPinKind: "summary",
        newContent: "z",
        provenance: { sourceTaskId: TASK_A },
        createdTaskId: TASK_A,
      }),
      event(7, {
        type: "ProposalCreated",
        proposalId: "prop-1",
        payload: { kind: "pin", pinKind: "summary", content: "p" },
        provenance: { sourceTaskId: TASK_A },
        createdTaskId: TASK_A,
      }),
      event(8, {
        type: "ProposalCreated",
        proposalId: "prop-2",
        payload: { kind: "pin", pinKind: "distilled", content: "q" },
        provenance: { sourceTaskId: TASK_A },
        createdTaskId: TASK_A,
      }),
      event(9, {
        type: "ProposalResolved",
        proposalId: "prop-2",
        decision: "approved",
        appliedArtifact: {
          kind: "pin",
          pinId: "pin-4",
          placement: "nowhere",
          editedPinKind: "summary",
        },
      }),
      event(10, {
        type: "HandoffIngested",
        ingestId: "ingest-1",
        sourceSessionId: "other",
        stub: { stubId: "stub-h", summaryLine: "h", archiveRefs: [] },
        proposals: [
          {
            proposalId: "prop-3",
            payload: { kind: "pin", pinKind: "summary", content: "h" },
            provenance: { sourceTaskId: TASK_A },
          },
        ],
      }),
      event(11, {
        type: "TaskClosed",
        taskId: TASK_A,
        outcome: "done",
        stubId: "stub-1",
        stubLine: "closed",
        archiveRef: makeArchiveRef(SESSION, TASK_A),
      }),
      event(12, { type: "TaskStarted", taskId: TASK_B }),
      event(13, {
        type: "TaskClosed",
        taskId: TASK_B,
        outcome: "active",
        stubId: "stub-2",
        stubLine: "closed",
        archiveRef: makeArchiveRef(SESSION, TASK_B),
      }),
    ]);

    expect(state.turns.get(asTurnId("u1"))?.turnGroup.timestamp).toBe(1_003);
    expect(state.pins.get(asPinId("pin-1"))).toMatchObject({
      kind: "verbatim",
      // in-place during TASK_A (the pin()/approveProposal default), promoted at close
      placement: "consolidated",
    });
    expect(state.pins.get(asPinId("pin-3"))?.kind).toBe("verbatim");
    expect(state.pins.get(asPinId("pin-4"))?.kind).toBe("verbatim");
    const proposalPayload = state.proposals.get(
      asProposalId("prop-1"),
    )?.payload;
    expect(proposalPayload).toEqual({
      kind: "pin",
      pinKind: "verbatim",
      content: "p",
    });
    expect(state.proposals.get(asProposalId("prop-3"))?.payload).toMatchObject({
      pinKind: "verbatim",
    });
    expect(state.tasks.get(TASK_A)?.status).toBe("completed");
    expect(state.tasks.get(TASK_B)?.status).toBe("completed");
    expect(state.stubs.get(asStubId("stub-1"))?.outcome).toBe("completed");
    expect(snapshotIsValid(state)).toBe(true);
  });

  test("an unknown placement with no matching active task maps to consolidated", () => {
    const state = foldAll([
      opened(),
      event(2, {
        type: "PinCreated",
        pinId: "pin-1",
        kind: "verbatim",
        content: "x",
        placement: "zone-9",
        provenance: { sourceTaskId: TASK_A },
        createdTaskId: TASK_A,
      }),
    ]);
    expect(state.pins.get(asPinId("pin-1"))?.placement).toBe("consolidated");
    expect(snapshotIsValid(state)).toBe(true);
  });
});

describe("R1-01: reducer/validator parity over everything the entry points accept", () => {
  async function expectValidAfter(
    session: ContextSession,
    step: string,
  ): Promise<void> {
    expect({ step, valid: snapshotIsValid(session.state) }).toEqual({
      step,
      valid: true,
    });
  }

  test.each([
    ["strict", "advisory", "human"],
    ["provisional", "confirm", "reversible"],
    ["strict", "confirm", "autonomous"],
  ] as const)(
    "every operation keeps the state snapshot-valid (%s/%s/%s)",
    async (approvalMode, coldCacheMode, controllerMode) => {
      const clock = new ManualClock(1_000);
      const session = await ContextSession.open({
        sessionId: SESSION,
        store: new InMemorySessionStore(),
        provider: new MockProviderAdapter(),
        summarizer: new DeterministicSummarizer(),
        clock,
        idGenerator: createSequentialIdGenerator(),
        approvalMode,
        coldCacheMode,
        controllerMode,
        initialPlan: { content: "Plan", reason: "Start" },
        initialTaskTitle: "first",
        budget: {
          ...DEFAULT_BUDGET_CONFIG,
          compactionThreshold: 200,
          minMaskTargetTokens: 10,
          minReclaimTokens: 10,
          maskRecencyTurns: 0,
          compactionKeepRecentTurns: 1,
        },
      });
      await expectValidAfter(session, "open");
      const actor =
        controllerMode === "autonomous" ? "model_autonomous" : undefined;

      for (let i = 1; i <= 4; i += 1) {
        await session.recordTurn(
          toolExchange(`t${i}`, `c${i}`, "X".repeat(800), clock.advance(10)),
        );
      }
      await session.recordTurn({
        kind: "tool_exchange",
        turnId: asTurnId("t5"),
        assistantPreamble: [{ kind: "text", text: "" }],
        toolUses: [
          {
            kind: "tool_use",
            toolCallId: "c5" as ToolCallId,
            name: "bash",
            input: null,
            providerMetadata: { sig: "s" },
          },
        ],
        toolResults: [
          {
            kind: "tool_result",
            toolCallId: "c5" as ToolCallId,
            content: "",
            isError: true,
          },
        ],
        timestamp: clock.advance(10),
      });
      await session.recordTurn({
        kind: "user_turn",
        turnId: asTurnId("u1"),
        content: [{ kind: "text", text: "" }],
        timestamp: clock.advance(10),
      });
      await session.recordResponse(
        {
          kind: "assistant_turn",
          turnId: asTurnId("a1"),
          content: [{ kind: "text", text: "ok" }],
          timestamp: clock.advance(10),
        },
        { inputTokens: 1, outputTokens: 2, modelId: "m" },
      );
      await expectValidAfter(session, "recordTurn");

      const inPlace = await session.pin({
        kind: "verbatim",
        content: "in place",
        provenance: {
          sourceTurnId: asTurnId("t1"),
          excerptRange: { start: 0, end: 2 },
        },
        ...(actor !== undefined ? { actor } : {}),
      });
      await session.pin({ kind: "distilled", content: "distilled" });
      await session.supersedePin(inPlace, {
        kind: "distilled",
        content: "superseded",
        reason: "why",
        ...(actor !== undefined ? { actor } : {}),
      });
      const strictPin = await session.proposePin({
        kind: "verbatim",
        content: "proposed",
      });
      const distilledProp = await session.proposeDistilledPin({
        sourceText: "long source",
      });
      const lessonProp = await session.proposeLesson("lesson proposal");
      const planProp = await session.proposePlanUpdate("plan 2", "because");
      const rejected = await session.proposePin({
        kind: "distilled",
        content: "no",
      });
      await expectValidAfter(session, "proposals");
      await session.approveProposal(strictPin, {
        editedPinKind: "distilled",
        editedContent: "edited",
      });
      await session.approveProposal(lessonProp);
      await session.approveProposal(planProp, {
        editedReason: "edited reason",
      });
      await session.rejectProposal(rejected);
      await session.addLesson("direct lesson");
      await session.updatePlan("plan 3", "update", asTurnId("u1"));
      await session.compactWorkingMaterial();
      await expectValidAfter(session, "governance + compaction");
      expect(
        session.state.maskBatches.length + session.state.compactions.length,
      ).toBeGreaterThan(0);
      await session.prepareRequest(HEADER, [{ kind: "text", text: "next" }]);
      await session.updateBudget({ pinsSoftCap: 5_000 });
      await expectValidAfter(session, "prepareRequest");

      const firstTask = session.state.activeTaskId as TaskId;
      await session.closeTask({ outcome: "completed", stubLine: "done 1" });
      await session.approveProposal(distilledProp); // late approval, no active task
      await session.pin({ kind: "verbatim", content: "between tasks" });
      await session.startTask("second");
      await session.recordTurn({
        kind: "user_turn",
        turnId: asTurnId("u2"),
        content: [{ kind: "text", text: "second" }],
        timestamp: clock.advance(10),
      });
      await session.restore(makeArchiveRef(SESSION, firstTask));
      await session.restore(
        makeArchiveRef(SESSION, firstTask, asTurnId("t5"), "c5" as ToolCallId),
      );
      await session.closeTask({ outcome: "abandoned" });
      await session.startTask();
      await session.recordTurn({
        kind: "user_turn",
        turnId: asTurnId("u3"),
        content: [{ kind: "text", text: "third" }],
        timestamp: clock.advance(10),
      });
      await session.closeTask({ outcome: "completed" });
      await expectValidAfter(session, "close + restore");

      await session.consolidatePins({ approved: true, includeStubs: true });
      await expectValidAfter(session, "consolidatePins");

      await session.ingestHandoff(session.exportHandoff(), {
        includePlanProposal: true,
      });
      await session.setApprovalMode("provisional");
      await session.setColdCacheMode("confirm");
      await session.setControllerMode("human");
      await expectValidAfter(session, "handoff + policy");
    },
  );
});

describe("R1-01: remaining entry-point gaps (review follow-up)", () => {
  test("proposeLesson rejects a blank replacesLessonIds entry", async () => {
    const { session } = await openSession();
    await expect(
      session.proposeLesson("x", { replacesLessonIds: [" " as LessonId] }),
    ).rejects.toThrow(InvariantViolationError);
    expect(session.state.proposals.size).toBe(0);
  });

  test("open() rejects a blank or non-segment session id", async () => {
    for (const sessionId of ["  ", "a/b", " s "]) {
      const store = new InMemorySessionStore();
      await expect(
        ContextSession.open({
          sessionId: sessionId as SessionId,
          store,
          provider: new MockProviderAdapter(),
          summarizer: new DeterministicSummarizer(),
        }),
      ).rejects.toThrow(InvariantViolationError);
      expect(await store.exists(sessionId as SessionId)).toBe(false);
    }
  });

  test("planHandoffIngest rejects a blank fallbackTaskId", async () => {
    const { session } = await openSession();
    await session.closeTask({ outcome: "completed" });
    expect(() =>
      planHandoffIngest(session.state, session.exportHandoff(), {
        idGenerator: createSequentialIdGenerator(),
        now: 1,
        fallbackTaskId: " " as TaskId,
      }),
    ).toThrow(InvariantViolationError);
  });

  test("a lesson proposal that replaces an active lesson keeps the state snapshot-valid", async () => {
    const { session } = await openSession();
    const lessonId = await session.addLesson("old lesson");
    const proposalId = await session.proposeLesson("new lesson", {
      replacesLessonIds: [lessonId],
    });
    expect(snapshotIsValid(session.state)).toBe(true);
    await session.approveProposal(proposalId);
    expect(snapshotIsValid(session.state)).toBe(true);
  });
});

describe("Review 2026-12-24 R1-01: a task title must be a string", () => {
  test("startTask rejects a non-string title before anything is stored", async () => {
    const { session } = await openSession();
    await session.closeTask({ outcome: "completed" });
    const lastSeq = session.state.lastSeq;
    for (const bad of [null, 42, { t: 1 }]) {
      await expect(session.startTask(bad as never)).rejects.toThrow(
        InvariantViolationError,
      );
    }
    expect(session.state.lastSeq).toBe(lastSeq);
    expect(session.state.activeTaskId).toBeNull();
    const taskId = await session.startTask("a real title");
    expect(session.state.tasks.get(taskId)?.title).toBe("a real title");
  });

  test("open() rejects a non-string initialTaskTitle before anything is stored", async () => {
    for (const bad of [null, 42, { t: 1 }]) {
      const store = new InMemorySessionStore();
      await expect(
        ContextSession.open({
          sessionId: SESSION,
          store,
          provider: new MockProviderAdapter(),
          summarizer: new DeterministicSummarizer(),
          initialTaskTitle: bad as never,
        }),
      ).rejects.toThrow(InvariantViolationError);
      expect(await store.loadEvents(SESSION)).toEqual([]);
    }
  });

  test("an empty or omitted title is still accepted", async () => {
    const { session } = await openSession();
    await session.closeTask({ outcome: "completed" });
    const empty = await session.startTask("");
    expect(session.state.tasks.get(empty)?.title).toBe("");
    await session.closeTask({ outcome: "completed" });
    const none = await session.startTask();
    expect(session.state.tasks.get(none)?.title).toBeUndefined();
  });
});

describe("Review 2026-12-24 R1-01: a stored non-string title never wedges the task", () => {
  const opened = event(1, {
    type: "SessionOpened",
    sessionId: SESSION,
    approvalMode: "strict",
    coldCacheMode: "advisory",
    budget: DEFAULT_BUDGET_CONFIG,
  });

  function resumeDeps(store: InMemorySessionStore) {
    return {
      sessionId: SESSION,
      store,
      provider: new MockProviderAdapter(),
      summarizer: new DeterministicSummarizer(),
      clock: new ManualClock(5_000),
      idGenerator: createSequentialIdGenerator(),
    };
  }

  test.each([
    ["null", null],
    ["a number", 42],
    ["an object", { t: 1 }],
  ])(
    "fold maps a stored %s title to none, and the result snapshots validly",
    (_label, title) => {
      const state = foldAll([
        opened,
        event(2, { type: "TaskStarted", taskId: TASK_A, title }),
      ]);
      const task = state.tasks.get(TASK_A);
      expect(task).toBeDefined();
      expect(task !== undefined && "title" in task).toBe(false);
      expect(snapshotIsValid(state)).toBe(true);
    },
  );

  test.each([
    ["without a stubLine", undefined, `Task ${TASK_A} completed`],
    ["with a stubLine", "closed by hand", "closed by hand"],
  ])(
    "a session replayed from a log with TaskStarted { title: null } closes %s",
    async (_label, stubLine, expected) => {
      const store = new InMemorySessionStore();
      await store.appendEvents(SESSION, 0, [
        opened,
        event(2, { type: "TaskStarted", taskId: TASK_A, title: null }),
      ]);
      const session = await ContextSession.resume(resumeDeps(store));
      await session.closeTask({
        outcome: "completed",
        ...(stubLine !== undefined ? { stubLine } : {}),
      });
      expect(session.state.activeTaskId).toBeNull();
      expect(
        [...session.state.stubs.values()].map((s) => s.summaryLine),
      ).toEqual([expected]);
    },
  );

  test("a session resumed from a 0.12.0 snapshot holding title: null closes", async () => {
    const store = new InMemorySessionStore();
    const events = [
      opened,
      event(2, { type: "TaskStarted", taskId: TASK_A, title: "x" }),
    ];
    await store.appendEvents(SESSION, 0, events);
    const snapshot = createStateSnapshot(foldAll(events), 2_000);
    const tasks = snapshot.state.tasks.map(([id, task]) =>
      id === TASK_A ? [id, { ...task, title: null }] : [id, task],
    );
    const legacy = {
      ...snapshot,
      state: { ...snapshot.state, tasks },
    } as unknown as typeof snapshot;
    expect(isValidStateSnapshot(legacy, SESSION)).toBe(true);
    await store.saveSnapshot?.(legacy);

    const session = await ContextSession.resume(resumeDeps(store));
    expect(
      (session.state.tasks.get(TASK_A) as { title?: unknown }).title,
    ).toBeNull();
    await session.closeTask({ outcome: "abandoned" });
    expect([...session.state.stubs.values()].map((s) => s.summaryLine)).toEqual(
      [`Task ${TASK_A} abandoned`],
    );
  });
});
