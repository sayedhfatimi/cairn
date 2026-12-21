import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  DeterministicSummarizer,
  InMemorySessionStore,
  ManualClock,
  MockProviderAdapter,
} from "../../src/adapters/memory/index.js";
import {
  type ArchiveRef,
  asSessionId,
  asToolCallId,
  asTurnId,
  type CanonicalEvent,
  ContextSession,
  DEFAULT_BUDGET_CONFIG,
  type HarnessHeader,
  type UserTurnGroup,
} from "../../src/core/index.js";
import { createSequentialIdGenerator } from "../../src/core/ports/runtime.js";

/**
 * Characterisation test for refactor pass 1 (Task 2B, Step 0).
 *
 * `createSequentialIdGenerator` keeps ONE counter across prefixes, so the order in which
 * each code path calls `idGenerator.next()` is behaviour: it decides every persisted id.
 * This runs a fixed command script through every `ContextSession` path that generates ids
 * and pins (a) every generated id per event, inline, and (b) the whole event log, byte for
 * byte, against a fixture written by the base code (`54a93c4`, cairn 0.9.0).
 *
 * Set `CAIRN_UPDATE_ID_SEQUENCE=1` to rewrite the fixture (only ever against the base).
 */
const FIXTURE = join(
  import.meta.dir,
  "__fixtures__",
  "id-sequence-events.json",
);
const UPDATE = process.env.CAIRN_UPDATE_ID_SEQUENCE === "1";

const SESSION_ID = asSessionId("id-seq");

const HEADER: HarnessHeader = {
  systemPrompt: "You are a coding agent.",
  standingRules: ["Be terse."],
  toolDefinitions: [
    {
      name: "read_file",
      description: "Read a file",
      inputSchema: { type: "object" },
    },
  ],
};

function toolExchange(n: number, body: string) {
  return {
    kind: "tool_exchange" as const,
    turnId: asTurnId(`x-${n}`),
    assistantPreamble: [{ kind: "text" as const, text: `Reading ${n}` }],
    toolUses: [
      {
        kind: "tool_use" as const,
        toolCallId: asToolCallId(`tc-${n}`),
        name: "read_file",
        input: { path: `f${n}.ts` },
      },
    ],
    toolResults: [
      {
        kind: "tool_result" as const,
        toolCallId: asToolCallId(`tc-${n}`),
        content: body,
      },
    ],
    timestamp: 0,
  };
}

function userTurn(id: string, text: string): UserTurnGroup {
  return {
    kind: "user_turn",
    turnId: asTurnId(id),
    content: [{ kind: "text", text }],
    timestamp: 0,
  };
}

/** The fixed command script. Returns the session and its provider (for call counts). */
export async function runIdSequenceScript(): Promise<{
  readonly events: readonly CanonicalEvent[];
  readonly countCalls: number;
  readonly coldCountCalls: number;
}> {
  const store = new InMemorySessionStore();
  const provider = new MockProviderAdapter();
  const clock = new ManualClock(1_000);
  let session = await ContextSession.open({
    sessionId: SESSION_ID,
    store,
    provider,
    summarizer: new DeterministicSummarizer(),
    clock,
    idGenerator: createSequentialIdGenerator(),
    controllerMode: "autonomous",
    approvalMode: "provisional",
    budget: {
      ...DEFAULT_BUDGET_CONFIG,
      maskRecencyTurns: 1,
      minMaskTargetTokens: 10,
      minReclaimTokens: 10,
      compactionThreshold: 50,
      compactionKeepRecentTurns: 1,
      zone4NudgeThreshold: 10,
    },
    initialPlan: { content: "1. Audit", reason: "kickoff" },
    initialTaskTitle: "Audit",
    maskableTurnClassifier: (turn) =>
      turn.content.some((b) => b.text.startsWith("<subagent>"))
        ? { label: "subagent result" }
        : false,
  });

  // open → pin → propose → approve (pin, lesson, plan)
  const pinA = await session.pin({
    kind: "verbatim",
    content: "Audience is checkout-api.",
    provenance: { sourceTurnId: asTurnId("u-1") },
  });
  const pinProposal = await session.proposePin({
    kind: "verbatim",
    content: "Retry budget is 3.",
    provenance: {
      sourceTurnId: asTurnId("u-1"),
      toolCallId: asToolCallId("tc-1"),
      excerptRange: { start: 0, end: 4 },
    },
  });
  const lessonProposal = await session.proposeLesson("Never swallow errors.", {
    provenance: { sourceTurnId: asTurnId("u-1") },
  });
  const planProposal = await session.proposePlanUpdate(
    "1. Audit\n2. Retries",
    "scope grew",
    { sourceTurnId: asTurnId("u-1") },
  );
  const rejected = await session.proposeLesson("Rejected lesson.");
  const distilled = await session.proposeDistilledPin({
    sourceText: "A long passage about retries and budgets.",
  });

  // Turns (including a classifier-maskable synthetic user turn) and a request.
  await session.recordTurn(userTurn("u-1", "Audit auth.ts please"));
  await session.recordTurn(toolExchange(1, "A".repeat(400)));
  await session.recordTurn(
    userTurn("u-sub", `<subagent>${"S".repeat(400)}</subagent>`),
  );
  await session.recordTurn(toolExchange(2, "B".repeat(400)));
  await session.recordResponse(
    {
      kind: "assistant_turn",
      turnId: asTurnId("a-1"),
      content: [{ kind: "text", text: "Audit done." }],
      timestamp: 0,
    },
    { inputTokens: 100, outputTokens: 20 },
  );
  const prepared1 = await session.prepareRequest(HEADER, [
    { kind: "text", text: "continue" },
  ]);
  expect(prepared1.status).toBe("ready");

  await session.approveProposal(pinProposal);
  await session.approveProposal(lessonProposal, {
    editedContent: "Never swallow errors silently.",
  });
  await session.approveProposal(planProposal);
  await session.approveProposal(distilled, { editedPinKind: "verbatim" });
  await session.rejectProposal(rejected);

  // Direct mutations.
  await session.addLesson("Prefer pure functions.", {
    provenance: { sourceTurnId: asTurnId("u-1") },
  });
  const pinB = await session.pin({
    kind: "distilled",
    content: "Rolling: retries pending.",
    actor: "model_autonomous",
  });
  await session.supersedePin(pinB, {
    kind: "distilled",
    content: "Rolling: retries in progress.",
    provenance: {
      sourceTurnId: asTurnId("a-1"),
      toolCallId: asToolCallId("tc-2"),
      excerptRange: { start: 1, end: 2 },
    },
    reason: "status moved",
    actor: "model_autonomous",
  });
  await session.unpin(pinA, "no longer needed", { actor: "human" });
  await session.updatePlan("1. Audit\n2. Retries\n3. Ship", "approved");

  // Stage 1 (masks tool output and the synthetic user turn), then Stage 2.
  await session.compactWorkingMaterial({ runStage2: false });
  await session.recordTurn(userTurn("u-2", "Now check retries"));
  await session.compactWorkingMaterial({ runStage1: false });

  const firstTask = session.state.taskOrder[0];
  if (firstTask === undefined) throw new Error("missing first task");
  await session.restore(`cairn://${SESSION_ID}/${firstTask}/x-1` as ArchiveRef);

  // Auto-relief inside prepareRequest (Stage 1 then Stage 2) on a new burst of turns.
  await session.recordTurn(toolExchange(3, "C".repeat(800)));
  await session.recordTurn(toolExchange(4, "D".repeat(800)));
  await session.recordTurn(userTurn("u-3", "keep going"));
  const prepared2 = await session.prepareRequest(HEADER);
  expect(prepared2.status).toBe("ready");

  // Cold token cache: a copy of the log resumed with a fresh provider (and so a fresh
  // TokenCache) primes every text, including turns Stage 2 already compacted.
  const copy = new InMemorySessionStore();
  await copy.appendEvents(SESSION_ID, 0, await store.loadEvents(SESSION_ID));
  const coldProvider = new MockProviderAdapter();
  const cold = await ContextSession.resume({
    sessionId: SESSION_ID,
    store: copy,
    provider: coldProvider,
    summarizer: new DeterministicSummarizer(),
    clock: new ManualClock(1_000),
    idGenerator: createSequentialIdGenerator(10_000),
  });
  await cold.prepareRequest(HEADER, [{ kind: "text", text: "cold" }], {
    autoCompact: false,
  });
  await cold.compactWorkingMaterial({ runStage2: false });

  await session.closeTask({ outcome: "completed", stubLine: "Audited auth" });

  // No active task: pin goes to Zone 3; recordTurn auto-starts a task.
  await session.pin({ kind: "verbatim", content: "Zone 3 fact one." });
  await session.pin({ kind: "verbatim", content: "Zone 3 fact two." });
  await session.recordTurn(userTurn("u-4", "Next task"));
  await session.closeTask({ outcome: "abandoned", actor: "model_autonomous" });
  await session.startTask("Retries");
  await session.consolidatePins({ approved: true, includeStubs: true });

  // Handoff from a separate source session into this one.
  const source = await ContextSession.open({
    sessionId: asSessionId("id-seq-source"),
    store: new InMemorySessionStore(),
    provider: new MockProviderAdapter(),
    summarizer: new DeterministicSummarizer(),
    clock: new ManualClock(500),
    idGenerator: createSequentialIdGenerator(1_000),
    initialPlan: { content: "Source plan", reason: "source kickoff" },
  });
  await source.pin({ kind: "verbatim", content: "Source contract." });
  await source.addLesson("Source lesson.");
  await source.closeTask({ outcome: "completed", stubLine: "Source done" });
  await session.ingestHandoff(
    source.exportHandoff({ summaryLine: "Source handoff" }),
    { includePlanProposal: true },
  );

  await session.setApprovalMode("strict");
  await session.setColdCacheMode("confirm");
  await session.setControllerMode("reversible");
  await session.updateBudget({ zone4NudgeThreshold: 0 });

  // A provider switch shares the id generator and token cache.
  session = session.switchProvider(provider);
  await session.closeTask({ outcome: "completed" });
  await session.startTask();

  return {
    events: await store.loadEvents(SESSION_ID),
    countCalls: provider.countCalls,
    coldCountCalls: coldProvider.countCalls,
  };
}

const ID_FIELDS = [
  "taskId",
  "pinId",
  "newPinId",
  "proposalId",
  "lessonId",
  "requestId",
  "batchId",
  "compactionId",
  "restoreId",
  "stubId",
  "consolidationId",
  "ingestId",
] as const;

function generatedIds(event: CanonicalEvent): string {
  const record = event as unknown as Record<string, unknown>;
  const ids: string[] = [];
  for (const field of ID_FIELDS) {
    const value = record[field];
    if (typeof value === "string") ids.push(`${field}=${value}`);
  }
  const artifact = record.appliedArtifact as
    | Record<string, unknown>
    | undefined;
  for (const field of ["pinId", "lessonId"] as const) {
    const value = artifact?.[field];
    if (typeof value === "string") ids.push(`artifact.${field}=${value}`);
  }
  for (const pin of (record.mergedPins as { pinId: string }[] | undefined) ??
    []) {
    ids.push(`merged=${pin.pinId}`);
  }
  const rangeStub = record.rangeStub as { stubId: string } | undefined;
  if (rangeStub !== undefined) ids.push(`rangeStub=${rangeStub.stubId}`);
  const stub = record.stub as { stubId: string } | undefined;
  if (stub !== undefined) ids.push(`stub=${stub.stubId}`);
  for (const p of (record.proposals as { proposalId: string }[] | undefined) ??
    []) {
    ids.push(`prop=${p.proposalId}`);
  }
  return `${event.seq} ${event.type} ${event.eventId}${ids.length > 0 ? ` ${ids.join(" ")}` : ""}`;
}

describe("id sequence (refactor pass 1 characterisation)", () => {
  test("every generated id of the fixed command script", async () => {
    const { events } = await runIdSequenceScript();
    expect(events.map(generatedIds)).toEqual([
      "1 SessionOpened ev-2",
      "2 TaskStarted ev-3 taskId=task-1",
      "3 PinCreated ev-5 pinId=pin-4",
      "4 ProposalCreated ev-7 proposalId=prop-6",
      "5 ProposalCreated ev-9 proposalId=prop-8",
      "6 ProposalCreated ev-11 proposalId=prop-10",
      "7 ProposalCreated ev-13 proposalId=prop-12",
      "8 ProposalCreated ev-15 proposalId=prop-14",
      "9 TurnRecorded ev-16 taskId=task-1",
      "10 TurnRecorded ev-17 taskId=task-1",
      "11 TurnRecorded ev-18 taskId=task-1",
      "12 TurnRecorded ev-19 taskId=task-1",
      "13 TurnRecorded ev-20 taskId=task-1",
      "14 MaskBatchApplied ev-21 taskId=task-1 batchId=batch-22",
      "15 CompactionRecorded ev-23 taskId=task-1 compactionId=comp-24",
      "16 RequestPreparedTelemetry ev-25 requestId=req-26",
      "17 ProposalResolved ev-28 proposalId=prop-6 artifact.pinId=pin-27",
      "18 ProposalResolved ev-30 proposalId=prop-8 artifact.lessonId=lesson-29",
      "19 ProposalResolved ev-31 proposalId=prop-10",
      "20 ProposalResolved ev-33 proposalId=prop-14 artifact.pinId=pin-32",
      "21 ProposalResolved ev-34 proposalId=prop-12",
      "22 LessonAdded ev-36 lessonId=lesson-35",
      "23 PinCreated ev-38 pinId=pin-37",
      "24 PinSuperseded ev-40 newPinId=pin-39",
      "25 PinUnpinned ev-41 pinId=pin-4",
      "26 PlanUpdated ev-42",
      "27 TurnRecorded ev-43 taskId=task-1",
      "28 SpanRestored ev-44 taskId=task-1 restoreId=restore-45",
      "29 TurnRecorded ev-46 taskId=task-1",
      "30 TurnRecorded ev-47 taskId=task-1",
      "31 TurnRecorded ev-48 taskId=task-1",
      "32 MaskBatchApplied ev-49 taskId=task-1 batchId=batch-50",
      "33 CompactionRecorded ev-51 taskId=task-1 compactionId=comp-52",
      "34 CompactionRecorded ev-53 taskId=task-1 compactionId=comp-54",
      "35 RequestPreparedTelemetry ev-55 requestId=req-56",
      "36 TaskClosed ev-57 taskId=task-1 stubId=stub-58",
      "37 PinCreated ev-60 pinId=pin-59",
      "38 PinCreated ev-62 pinId=pin-61",
      "39 TaskStarted ev-64 taskId=task-63",
      "40 TurnRecorded ev-65 taskId=task-63",
      "41 TaskClosed ev-66 taskId=task-63 stubId=stub-67",
      "42 TaskStarted ev-69 taskId=task-68",
      "43 ConsolidationCommitted ev-72 consolidationId=cons-73 merged=pin-70 rangeStub=stub-71",
      "44 HandoffIngested ev-77 ingestId=ingest-78 stub=stub-79 prop=prop-74 prop=prop-75 prop=prop-76",
      "45 PolicyUpdated ev-80",
      "46 PolicyUpdated ev-81",
      "47 PolicyUpdated ev-82",
      "48 BudgetUpdated ev-83",
      "49 TaskClosed ev-84 taskId=task-68 stubId=stub-85",
      "50 TaskStarted ev-87 taskId=task-86",
    ]);
  });

  test("the whole event log is byte-identical to the base fixture", async () => {
    const { events } = await runIdSequenceScript();
    if (UPDATE) {
      writeFileSync(FIXTURE, `${JSON.stringify(events, null, 2)}\n`);
    }
    const expected = JSON.parse(readFileSync(FIXTURE, "utf8")) as unknown;
    expect(JSON.stringify(events)).toBe(JSON.stringify(expected));
  });

  test("countTokens call count of the fixed command script", async () => {
    const { countCalls, coldCountCalls } = await runIdSequenceScript();
    expect(countCalls).toBe(43);
    expect(coldCountCalls).toBe(21);
  });
});
