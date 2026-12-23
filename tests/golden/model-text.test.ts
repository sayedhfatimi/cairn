import { afterAll, describe, expect, test } from "bun:test";
import {
  DeterministicSummarizer,
  InMemorySessionStore,
  ManualClock,
  MockProviderAdapter,
} from "../../src/adapters/memory/index.js";
import {
  createAnthropicSummarizer,
  createGeminiSummarizer,
  createOpenAIChatSummarizer,
  createOpenAIResponsesSummarizer,
  type FetchLike,
  type LlmCompletionRequest,
  LlmSummarizer,
} from "../../src/adapters/summarizers/index.js";
import {
  type ArchiveRef,
  asPinId,
  asSessionId,
  asStubId,
  asTaskId,
  asToolCallId,
  asTurnId,
  type CanonicalSessionState,
  type CompactSpanInput,
  type CompileProjectionResult,
  type ConsolidationDraftInput,
  ContextSession,
  type ControllerMode,
  compileProjection,
  type DistillPinInput,
  formatLessonForCounting,
  formatPinForCounting,
  formatStubForCounting,
  formatTurnGroupForCounting,
  formatWorkingEntryForCounting,
  formatZone1ForCounting,
  formatZone2ForCounting,
  makeArchiveRef,
  type Pin,
  type SummarizationPort,
  type TaskStub,
} from "../../src/core/index.js";
import { createSequentialIdGenerator } from "../../src/core/ports/runtime.js";
import {
  GOLDEN_HEADER,
  GOLDEN_PROJECTION,
  readJsonFixture,
  UPDATE_GOLDENS,
  writeJsonFixture,
} from "./fixture-projection.js";

/**
 * Golden model-visible text: every string below reaches a model (prompt text, advisory
 * and nudge messages, restore output, summarizer prompts and fallbacks, HTTP bodies) or
 * is counted as if it did. Refactors must keep each byte identical.
 */
const FIXTURE = "model-text.json";

const collected: Record<string, unknown> = {};
const visited = new Set<string>();
const expectedAll = UPDATE_GOLDENS
  ? undefined
  : (readJsonFixture(FIXTURE) as Record<string, unknown>);

/** Marks `undefined` values so a present-but-undefined key never equals an omitted one. */
const UNDEFINED_MARKER = "__golden_undefined__";

/**
 * Exact JSON form of a golden value: key order is kept (JSON.parse of the fixture keeps
 * the order it was written in) and `undefined`-valued keys or array slots show up as
 * `UNDEFINED_MARKER` instead of being dropped, which `toEqual` would ignore.
 */
function exactJson(value: unknown): string | undefined {
  return JSON.stringify(value, (_key, v: unknown) =>
    v === undefined ? UNDEFINED_MARKER : v,
  );
}

function golden(key: string, actual: unknown): void {
  visited.add(key);
  if (UPDATE_GOLDENS) {
    collected[key] = actual;
    writeJsonFixture(FIXTURE, collected);
    return;
  }
  expect(expectedAll).toBeDefined();
  expect(Object.hasOwn(expectedAll ?? {}, key)).toBe(true);
  expect(exactJson(actual)).toBe(exactJson(expectedAll?.[key]));
}

const countByChars = (text: string): number => Math.ceil(text.length / 4);

// ---------------------------------------------------------------------------
// Renderers
// ---------------------------------------------------------------------------

describe("golden: zone renderers (format*ForCounting)", () => {
  test("Zone 1–3 renderers", () => {
    golden("render.zone1", formatZone1ForCounting(GOLDEN_HEADER));
    golden(
      "render.zone1.systemPromptOnly",
      formatZone1ForCounting({ systemPrompt: "Only a prompt." }),
    );
    const plan = GOLDEN_PROJECTION.zone2LivingPlan;
    if (plan === null) throw new Error("fixture plan missing");
    golden("render.zone2", formatZone2ForCounting(plan));
    const z3 = GOLDEN_PROJECTION.zone3Survivors;
    if (z3 === null) throw new Error("fixture zone3 missing");
    golden("render.pins", z3.activePins.map(formatPinForCounting));
    golden("render.lessons", z3.activeLessons.map(formatLessonForCounting));
    golden("render.stubs", z3.taskStubs.map(formatStubForCounting));
  });

  test("Zone 4 renderers for every working-material entry kind", () => {
    golden(
      "render.workingEntries",
      GOLDEN_PROJECTION.zone4WorkingMaterial.map((entry) => ({
        kind: entry.kind,
        text: formatWorkingEntryForCounting(entry),
      })),
    );
    golden(
      "render.turnGroups",
      GOLDEN_PROJECTION.zone4WorkingMaterial.flatMap((entry) =>
        entry.kind === "turn_group"
          ? [formatTurnGroupForCounting(entry.turnGroup)]
          : [],
      ),
    );
  });
});

// ---------------------------------------------------------------------------
// Advisories and nudges (compileProjection)
// ---------------------------------------------------------------------------

async function buildAdvisoryState(): Promise<CanonicalSessionState> {
  const clock = new ManualClock(10_000);
  const session = await ContextSession.open({
    sessionId: asSessionId("sess-adv"),
    store: new InMemorySessionStore(),
    provider: new MockProviderAdapter(),
    summarizer: new DeterministicSummarizer(),
    clock,
    idGenerator: createSequentialIdGenerator(),
    controllerMode: "autonomous",
  });
  await session.updatePlan("Phase 1: audit", "kickoff");
  await session.pin({ kind: "verbatim", content: "Human consolidated pin." });
  await session.closeTask({ outcome: "completed", stubLine: "Task 1 done" });
  await session.startTask("Task 2");
  await session.recordTurn({
    kind: "user_turn",
    turnId: asTurnId("adv-t1"),
    content: [{ kind: "text", text: "W".repeat(4_000) }],
    timestamp: clock.advance(100),
  });
  await session.pin({
    kind: "distilled",
    content: "Rolling status: audit half done.",
    actor: "model_autonomous",
  });
  await session.pin({
    kind: "verbatim",
    content: "Human in-place pin.",
  });
  return session.state;
}

function compileWith(
  state: CanonicalSessionState,
  overrides: Partial<CanonicalSessionState>,
  options: { readonly maxContextWindow?: number; readonly now?: number } = {},
): CompileProjectionResult {
  return compileProjection({
    state: { ...state, ...overrides },
    harnessHeader: GOLDEN_HEADER,
    pendingInput: [{ kind: "text", text: "next step please" }],
    capabilities: {
      maxContextWindow: options.maxContextWindow ?? 100_000,
      cacheTTLMs: 300_000,
      supportsExplicitCacheBreakpoints: true,
    },
    modelId: "mock-model-v1",
    now: options.now ?? 20_000,
    countTokens: countByChars,
  });
}

describe("golden: compiled projection", () => {
  test("compileProjection projection, telemetry and readiness for a fixed state", async () => {
    const state = await buildAdvisoryState();
    const result = compileWith(state, {});
    expect(result.status).toBe("ready");
    if (result.status !== "ready") return;
    // JSON round-trip: the projection is what adapters serialize; key order is pinned by
    // comparing the stringified form.
    const projectionJson = JSON.stringify(result.projection);
    golden("compile.projection.json", projectionJson);
    golden("compile.telemetry", result.telemetry);
    golden("compile.needsCompaction", result.needsCompaction);
    golden("compile.advisories", result.advisories);
  });
});

describe("golden: advisory and nudge messages", () => {
  test("Zone4PressureAdvisory per controller mode (absent in human mode)", async () => {
    const state = await buildAdvisoryState();
    const budget = { ...state.budget, zone4NudgeThreshold: 500 };
    const byMode: Record<string, unknown> = {};
    for (const mode of ["human", "reversible", "autonomous"] as const) {
      const result = compileWith(state, {
        controllerMode: mode as ControllerMode,
        budget,
      });
      expect(result.status).toBe("ready");
      const nudges = result.advisories.filter(
        (a) => a.kind === "Zone4PressureAdvisory",
      );
      if (mode === "human") {
        expect(nudges).toEqual([]);
      } else {
        expect(nudges).toHaveLength(1);
      }
      byMode[mode] = nudges;
    }
    golden("advisory.zone4Pressure", byMode);

    // Without model-authored pins the advisory omits `activeModelPinIds`.
    const humanPinsOnly = new Map(
      [...state.pins].filter(([, pin]) => pin.authority !== "model_autonomous"),
    );
    const noModelPins = compileWith(state, {
      controllerMode: "reversible",
      budget,
      pins: humanPinsOnly,
    });
    golden(
      "advisory.zone4Pressure.noModelPins",
      noModelPins.advisories.filter((a) => a.kind === "Zone4PressureAdvisory"),
    );

    // Exact-string pin of the autonomous nudge (CMP-11 guard).
    const autonomous = (byMode.autonomous as { message: string }[])[0];
    expect(autonomous?.message).toBe(
      "Context window management (autonomous mode): Zone 4 working context has reached the 500-token threshold (compaction threshold: 48000). At the end of a self-contained phase or before starting a new phase, save durable cross-phase facts or contracts with cairn_pin (or update/remove rolling status pins with cairn_supersede_pin / cairn_unpin instead of stacking duplicates) and call cairn_close_task with a concise stub to prune working history losslessly (archived turns remain searchable via cairn_restore).",
    );
    const reversible = (byMode.reversible as { message: string }[])[0];
    expect(reversible?.message).toBe(
      "Context window management (reversible mode): Zone 4 working context has reached the 500-token threshold (compaction threshold: 48000). At the end of a self-contained phase or before starting a new phase, call cairn_close_task with a concise stub to prune working history losslessly (archived turns remain searchable via cairn_restore).",
    );
  });

  test("ColdCacheAdvisory, ColdCacheConfirmation, ConsolidationSuggestedAdvisory, BudgetConflict", async () => {
    const state = await buildAdvisoryState();
    const coldBudget = { ...state.budget, coldCacheThresholdTokens: 1 };

    const advisory = compileWith(
      state,
      { coldCacheMode: "advisory", lastRequestAt: 1_000, budget: coldBudget },
      { now: 1_000 + 300_001 },
    );
    expect(advisory.status).toBe("ready");
    golden(
      "advisory.coldCache",
      advisory.advisories.filter((a) => a.kind === "ColdCacheAdvisory"),
    );

    const confirm = compileWith(
      state,
      { coldCacheMode: "confirm", lastRequestAt: 1_000, budget: coldBudget },
      { now: 1_000 + 400_000 },
    );
    expect(confirm.status).toBe("blocked");
    golden(
      "advisory.coldCacheConfirmation",
      confirm.status === "blocked" ? confirm.reason : null,
    );

    const consolidation = compileWith(state, {
      budget: { ...state.budget, pinsSoftCap: 1 },
    });
    expect(consolidation.status).toBe("ready");
    golden(
      "advisory.consolidationSuggested",
      consolidation.advisories.filter(
        (a) => a.kind === "ConsolidationSuggestedAdvisory",
      ),
    );

    const headroom = compileWith(state, {}, { maxContextWindow: 20_000 });
    expect(headroom.status).toBe("blocked");
    golden(
      "advisory.budgetConflict.protectedHeadroom",
      headroom.status === "blocked" ? headroom.reason : null,
    );

    const overflow = compileWith(
      state,
      {
        budget: { ...state.budget, outputReserve: 0, minWorkingHeadroom: 0 },
      },
      { maxContextWindow: 600 },
    );
    expect(overflow.status).toBe("blocked");
    golden(
      "advisory.budgetConflict.overflow",
      overflow.status === "blocked" ? overflow.reason : null,
    );
  });
});

// ---------------------------------------------------------------------------
// Restore output (readArchive / planRestore)
// ---------------------------------------------------------------------------

describe("golden: restore output", () => {
  test("readArchive variants and planRestore span content", async () => {
    const clock = new ManualClock(5_000);
    const session = await ContextSession.open({
      sessionId: asSessionId("sess-r"),
      store: new InMemorySessionStore(),
      provider: new MockProviderAdapter(),
      summarizer: new DeterministicSummarizer(),
      clock,
      idGenerator: createSequentialIdGenerator(),
    });
    const archivedTaskId = session.state.activeTaskId;
    if (archivedTaskId === null) throw new Error("expected initial task");
    await session.recordTurn({
      kind: "user_turn",
      turnId: asTurnId("r-t1"),
      content: [{ kind: "text", text: "Audit auth.ts for audience checks" }],
      timestamp: clock.advance(10),
    });
    await session.recordTurn({
      kind: "tool_exchange",
      turnId: asTurnId("r-t2"),
      assistantPreamble: [{ kind: "text", text: "Reading auth.ts" }],
      toolUses: [
        {
          kind: "tool_use",
          toolCallId: asToolCallId("r-tc1"),
          name: "read_file",
          input: { path: "src/auth.ts" },
        },
        {
          kind: "tool_use",
          toolCallId: asToolCallId("r-tc2"),
          name: "cairn_restore",
          input: { archiveRef: "cairn://sess-r/old" },
        },
      ],
      toolResults: [
        {
          kind: "tool_result",
          toolCallId: asToolCallId("r-tc1"),
          content:
            "line one\nexport const AUDIENCE = 'checkout-api';\nline three\nline four\nline five",
        },
        {
          kind: "tool_result",
          toolCallId: asToolCallId("r-tc2"),
          content:
            "Restored cairn://sess-r/old (read-only):\nold archived text",
        },
      ],
      timestamp: clock.advance(10),
    });
    await session.recordTurn({
      kind: "assistant_turn",
      turnId: asTurnId("r-t3"),
      content: [{ kind: "text", text: "The audience is checkout-api." }],
      timestamp: clock.advance(10),
    });
    await session.closeTask({ outcome: "completed", stubLine: "Audited" });
    await session.startTask("Follow-up");

    const sessionId = asSessionId("sess-r");
    const taskRef = makeArchiveRef(sessionId, archivedTaskId);
    const turnRef = makeArchiveRef(sessionId, archivedTaskId, asTurnId("r-t2"));
    const toolRef = makeArchiveRef(
      sessionId,
      archivedTaskId,
      asTurnId("r-t2"),
      asToolCallId("r-tc1"),
    );

    const read = (
      ref: ArchiveRef,
      options?: Parameters<typeof session.readArchive>[1],
    ) => session.readArchive(ref, options);

    golden("restore.read.task.default", read(taskRef));
    golden(
      "restore.read.task.keepNested",
      read(taskRef, { excludeNestedRestores: false }).content,
    );
    golden(
      "restore.read.task.noToolOutputs",
      read(taskRef, { includeToolOutputs: false }).content,
    );
    golden("restore.read.turn", read(turnRef).content);
    golden(
      "restore.read.turn.excludeNested",
      read(turnRef, { excludeNestedRestores: true }).content,
    );
    golden("restore.read.tool", read(toolRef));
    golden(
      "restore.read.query",
      read(taskRef, { query: "AUDIENCE|checkout", contextLines: 1 }).content,
    );
    golden(
      "restore.read.queryNoMatch",
      read(taskRef, { query: "nonexistent-term" }).content,
    );
    golden("restore.read.maxChars", read(taskRef, { maxChars: 260 }).content);
    golden(
      "restore.read.maxCharsTiny",
      read(taskRef, { maxChars: 20 }).content,
    );

    const restoreId = await session.restore(turnRef);
    const span = session.state.restoredSpans.find(
      (r) => r.restoreId === restoreId,
    );
    golden("restore.planRestore.span", span);
  });
});

// ---------------------------------------------------------------------------
// Summarizers
// ---------------------------------------------------------------------------

const SUMMARY_PINS: readonly Pin[] = [
  {
    pinId: asPinId("pin-a"),
    kind: "verbatim",
    status: "active",
    placement: "consolidated",
    content: "Auth uses JWT.",
    epistemicStatus: "authoritative",
    provenance: { sourceTaskId: asTaskId("task-1") },
    createdTaskId: asTaskId("task-1"),
    createdAt: 1,
    createdSeq: 1,
  },
  {
    pinId: asPinId("pin-b"),
    kind: "distilled",
    status: "active",
    placement: "consolidated",
    content: "JWT audience is checkout-api.",
    epistemicStatus: "authoritative",
    provenance: { sourceTaskId: asTaskId("task-1") },
    createdTaskId: asTaskId("task-1"),
    createdAt: 2,
    createdSeq: 2,
  },
];

const SUMMARY_STUBS: readonly TaskStub[] = [
  {
    stubId: asStubId("stub-1"),
    taskId: asTaskId("task-1"),
    outcome: "completed",
    summaryLine: "Audited auth",
    archiveRefs: [],
    status: "active",
    createdAt: 3,
    createdSeq: 3,
  },
  {
    stubId: asStubId("stub-2"),
    taskId: asTaskId("task-2"),
    outcome: "abandoned",
    summaryLine: "Dropped spike",
    archiveRefs: [],
    status: "active",
    createdAt: 4,
    createdSeq: 4,
  },
];

const COMPACT_INPUT: CompactSpanInput = {
  turns: [
    {
      kind: "user_turn",
      turnId: asTurnId("s-1"),
      content: [{ kind: "text", text: "Audit auth.ts" }],
      timestamp: 1,
    },
    {
      kind: "tool_exchange",
      turnId: asTurnId("s-2"),
      assistantPreamble: [{ kind: "text", text: "Reading" }],
      toolUses: [
        {
          kind: "tool_use",
          toolCallId: asToolCallId("s-tc"),
          name: "read_file",
          input: { path: "auth.ts" },
        },
      ],
      toolResults: [
        {
          kind: "tool_result",
          toolCallId: asToolCallId("s-tc"),
          content: "X".repeat(30),
          isError: true,
        },
      ],
      timestamp: 2,
    },
    {
      kind: "assistant_turn",
      turnId: asTurnId("s-3"),
      content: [{ kind: "text", text: "Done auditing." }],
      timestamp: 3,
    },
  ],
  turnIds: [asTurnId("s-1"), asTurnId("s-2"), asTurnId("s-3")],
  targetMaxTokens: 100,
};

const DISTILL_INPUT: DistillPinInput = {
  sourceText: `  ${"After reviewing auth.ts, the JWT audience must be checkout-api. ".repeat(4)}  `,
  guidance: "  Keep it one line  ",
};

const CONSOLIDATE_INPUT: ConsolidationDraftInput = {
  activePins: SUMMARY_PINS,
  taskStubs: SUMMARY_STUBS,
};

/** A rejected operation as `{ error: message }`, so the golden pins the error text too. */
async function settled<T>(op: Promise<T>): Promise<T | { error: string }> {
  try {
    return await op;
  } catch (err) {
    return { error: (err as Error).message };
  }
}

async function runAllOps(summarizer: SummarizationPort): Promise<unknown> {
  return {
    compactSpan: await settled(summarizer.compactSpan(COMPACT_INPUT)),
    compactSpanNoTarget: await settled(
      summarizer.compactSpan({
        turns: COMPACT_INPUT.turns,
        turnIds: COMPACT_INPUT.turnIds,
      }),
    ),
    distillPin: await settled(summarizer.distillPin(DISTILL_INPUT)),
    distillPinNoGuidance: await settled(
      summarizer.distillPin({
        sourceText: "Short source.",
      }),
    ),
    draftConsolidation: await settled(
      summarizer.draftConsolidation(CONSOLIDATE_INPUT),
    ),
    draftConsolidationPinsOnly: await settled(
      summarizer.draftConsolidation({
        activePins: SUMMARY_PINS,
      }),
    ),
  };
}

describe("golden: summarizer prompts, fallbacks and deterministic outputs", () => {
  test("LlmSummarizer system/user prompts for the three operations", async () => {
    const requests: LlmCompletionRequest[] = [];
    const summarizer = new LlmSummarizer({
      maxTurnChars: 20,
      complete: async (req) => {
        requests.push(req);
        return "ok";
      },
    });
    await runAllOps(summarizer);
    golden("summarizer.llm.requests", requests);
  });

  test("LlmSummarizer fallback texts when the model returns nothing", async () => {
    const summarizer = new LlmSummarizer({ complete: async () => "   " });
    golden("summarizer.llm.fallbacks", await runAllOps(summarizer));
    golden(
      "summarizer.llm.insufficient",
      await summarizer.draftConsolidation({
        activePins: SUMMARY_PINS.slice(0, 1),
      }),
    );
  });

  test("DeterministicSummarizer outputs", async () => {
    golden(
      "summarizer.deterministic",
      await runAllOps(new DeterministicSummarizer()),
    );
  });
});

// ---------------------------------------------------------------------------
// Fetch summarizer factories: HTTP request shape
// ---------------------------------------------------------------------------

interface CapturedCall {
  readonly url: string;
  readonly method: string | undefined;
  readonly headers: Readonly<Record<string, string>> | undefined;
  /** Raw request body: its exact bytes (incl. key order) are what the provider receives. */
  readonly body: string | undefined;
}

function makeFakeFetch(
  responseBody: (text: string) => unknown,
  calls: CapturedCall[],
): FetchLike {
  return async (url, init) => {
    calls.push({
      url,
      method: init?.method,
      headers: init?.headers,
      body: init?.body,
    });
    const body = responseBody("{}");
    return {
      ok: true,
      status: 200,
      json: async () => body,
      text: async () => JSON.stringify(body),
    };
  };
}

describe("golden: fetch summarizer factories", () => {
  const COMMON = {
    timeoutMs: 60_000,
    headers: { "x-extra": "1" },
    maxTurnChars: 50,
  } as const;

  test("anthropic, openai-responses, openai-chat and gemini request shapes", async () => {
    const result: Record<string, unknown> = {};

    {
      const calls: CapturedCall[] = [];
      const s = createAnthropicSummarizer({
        ...COMMON,
        modelId: "claude-haiku-5",
        apiKey: "test-key",
        fetch: makeFakeFetch(
          (text) => ({
            id: "msg_1",
            type: "message",
            role: "assistant",
            content: [{ type: "text", text }],
            stop_reason: "end_turn",
            usage: { input_tokens: 1, output_tokens: 1 },
          }),
          calls,
        ),
      });
      await runAllOps(s);
      result.anthropic = calls;
    }
    {
      const calls: CapturedCall[] = [];
      const s = createOpenAIResponsesSummarizer({
        ...COMMON,
        modelId: "gpt-5-mini",
        apiKey: "test-key",
        baseUrl: "https://example.test/v1/",
        fetch: makeFakeFetch(
          (text) => ({
            output: [
              {
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text }],
              },
            ],
            usage: { input_tokens: 1, output_tokens: 1 },
          }),
          calls,
        ),
      });
      await runAllOps(s);
      result.openaiResponses = calls;
    }
    {
      const calls: CapturedCall[] = [];
      const s = createOpenAIChatSummarizer({
        ...COMMON,
        modelId: "llama3",
        fetch: makeFakeFetch(
          (text) => ({
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: text },
                finish_reason: "stop",
              },
            ],
          }),
          calls,
        ),
      });
      await runAllOps(s);
      const withKey: CapturedCall[] = [];
      await createOpenAIChatSummarizer({
        modelId: "gpt-4o-mini",
        apiKey: "test-key",
        fetch: makeFakeFetch(
          (text) => ({
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: text },
                finish_reason: "stop",
              },
            ],
          }),
          withKey,
        ),
      }).distillPin({ sourceText: "x" });
      result.openaiChat = calls;
      result.openaiChatWithKey = withKey;
    }
    {
      const calls: CapturedCall[] = [];
      const s = createGeminiSummarizer({
        ...COMMON,
        modelId: "gemini-2.5-flash",
        apiKey: "test-key",
        fetch: makeFakeFetch(
          (text) => ({
            candidates: [
              {
                content: { role: "model", parts: [{ text }] },
                finishReason: "STOP",
              },
            ],
          }),
          calls,
        ),
      });
      await runAllOps(s);
      result.gemini = calls;
    }

    golden("summarizer.fetch.requests", result);
  });
});

describe("golden: exact comparison helper", () => {
  test("pins key order and present-but-undefined keys", () => {
    expect(exactJson({ a: 1, b: 2 })).not.toBe(exactJson({ b: 2, a: 1 }));
    expect(exactJson({ a: 1, b: undefined })).not.toBe(exactJson({ a: 1 }));
    expect(exactJson([undefined])).not.toBe(exactJson([null]));
    expect(exactJson({ a: [1, "x"] })).toBe(exactJson({ a: [1, "x"] }));
  });
});

/**
 * Fixture completeness: every committed key must have been asserted. `bun test --randomize`
 * may run the named test below before the others, so the check itself runs in this
 * file-level `afterAll`, once every test in the file has finished. The named test only
 * switches it on, so a `-t` filter that leaves it out skips the check, as before.
 */
let completenessSelected = false;

afterAll(() => {
  if (!completenessSelected || UPDATE_GOLDENS) return;
  const committed = Object.keys(expectedAll ?? {});
  const neverAsserted = committed.filter((key) => !visited.has(key)).sort();
  const notInFixture = [...visited].filter((key) => !committed.includes(key));
  const problems = [
    ...(neverAsserted.length > 0
      ? [`model-text.json keys never asserted: ${neverAsserted.join(", ")}`]
      : []),
    ...(notInFixture.length > 0
      ? [
          `asserted keys missing from model-text.json: ${notInFixture.sort().join(", ")}`,
        ]
      : []),
  ];
  if (problems.length > 0) {
    throw new Error(`golden fixture completeness: ${problems.join("; ")}`);
  }
});

describe("golden: fixture completeness", () => {
  test("every model-text.json key is asserted by this file", () => {
    completenessSelected = true;
  });
});
