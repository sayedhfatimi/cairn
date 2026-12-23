import { expect } from "bun:test";
import {
  DeterministicSummarizer,
  InMemorySessionStore,
  ManualClock,
  MockProviderAdapter,
} from "../../../src/adapters/memory/index.js";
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
} from "../../../src/core/index.js";
import { createSequentialIdGenerator } from "../../../src/core/ports/runtime.js";

// The fixed command script of the refactor pass-1 characterisation tests
// (tests/core/id-sequence.test.ts, id-sequence-guards.test.ts, count-texts.test.ts).
// A helper module, not a test file, so importing it registers no tests.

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
    assistantPreamble: [
      // Long enough that automatic Stage 2 can bring Zone 4 under the threshold.
      { kind: "text" as const, text: `Reading ${n}. ${"Notes. ".repeat(40)}` },
    ],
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

export interface IdSequenceRun {
  /** The scripted session's whole event log. */
  readonly events: readonly CanonicalEvent[];
  /** Provider `countTokens` calls of the scripted session. */
  readonly countCalls: number;
  /** Provider `countTokens` calls of the cold-cache resumed copy (before its continuation). */
  readonly coldCountCalls: number;
  /** The texts the scripted session's provider counted, in call order. */
  readonly countedTexts: readonly string[];
  /** The texts the cold-cache resumed copy's provider counted, in call order (continuation included). */
  readonly coldCountedTexts: readonly string[];
  /** The events the cold-cache resumed copy appended to its store (continuation included). */
  readonly coldEvents: readonly CanonicalEvent[];
}

/** The MockProviderAdapter default counter, recording each text it is asked to count. */
function recordingCounter(texts: string[]): (text: string) => number {
  return (text) => {
    texts.push(text);
    return Math.ceil(text.length / 4);
  };
}

/** The fixed command script (see `tests/core/id-sequence.test.ts`). */
export async function runIdSequenceScript(): Promise<IdSequenceRun> {
  const countedTexts: string[] = [];
  const coldCountedTexts: string[] = [];
  const store = new InMemorySessionStore();
  const provider = new MockProviderAdapter({
    countTokens: recordingCounter(countedTexts),
  });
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
      compactionThreshold: 300,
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
  const copiedEvents = await store.loadEvents(SESSION_ID);
  await copy.appendEvents(SESSION_ID, 0, copiedEvents);
  const coldProvider = new MockProviderAdapter({
    countTokens: recordingCounter(coldCountedTexts),
  });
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
  const coldCountCalls = coldProvider.countCalls;
  // Cold continuation (the copy only): fresh stale tool output, so Stage 1 masks it.
  await cold.recordTurn(toolExchange(5, "E".repeat(800)));
  await cold.recordTurn(toolExchange(6, "F".repeat(800)));
  await cold.recordTurn(userTurn("u-5", "continue cold"));
  await cold.compactWorkingMaterial({ runStage2: false });
  const coldEvents = (await copy.loadEvents(SESSION_ID)).filter(
    (event) => event.seq > copiedEvents.length,
  );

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
    coldCountCalls,
    countedTexts,
    coldCountedTexts,
    coldEvents,
  };
}
