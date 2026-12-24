import {
  AnthropicMessagesAdapter,
  type AnthropicMessagesRequest,
  type AnthropicMessagesResponse,
  parseAnthropicResponse,
} from "../src/adapters/anthropic/index.js";
import {
  GeminiGenerateContentAdapter,
  type GeminiGenerateContentRequest,
  type GeminiGenerateContentResponse,
  parseGeminiResponse,
} from "../src/adapters/gemini/index.js";
import {
  InMemorySessionStore,
  ManualClock,
} from "../src/adapters/memory/index.js";
import {
  OpenAIResponsesAdapter,
  type OpenAIResponsesRequest,
  type OpenAIResponsesResponse,
  parseOpenAIResponsesResponse,
} from "../src/adapters/openai/index.js";
import {
  OpenAIChatCompletionsAdapter,
  type OpenAIChatCompletionsRequest,
  type OpenAIChatCompletionsResponse,
  parseOpenAIChatResponse,
} from "../src/adapters/openai-chat/index.js";
import {
  createAnthropicSummarizer,
  createGeminiSummarizer,
  createOpenAIChatSummarizer,
  createOpenAIResponsesSummarizer,
} from "../src/adapters/summarizers/index.js";
import {
  asSessionId,
  asToolCallId,
  asTurnId,
  ContextSession,
  createSequentialIdGenerator,
  DEFAULT_BUDGET_CONFIG,
  type HarnessHeader,
  makeArchiveRef,
  type ParsedProviderResponse,
  type ProviderAdapter,
  type SummarizationPort,
} from "../src/core/index.js";

// Scenarios: anthropic, anthropic-thinking, openai-responses, openai-responses-reasoning,
// openai-chat, openai-chat-reasoning, gemini. CAIRN_LIVE_SCENARIOS (comma-separated) runs only those
// named; unset, every scenario whose provider key is set runs.
if (process.env.CAIRN_LIVE_TEST !== "1") {
  console.error(
    "Refusing to run live provider tests without CAIRN_LIVE_TEST=1.",
  );
  process.exit(1);
}

const ANTHROPIC_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
type AnthropicEffort = (typeof ANTHROPIC_EFFORTS)[number];

// Checked before any paid call: CAIRN_ANTHROPIC_THINKING_EFFORT, unset or empty = "high".
const thinkingEffort: AnthropicEffort = (() => {
  const raw = process.env.CAIRN_ANTHROPIC_THINKING_EFFORT;
  const value = raw === undefined || raw === "" ? "high" : raw;
  const effort = ANTHROPIC_EFFORTS.find((e) => e === value);
  if (effort === undefined) {
    console.error(
      `CAIRN_ANTHROPIC_THINKING_EFFORT must be one of ${ANTHROPIC_EFFORTS.join(", ")} (got "${value}").`,
    );
    process.exit(1);
  }
  return effort;
})();

const OPENAI_REASONING_EFFORTS = ["low", "medium", "high", "xhigh"] as const;
type OpenAIReasoningEffort = (typeof OPENAI_REASONING_EFFORTS)[number];

// Checked before any paid call: CAIRN_OPENAI_REASONING_EFFORT, unset or empty = "medium".
// The Responses adapter sends no `reasoning` (it is the caller's), and current reasoning
// models default to none, so the reasoning scenario asks for an effort itself.
const openaiReasoningEffort: OpenAIReasoningEffort = (() => {
  const raw = process.env.CAIRN_OPENAI_REASONING_EFFORT;
  const value = raw === undefined || raw === "" ? "medium" : raw;
  const effort = OPENAI_REASONING_EFFORTS.find((e) => e === value);
  if (effort === undefined) {
    console.error(
      `CAIRN_OPENAI_REASONING_EFFORT must be one of ${OPENAI_REASONING_EFFORTS.join(", ")} (got "${value}").`,
    );
    process.exit(1);
  }
  return effort;
})();

interface ProviderReply {
  readonly status: number;
  readonly text: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly stopReason?: string;
}

interface TurnMeasurement {
  readonly turn: string;
  readonly httpStatus: number;
  readonly prefixFingerprint: string;
  readonly prefixMatchedTurn1: boolean;
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly replySnippet: string;
}

interface AdapterLiveReport {
  readonly adapter: string;
  readonly modelId: string;
  readonly stage2SpansCompacted: number;
  readonly consolidationSummary: string;
  readonly turns: readonly TurnMeasurement[];
  /** Per-request measurements of the thinking scenario (printed instead of `turns`). */
  readonly thinkingSteps?: readonly ThinkingStep[];
  readonly passed: boolean;
  readonly error?: string;
}

function buildSubstantialHeader(): HarnessHeader {
  // Rich, realistic engineering standing rules (~1,400 tokens) + Living Plan & Pins (~3,200 tokens)
  // so Zone 1-3 clears every provider's prompt-cache minimum (1,024 for OpenAI/Sonnet/Gemini; 4,096 for Haiku 4.5).
  const ruleParagraphs: string[] = [];
  for (let i = 1; i <= 28; i += 1) {
    ruleParagraphs.push(
      `Engineering Rule ${i}: Maintain strict hexagonal separation between pure domain state transitions and external transport adapters. Never mutate canonical event history in place; record immutable append-only events carrying monotonic sequence numbers, explicit timestamps, and provenance pointers back to originating tasks and turns. Validate every tool_use and tool_result pair before compilation so no orphaned tool call block can reach a provider endpoint.`,
    );
  }
  return {
    systemPrompt:
      "You are a concise engineering verification assistant testing cairn context projections. Always reply in one short sentence.",
    standingRules: ruleParagraphs,
    toolDefinitions: [
      {
        name: "read_file",
        description: "Read a UTF-8 source file from the repository workspace.",
        inputSchema: {
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "Relative path to the source file.",
            },
          },
          required: ["path"],
        },
      },
    ],
  };
}

function buildSubstantialPlan(): string {
  const sections: string[] = [
    "Objective: Verify multi-task continuity, KV prompt-cache prefix stability, tool-call structural integrity, Stage-2 LLM compaction, and Zone 3 LLM pin consolidation across real provider APIs.",
  ];
  for (let i = 1; i <= 22; i += 1) {
    sections.push(
      `Milestone ${i}: Implement adapter contract ${i} with deterministic request compilation, canonical zone ordering, zero silent promotion of derived proposals, explicit BudgetConflict reporting under protected headroom overflow, and full archive recoverability via ArchiveRef identifiers.`,
    );
  }
  return sections.join("\n");
}

function buildSubstantialPinBlock(): string {
  const lines: string[] = [];
  for (let i = 1; i <= 18; i += 1) {
    lines.push(
      `Protocol Constraint ${i}: Wire serialization must preserve stable prefix ordering across Zones 1 through 3 while appending volatile working material exclusively inside Zone 4 after the primary cache breakpoint. All timestamps use UTC epoch milliseconds.`,
    );
  }
  return lines.join("\n");
}

function extractApiError(body: unknown): string {
  if (typeof body === "object" && body !== null && "error" in body) {
    const err = (body as { error?: { message?: string } | string }).error;
    if (typeof err === "string") return err;
    if (err !== undefined && typeof err.message === "string") {
      return err.message;
    }
  }
  return JSON.stringify(body);
}

async function callAnthropic(
  req: AnthropicMessagesRequest,
  apiKey: string,
): Promise<ProviderReply> {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify(req),
  });
  const body = (await res.json()) as AnthropicMessagesResponse;
  if (!res.ok) {
    throw new Error(`Anthropic HTTP ${res.status}: ${extractApiError(body)}`);
  }
  const parsed = parseAnthropicResponse(body, {
    turnId: asTurnId("live-reply"),
    timestamp: Date.now(),
  });
  return {
    status: res.status,
    text: parsed.textBlocks
      .map((b) => b.text)
      .join(" ")
      .trim(),
    inputTokens: parsed.usage?.inputTokens ?? 0,
    outputTokens: parsed.usage?.outputTokens ?? 0,
    cacheReadTokens: parsed.usage?.cacheReadTokens ?? 0,
    cacheWriteTokens: parsed.usage?.cacheWriteTokens ?? 0,
  };
}

async function callOpenAIResponses(
  req: OpenAIResponsesRequest,
  apiKey: string,
): Promise<ProviderReply> {
  const res = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(req),
  });
  const body = (await res.json()) as OpenAIResponsesResponse;
  if (!res.ok) {
    throw new Error(
      `OpenAI Responses HTTP ${res.status}: ${extractApiError(body)}`,
    );
  }
  const parsed = parseOpenAIResponsesResponse(body, {
    turnId: asTurnId("live-reply"),
    timestamp: Date.now(),
  });
  return {
    status: res.status,
    text: parsed.textBlocks
      .map((b) => b.text)
      .join(" ")
      .trim(),
    inputTokens: parsed.usage?.inputTokens ?? 0,
    outputTokens: parsed.usage?.outputTokens ?? 0,
    cacheReadTokens: parsed.usage?.cacheReadTokens ?? 0,
    cacheWriteTokens: parsed.usage?.cacheWriteTokens ?? 0,
  };
}

async function callOpenAIChat(
  req: OpenAIChatCompletionsRequest,
  apiKey: string,
): Promise<ProviderReply> {
  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(req),
  });
  const body = (await res.json()) as OpenAIChatCompletionsResponse;
  if (!res.ok) {
    throw new Error(`OpenAI Chat HTTP ${res.status}: ${extractApiError(body)}`);
  }
  const parsed = parseOpenAIChatResponse(body, {
    turnId: asTurnId("live-reply"),
    timestamp: Date.now(),
  });
  return {
    status: res.status,
    text: parsed.textBlocks
      .map((b) => b.text)
      .join(" ")
      .trim(),
    inputTokens: parsed.usage?.inputTokens ?? 0,
    outputTokens: parsed.usage?.outputTokens ?? 0,
    cacheReadTokens: parsed.usage?.cacheReadTokens ?? 0,
    cacheWriteTokens: parsed.usage?.cacheWriteTokens ?? 0,
    ...(parsed.stopReason !== undefined
      ? { stopReason: parsed.stopReason }
      : {}),
  };
}

async function callGemini(
  req: GeminiGenerateContentRequest,
  apiKey: string,
): Promise<ProviderReply> {
  const { model, ...payload } = req;
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-goog-api-key": apiKey,
    },
    body: JSON.stringify(payload),
  });
  const body = (await res.json()) as GeminiGenerateContentResponse;
  if (!res.ok) {
    throw new Error(`Gemini HTTP ${res.status}: ${extractApiError(body)}`);
  }
  const parsed = parseGeminiResponse(body, {
    turnId: asTurnId("live-reply"),
    timestamp: Date.now(),
  });
  return {
    status: res.status,
    text: parsed.textBlocks
      .map((b) => b.text)
      .join(" ")
      .trim(),
    inputTokens: parsed.usage?.inputTokens ?? 0,
    outputTokens: parsed.usage?.outputTokens ?? 0,
    cacheReadTokens: parsed.usage?.cacheReadTokens ?? 0,
    cacheWriteTokens: parsed.usage?.cacheWriteTokens ?? 0,
  };
}

async function runLiveScenario<TWire>(params: {
  readonly label: string;
  readonly adapter: ProviderAdapter<TWire>;
  readonly summarizer: SummarizationPort;
  readonly send: (wire: TWire) => Promise<ProviderReply>;
}): Promise<AdapterLiveReport> {
  const { label, adapter, summarizer, send } = params;
  const turns: TurnMeasurement[] = [];
  let stage2SpansCompacted = 0;
  let consolidationSummary = "not run";

  try {
    const store = new InMemorySessionStore();
    const clock = new ManualClock(1_000);
    const sessionId = asSessionId(`live-${adapter.id}`);
    const header = buildSubstantialHeader();

    const session = await ContextSession.open({
      sessionId,
      store,
      provider: adapter,
      summarizer,
      clock,
      idGenerator: createSequentialIdGenerator(),
      budget: {
        ...DEFAULT_BUDGET_CONFIG,
        maskRecencyTurns: 1,
        minMaskTargetTokens: 200,
        minReclaimTokens: 400,
        compactionKeepRecentTurns: 2,
      },
    });

    const task1Id = session.state.activeTaskId;
    if (task1Id === null) throw new Error("Missing initial task");

    // Task 1: populate Living Plan + Zone 3 Pin + Lesson + archived turn, then closeTask
    await session.updatePlan(buildSubstantialPlan(), "Live verification plan");
    await session.pin({
      kind: "verbatim",
      content: buildSubstantialPinBlock(),
    });
    await session.addLesson(
      "Always verify tool_use/tool_result pairing against real provider APIs.",
    );
    await session.recordTurn({
      kind: "user_turn",
      turnId: asTurnId("t1-archived"),
      content: [{ kind: "text", text: "Archived Task 1 discovery note: OK." }],
      timestamp: clock.advance(1_000),
    });
    await session.closeTask({
      outcome: "completed",
      stubLine: "Task 1: baseline protocol constraints established",
    });

    await session.startTask("Task 2 live verification");

    // --- Turn 1: Baseline (populates provider prompt cache) ---
    const p1 = await session.prepareRequest(header, [
      {
        kind: "text",
        text: "Acknowledge you see the Living Plan and Active Pins in under 12 words.",
      },
    ]);
    if (p1.status !== "ready")
      throw new Error(`Turn 1 blocked: ${p1.reason.kind}`);
    const turn1Fp = p1.projection.prefixFingerprint;
    const r1 = await send(p1.serialized);
    turns.push({
      turn: "1. Baseline (cache seed)",
      httpStatus: r1.status,
      prefixFingerprint: turn1Fp.slice(0, 12),
      prefixMatchedTurn1: true,
      inputTokens: r1.inputTokens,
      cacheReadTokens: r1.cacheReadTokens,
      cacheWriteTokens: r1.cacheWriteTokens,
      outputTokens: r1.outputTokens,
      replySnippet: r1.text.slice(0, 80),
    });

    await session.recordTurn({
      kind: "user_turn",
      turnId: asTurnId("t2-u1"),
      content: [
        {
          kind: "text",
          text: "Acknowledge you see the Living Plan and Active Pins in under 12 words.",
        },
      ],
      timestamp: clock.advance(1_000),
    });
    await session.recordResponse({
      kind: "assistant_turn",
      turnId: asTurnId("t2-a1"),
      content: [{ kind: "text", text: r1.text || "Acknowledged." }],
      timestamp: clock.advance(1_000),
    });

    // --- Turn 2: Real paired tool_exchange + mid-task in-place Pin (same Zone 1-3 prefix!) ---
    await session.recordTurn({
      kind: "tool_exchange",
      turnId: asTurnId("t2-tool"),
      assistantPreamble: [{ kind: "text", text: "Reading retry-policy.ts." }],
      toolUses: [
        {
          kind: "tool_use",
          toolCallId: asToolCallId("call_live_1"),
          name: "read_file",
          input: { path: "src/retry-policy.ts" },
        },
      ],
      toolResults: [
        {
          kind: "tool_result",
          toolCallId: asToolCallId("call_live_1"),
          content: `// retry-policy.ts\nexport const MAX_RETRIES = 3;\nexport const INITIAL_BACKOFF_MS = 250;\n${"// padding line for Stage-1 masking threshold\n".repeat(60)}`,
        },
      ],
      timestamp: clock.advance(1_000),
    });
    await session.pin({
      kind: "verbatim",
      content: "LIVE_PIN_MARKER (retry policy): All retries cap at 3 attempts.",
    });

    const p2 = await session.prepareRequest(header, [
      {
        kind: "text",
        text: "What does LIVE_PIN_MARKER specify? Answer in under 12 words.",
      },
    ]);
    if (p2.status !== "ready")
      throw new Error(`Turn 2 blocked: ${p2.reason.kind}`);
    const r2 = await send(p2.serialized);
    turns.push({
      turn: "2. Tool exchange + mid-task Pin",
      httpStatus: r2.status,
      prefixFingerprint: p2.projection.prefixFingerprint.slice(0, 12),
      prefixMatchedTurn1: p2.projection.prefixFingerprint === turn1Fp,
      inputTokens: r2.inputTokens,
      cacheReadTokens: r2.cacheReadTokens,
      cacheWriteTokens: r2.cacheWriteTokens,
      outputTokens: r2.outputTokens,
      replySnippet: r2.text.slice(0, 80),
    });

    await session.recordTurn({
      kind: "user_turn",
      turnId: asTurnId("t2-u2"),
      content: [
        {
          kind: "text",
          text: "What does LIVE_PIN_MARKER specify? Answer in under 12 words.",
        },
      ],
      timestamp: clock.advance(1_000),
    });
    await session.recordResponse({
      kind: "assistant_turn",
      turnId: asTurnId("t2-a2"),
      content: [
        { kind: "text", text: r2.text || "Retries cap at 3 attempts." },
      ],
      timestamp: clock.advance(1_000),
    });

    // --- Turn 3: Stage-1 batch masking + archive restore (STILL same Zone 1-3 prefix!) ---
    await session.compactWorkingMaterial({ runStage1: true, runStage2: false });
    await session.restore(makeArchiveRef(sessionId, task1Id));

    const p3 = await session.prepareRequest(header, [
      {
        kind: "text",
        text: "Confirm you received the restored Task 1 archive and masked tool placeholder in under 12 words.",
      },
    ]);
    if (p3.status !== "ready")
      throw new Error(`Turn 3 blocked: ${p3.reason.kind}`);
    const r3 = await send(p3.serialized);
    turns.push({
      turn: "3. Stage-1 mask + archive restore",
      httpStatus: r3.status,
      prefixFingerprint: p3.projection.prefixFingerprint.slice(0, 12),
      prefixMatchedTurn1: p3.projection.prefixFingerprint === turn1Fp,
      inputTokens: r3.inputTokens,
      cacheReadTokens: r3.cacheReadTokens,
      cacheWriteTokens: r3.cacheWriteTokens,
      outputTokens: r3.outputTokens,
      replySnippet: r3.text.slice(0, 80),
    });

    await session.recordTurn({
      kind: "user_turn",
      turnId: asTurnId("t2-u3"),
      content: [
        {
          kind: "text",
          text: "Confirm you received the restored Task 1 archive and masked tool placeholder in under 12 words.",
        },
      ],
      timestamp: clock.advance(1_000),
    });
    await session.recordResponse({
      kind: "assistant_turn",
      turnId: asTurnId("t2-a3"),
      content: [{ kind: "text", text: r3.text || "Confirmed." }],
      timestamp: clock.advance(1_000),
    });

    // --- Turn 4: Real LLM Stage-2 Compaction (STILL mid-task, STILL same Zone 1-3 prefix!) ---
    const stage2Res = await session.compactWorkingMaterial({
      runStage1: false,
      runStage2: true,
    });
    stage2SpansCompacted = stage2Res.stage2SpansCompacted;
    if (stage2SpansCompacted < 1) {
      throw new Error(
        `Expected Stage-2 LLM compaction to compact >= 1 span, got ${stage2SpansCompacted}`,
      );
    }

    const p4 = await session.prepareRequest(header, [
      {
        kind: "text",
        text: "After mid-task Stage-2 compaction, what does LIVE_PIN_MARKER specify? Answer in under 12 words.",
      },
    ]);
    if (p4.status !== "ready")
      throw new Error(`Turn 4 blocked: ${p4.reason.kind}`);
    if (p4.projection.prefixFingerprint !== turn1Fp) {
      throw new Error(
        "Stage-2 compaction unexpectedly mutated the Zone 1-3 prefixFingerprint!",
      );
    }
    const r4 = await send(p4.serialized);
    turns.push({
      turn: `4. Real LLM Stage-2 compact (${stage2SpansCompacted} span${stage2SpansCompacted === 1 ? "" : "s"})`,
      httpStatus: r4.status,
      prefixFingerprint: p4.projection.prefixFingerprint.slice(0, 12),
      prefixMatchedTurn1: p4.projection.prefixFingerprint === turn1Fp,
      inputTokens: r4.inputTokens,
      cacheReadTokens: r4.cacheReadTokens,
      cacheWriteTokens: r4.cacheWriteTokens,
      outputTokens: r4.outputTokens,
      replySnippet: r4.text.slice(0, 80),
    });
    if (!/\b(3|three)\b/i.test(r4.text)) {
      throw new Error(
        `Pin recall check failed after Stage-2 compaction: reply was "${r4.text}"`,
      );
    }

    // Add a second related retry-policy pin so Task 2 promotes two overlapping retry pins
    // into Zone 3, giving real LLM consolidatePins() clear related invariants to merge.
    await session.pin({
      kind: "verbatim",
      content:
        "LIVE_BACKOFF_MARKER (retry policy): Initial backoff is 250ms with exponential doubling across the 3 retry attempts.",
    });

    // --- Turn 5: closeTask boundary prune -> pins promote to Zone 3, Zone 4 resets ---
    await session.closeTask({
      outcome: "completed",
      stubLine: "Task 2: retry cap (3 attempts) and 250ms backoff pinned",
    });
    await session.startTask("Task 3 post-prune");

    const p5 = await session.prepareRequest(header, [
      {
        kind: "text",
        text: "After task-boundary pruning, what does LIVE_PIN_MARKER specify? Answer in under 12 words.",
      },
    ]);
    if (p5.status !== "ready")
      throw new Error(`Turn 5 blocked: ${p5.reason.kind}`);
    const r5 = await send(p5.serialized);
    turns.push({
      turn: "5. Post-closeTask (Zone 4 pruned)",
      httpStatus: r5.status,
      prefixFingerprint: p5.projection.prefixFingerprint.slice(0, 12),
      prefixMatchedTurn1: p5.projection.prefixFingerprint === turn1Fp,
      inputTokens: r5.inputTokens,
      cacheReadTokens: r5.cacheReadTokens,
      cacheWriteTokens: r5.cacheWriteTokens,
      outputTokens: r5.outputTokens,
      replySnippet: r5.text.slice(0, 80),
    });

    if (!/\b(3|three)\b/i.test(r5.text)) {
      throw new Error(
        `Promoted pin check failed on Turn 5: reply was "${r5.text}"`,
      );
    }

    // --- Turn 6: Real LLM consolidatePins over Zone 3 pins + task stubs ---
    const pinsBefore = session.inspect().consolidatedPins.length;
    const stubsBefore = session.inspect().activeStubs.length;
    const consolidated = await session.consolidatePins({
      includeStubs: true,
      approved: true,
    });
    if (
      !consolidated.committed ||
      (consolidated.mergedPinIds?.length ?? 0) < 1
    ) {
      throw new Error(
        "Real LLM consolidatePins() failed to commit merged pins.",
      );
    }
    const snapAfter = session.inspect();
    consolidationSummary = `pins ${pinsBefore}->${snapAfter.consolidatedPins.length}, stubs ${stubsBefore}->${snapAfter.activeStubs.length}`;

    const p6 = await session.prepareRequest(header, [
      {
        kind: "text",
        text: "After Zone 3 pin consolidation, state both the max retry attempts and initial backoff in ms in under 15 words.",
      },
    ]);
    if (p6.status !== "ready")
      throw new Error(`Turn 6 blocked: ${p6.reason.kind}`);
    const r6 = await send(p6.serialized);
    turns.push({
      turn: `6. Real LLM consolidatePins (${consolidationSummary})`,
      httpStatus: r6.status,
      prefixFingerprint: p6.projection.prefixFingerprint.slice(0, 12),
      prefixMatchedTurn1: p6.projection.prefixFingerprint === turn1Fp,
      inputTokens: r6.inputTokens,
      cacheReadTokens: r6.cacheReadTokens,
      cacheWriteTokens: r6.cacheWriteTokens,
      outputTokens: r6.outputTokens,
      replySnippet: r6.text.slice(0, 80),
    });

    if (
      !/\b(3|three)\b/i.test(r6.text) ||
      !/\b250(?:\s*ms)?\b/i.test(r6.text)
    ) {
      throw new Error(
        `Post-consolidation recall check failed on Turn 6 (expected 3 and 250): reply was "${r6.text}"`,
      );
    }

    return {
      adapter: label,
      modelId: adapter.modelId,
      stage2SpansCompacted,
      consolidationSummary,
      turns,
      passed: true,
    };
  } catch (err) {
    return {
      adapter: label,
      modelId: adapter.modelId,
      stage2SpansCompacted,
      consolidationSummary,
      turns,
      passed: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Beta that lets a request set how the API treats replayed thinking that fails its check. */
const THINKING_BINDING_BETA = "thinking-binding-controls-2026-08-01";

interface ThinkingReply {
  readonly status: number;
  readonly parsed: ParsedProviderResponse;
  readonly stopReason: string | undefined;
  /** `input_transformations` from the reply (an array whenever the beta header was sent). */
  readonly inputTransformations: readonly unknown[] | undefined;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
}

/**
 * Sends `req` with adaptive thinking and `prefix_mismatch_behavior: "error"`, so a thinking
 * block replayed after an edit of the history before it returns HTTP 400 instead of being
 * dropped or read silently.
 */
async function callAnthropicThinking(
  req: AnthropicMessagesRequest,
  apiKey: string,
  effort: AnthropicEffort,
  turnId: string,
): Promise<ThinkingReply> {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
      "anthropic-beta": THINKING_BINDING_BETA,
    },
    body: JSON.stringify({
      ...req,
      thinking: {
        type: "adaptive",
        block_binding: { prefix_mismatch_behavior: "error" },
      },
      output_config: { effort },
    }),
  });
  const body = (await res.json()) as AnthropicMessagesResponse & {
    readonly input_transformations?: readonly unknown[];
  };
  if (!res.ok) {
    throw new Error(`Anthropic HTTP ${res.status}: ${extractApiError(body)}`);
  }
  const parsed = parseAnthropicResponse(body, {
    turnId: asTurnId(turnId),
    timestamp: Date.now(),
  });
  return {
    status: res.status,
    parsed,
    stopReason: body.stop_reason ?? undefined,
    inputTransformations: body.input_transformations,
    cacheReadTokens: parsed.usage?.cacheReadTokens ?? 0,
    cacheWriteTokens: parsed.usage?.cacheWriteTokens ?? 0,
    outputTokens: parsed.usage?.outputTokens ?? 0,
  };
}

/** How many integers in 1..`limit` are divisible by `a` or by `b` but not by both. */
function eitherNotBothCount(limit: number, a: number, b: number): number {
  let count = 0;
  for (let i = 1; i <= limit; i += 1) {
    if ((i % a === 0) !== (i % b === 0)) count += 1;
  }
  return count;
}

/** One tool round as the request carries it: its first tool_use id, and whether its thinking went back. */
interface WireToolRound {
  readonly id: string;
  readonly withThinking: boolean;
}

function wireToolRounds(req: AnthropicMessagesRequest): WireToolRound[] {
  const rounds: WireToolRound[] = [];
  for (const message of req.messages) {
    if (message.role !== "assistant") continue;
    const firstUse = message.content.find((b) => b.type === "tool_use");
    if (firstUse === undefined || firstUse.type !== "tool_use") continue;
    rounds.push({
      id: firstUse.id,
      withThinking: message.content.some(
        (b) => b.type === "thinking" || b.type === "redacted_thinking",
      ),
    });
  }
  return rounds;
}

interface ThinkingStep {
  readonly step: string;
  readonly httpStatus: number;
  readonly stopReason: string;
  /** Tool rounds in the request / those sent with their thinking. */
  readonly toolRounds: number;
  readonly roundsWithThinking: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly inputTransformations: number;
}

/**
 * Anthropic with adaptive thinking over several tool rounds, a Stage-1 mask and a real
 * Stage-2 compaction. Checks every request: HTTP 200 under `prefix_mismatch_behavior:
 * "error"` (so the API rejects any thinking replayed after an edit) with no
 * `input_transformations`, and no round sent with thinking its reply did not have. On a
 * request that only appends to the previous one, the replayed thinking runs on unbroken:
 * every round replayed before is replayed again, each new round whose reply thought is
 * added, and cache reads grow. After each edit the replayed thinking must drop, then
 * build up again; before the first edit it must reach two rounds or more.
 */
async function runAnthropicThinkingScenario(params: {
  readonly apiKey: string;
  readonly modelId: string;
  readonly summarizerModelId: string;
  readonly effort: AnthropicEffort;
}): Promise<AdapterLiveReport> {
  const label = `Anthropic Messages, adaptive thinking (effort ${params.effort})`;
  const adapter = new AnthropicMessagesAdapter({
    modelId: params.modelId,
    maxTokens: 8_192,
  });
  const steps: ThinkingStep[] = [];
  let stage2SpansCompacted = 0;
  try {
    const clock = new ManualClock(1_000);
    const sessionId = asSessionId("live-anthropic-thinking");
    const header: HarnessHeader = {
      ...buildSubstantialHeader(),
      // The run id makes every run's prefix new, so a rerun within the cache lifetime
      // starts cold and the cache-growth checks measure this run alone.
      systemPrompt: `You are an engineering assistant verifying cairn context projections. Each question describes which file to read without naming it: work out the file first, then call read_file exactly once on it; after the result arrives, answer in one short sentence using what the file says. (Verification run ${crypto.randomUUID()}.)`,
    };
    const session = await ContextSession.open({
      sessionId,
      store: new InMemorySessionStore(),
      provider: adapter,
      summarizer: createAnthropicSummarizer({
        apiKey: params.apiKey,
        modelId: params.summarizerModelId,
      }),
      clock,
      idGenerator: createSequentialIdGenerator(),
      budget: {
        ...DEFAULT_BUDGET_CONFIG,
        maskRecencyTurns: 1,
        minMaskTargetTokens: 200,
        minReclaimTokens: 400,
        compactionKeepRecentTurns: 2,
      },
    });
    // Zones 2–3 large enough to clear every model's prompt-cache minimum.
    await session.updatePlan(buildSubstantialPlan(), "Live verification plan");
    await session.pin({
      kind: "verbatim",
      content: buildSubstantialPinBlock(),
    });
    await session.closeTask({
      outcome: "completed",
      stubLine: "Task 1: baseline protocol constraints established",
    });
    await session.startTask("Thinking replay across tool rounds");

    /** First tool_use ids of tool rounds whose reply carried thinking. */
    const thought = new Set<string>();
    let previous:
      | {
          readonly ids: ReadonlySet<string>;
          readonly replayed: ReadonlySet<string>;
          readonly cacheRead: number;
        }
      | undefined;
    let editedSincePrevious = false;
    let calls = 0;
    /** Most rounds replayed in one request since the last edit, and whether it grew. */
    let peakSinceEdit = 0;
    let grewSinceEdit = false;

    const send = async (step: string): Promise<ThinkingReply> => {
      const prepared = await session.prepareRequest(header, undefined, {
        autoCompact: false,
      });
      if (prepared.status !== "ready") {
        throw new Error(`${step}: request blocked (${prepared.reason.kind})`);
      }
      return sendPrepared(step, prepared.serialized);
    };

    const sendPrepared = async (
      step: string,
      wire: AnthropicMessagesRequest,
    ): Promise<ThinkingReply> => {
      calls += 1;
      const reply = await callAnthropicThinking(
        wire,
        params.apiKey,
        params.effort,
        `th-reply-${calls}`,
      );
      const rounds = wireToolRounds(wire);
      const replayed = new Set(
        rounds.filter((r) => r.withThinking).map((r) => r.id),
      );
      steps.push({
        step,
        httpStatus: reply.status,
        stopReason: reply.stopReason ?? "?",
        toolRounds: rounds.length,
        roundsWithThinking: replayed.size,
        cacheReadTokens: reply.cacheReadTokens,
        cacheWriteTokens: reply.cacheWriteTokens,
        outputTokens: reply.outputTokens,
        inputTransformations: reply.inputTransformations?.length ?? -1,
      });

      if (reply.inputTransformations === undefined) {
        throw new Error(
          `${step}: reply has no input_transformations (beta header not honoured?)`,
        );
      }
      if (reply.inputTransformations.length > 0) {
        throw new Error(
          `${step}: input_transformations ${JSON.stringify(reply.inputTransformations)}`,
        );
      }
      for (const id of replayed) {
        if (!thought.has(id)) {
          throw new Error(
            `${step}: round ${id} sent with thinking its reply never had`,
          );
        }
      }
      if (previous !== undefined && !editedSincePrevious) {
        const expected = new Set(previous.replayed);
        for (const r of rounds) {
          if (!previous.ids.has(r.id) && thought.has(r.id)) expected.add(r.id);
        }
        const same =
          expected.size === replayed.size &&
          [...expected].every((id) => replayed.has(id));
        if (!same) {
          throw new Error(
            `${step}: append-only request replayed [${[...replayed].join(", ")}], expected [${[...expected].join(", ")}]`,
          );
        }
        if (reply.cacheReadTokens <= previous.cacheRead) {
          throw new Error(
            `${step}: cache reads did not grow (${previous.cacheRead} -> ${reply.cacheReadTokens})`,
          );
        }
        if (replayed.size > peakSinceEdit) grewSinceEdit = true;
      }
      if (
        editedSincePrevious &&
        previous !== undefined &&
        previous.replayed.size > 0
      ) {
        if (replayed.size >= previous.replayed.size) {
          throw new Error(
            `${step}: thinking was not dropped after the edit (${previous.replayed.size} -> ${replayed.size} rounds)`,
          );
        }
      }
      peakSinceEdit = Math.max(peakSinceEdit, replayed.size);
      previous = {
        ids: new Set(rounds.map((r) => r.id)),
        replayed,
        cacheRead: reply.cacheReadTokens,
      };
      editedSincePrevious = false;
      if (reply.stopReason === "max_tokens" || reply.stopReason === "refusal") {
        throw new Error(`${step}: stop reason ${reply.stopReason}`);
      }
      return reply;
    };

    const toolRound = async (n: number): Promise<void> => {
      // The file is named only by a counting puzzle, so the model has to reason before
      // its read_file call: that call's reply is where the scenario looks for thinking.
      const range = 100 * n + 17;
      const k = eitherNotBothCount(range, 3, 7);
      const question = `Read src/limits-K.ts, where K is how many integers from 1 to ${range} are divisible by 3 or by 7 but not by both. Then tell me LIMIT_K multiplied by K.`;
      // The question is recorded before it is sent, so the next request only appends.
      await session.recordTurn({
        kind: "user_turn",
        turnId: asTurnId(`th-u${n}`),
        content: [{ kind: "text", text: question }],
        timestamp: clock.advance(1_000),
      });
      let reply = await send(`round ${n}: question`);
      if (reply.parsed.toolUses.length === 0) {
        throw new Error(
          `round ${n}: expected a read_file call, got "${reply.parsed.textBlocks.map((b) => b.text).join(" ")}"`,
        );
      }
      for (let call = 1; reply.parsed.toolUses.length > 0; call += 1) {
        if (call > 3) throw new Error(`round ${n}: more than 3 tool calls`);
        const firstUse = reply.parsed.toolUses[0];
        if (firstUse?.providerMetadata?.anthropicThinking !== undefined) {
          thought.add(firstUse.toolCallId);
        }
        const exchange = reply.parsed.toToolExchange(
          reply.parsed.toolUses.map((use) => ({
            kind: "tool_result" as const,
            toolCallId: use.toolCallId,
            content: `// src/limits-${k}.ts\nexport const LIMIT_${k} = ${n * 7};\n${"// padding line so Stage-1 masking has output to reclaim\n".repeat(60)}`,
          })),
        );
        await session.recordResponse(exchange);
        clock.advance(1_000);
        reply = await send(`round ${n}: after tool result ${call}`);
      }
      const answer = reply.parsed.assistantTurn ?? {
        kind: "assistant_turn" as const,
        turnId: asTurnId(`th-a${n}`),
        content: [{ kind: "text" as const, text: "Done." }],
        timestamp: clock.now(),
      };
      await session.recordResponse(answer);
      clock.advance(1_000);
    };

    const requireGrowth = (phase: string): void => {
      if (!grewSinceEdit) {
        throw new Error(
          `${phase}: replayed thinking never grew across append-only requests (did the model think? rounds that thought: ${thought.size})`,
        );
      }
      peakSinceEdit = 0;
      grewSinceEdit = false;
    };

    for (const n of [1, 2, 3]) await toolRound(n);
    if (peakSinceEdit < 2) {
      throw new Error(
        `rounds 1-3: at most ${peakSinceEdit} round(s) went back with thinking in one request; need 2 or more (rounds that thought: ${thought.size})`,
      );
    }
    requireGrowth("rounds 1-3");

    const masked = await session.compactWorkingMaterial({
      runStage1: true,
      runStage2: false,
    });
    if (masked.stage1MaskedCount < 1) {
      throw new Error("Stage-1 masking masked nothing");
    }
    editedSincePrevious = true;
    for (const n of [4, 5]) await toolRound(n);
    requireGrowth(`after Stage-1 mask (${masked.stage1MaskedCount} outputs)`);

    const compacted = await session.compactWorkingMaterial({
      runStage1: false,
      runStage2: true,
    });
    stage2SpansCompacted = compacted.stage2SpansCompacted;
    if (stage2SpansCompacted < 1) {
      throw new Error("Stage-2 compaction compacted nothing");
    }
    editedSincePrevious = true;
    for (const n of [6, 7]) await toolRound(n);
    requireGrowth(`after Stage-2 compaction (${stage2SpansCompacted} spans)`);

    return {
      adapter: label,
      modelId: adapter.modelId,
      stage2SpansCompacted,
      consolidationSummary: "not run",
      turns: [],
      thinkingSteps: steps,
      passed: true,
    };
  } catch (err) {
    return {
      adapter: label,
      modelId: adapter.modelId,
      stage2SpansCompacted,
      consolidationSummary: "not run",
      turns: [],
      thinkingSteps: steps,
      passed: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** One Responses request's reply, with its parsed turn. */
interface ResponsesReasoningReply {
  readonly status: number;
  readonly parsed: ParsedProviderResponse;
  readonly stopReason?: string;
  readonly cacheReadTokens: number;
  readonly outputTokens: number;
}

async function callOpenAIResponsesReasoning(
  req: OpenAIResponsesRequest,
  apiKey: string,
  turnId: string,
): Promise<ResponsesReasoningReply> {
  const res = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      ...req,
      reasoning: { effort: openaiReasoningEffort },
    }),
  });
  const body = (await res.json()) as OpenAIResponsesResponse;
  if (!res.ok) {
    throw new Error(
      `OpenAI Responses HTTP ${res.status}: ${extractApiError(body)}`,
    );
  }
  const parsed = parseOpenAIResponsesResponse(body, {
    turnId: asTurnId(turnId),
    timestamp: Date.now(),
  });
  return {
    status: res.status,
    parsed,
    ...(body.status != null ? { stopReason: body.status } : {}),
    cacheReadTokens: parsed.usage?.cacheReadTokens ?? 0,
    outputTokens: parsed.usage?.outputTokens ?? 0,
  };
}

/**
 * Each function-call round of a Responses request: its first call id, and whether
 * reasoning went back with it (a reasoning item since the last user or tool-output item,
 * before or after the round's text preamble).
 */
function responsesToolRounds(req: OpenAIResponsesRequest): WireToolRound[] {
  const rounds: WireToolRound[] = [];
  let reasoning = false;
  let previousWasCall = false;
  for (const item of req.input) {
    if (item.type === "reasoning") {
      reasoning = true;
    } else if (item.type === "function_call") {
      if (!previousWasCall) {
        rounds.push({ id: item.call_id, withThinking: reasoning });
      }
      previousWasCall = true;
      continue;
    } else if (item.type !== "message" || item.role !== "assistant") {
      reasoning = false;
    }
    previousWasCall = false;
  }
  return rounds;
}

/**
 * OpenAI Responses with a reasoning model over several function-call rounds and a Stage-1
 * mask (review 2026-12-24 R3-04). The model is asked to say one sentence before each call,
 * so rounds carry a text preamble and their reasoning must go back around it in the
 * reply's order; at least one reply must have had one. Checks every request: HTTP 200 and
 * a reply that is not `incomplete`; no round sent with reasoning its reply did not have; on a request that
 * only appends to the previous one, every round replayed before is replayed again and
 * each new round whose reply reasoned is added; after the mask (an edit) the replayed
 * rounds drop, and before it they reach two rounds or more.
 */
async function runOpenAIResponsesReasoningScenario(params: {
  readonly apiKey: string;
  readonly modelId: string;
}): Promise<AdapterLiveReport> {
  const label = "OpenAI Responses, reasoning items";
  const adapter = new OpenAIResponsesAdapter({
    modelId: params.modelId,
    maxOutputTokens: 4_096,
  });
  const steps: ThinkingStep[] = [];
  try {
    const clock = new ManualClock(1_000);
    const header: HarnessHeader = {
      ...buildSubstantialHeader(),
      systemPrompt: `You are an engineering assistant verifying cairn context projections. Each question describes which file to read without naming it: work out the file first, then say in one short sentence which file you will read, then call read_file exactly once on it; after the result arrives, answer in one short sentence using what the file says. (Verification run ${crypto.randomUUID()}.)`,
    };
    let preambles = 0;
    const session = await ContextSession.open({
      sessionId: asSessionId("live-openai-responses-reasoning"),
      store: new InMemorySessionStore(),
      provider: adapter,
      summarizer: createOpenAIResponsesSummarizer({
        apiKey: params.apiKey,
        modelId: params.modelId,
      }),
      clock,
      idGenerator: createSequentialIdGenerator(),
      budget: {
        ...DEFAULT_BUDGET_CONFIG,
        maskRecencyTurns: 1,
        minMaskTargetTokens: 200,
        minReclaimTokens: 400,
      },
    });
    await session.updatePlan(buildSubstantialPlan(), "Live verification plan");

    const reasoned = new Set<string>();
    let previous:
      | {
          readonly ids: ReadonlySet<string>;
          readonly replayed: ReadonlySet<string>;
        }
      | undefined;
    let editedSincePrevious = false;
    let calls = 0;
    let peakBeforeEdit = 0;

    const send = async (step: string): Promise<ResponsesReasoningReply> => {
      const prepared = await session.prepareRequest(header, undefined, {
        autoCompact: false,
      });
      if (prepared.status !== "ready") {
        throw new Error(`${step}: request blocked (${prepared.reason.kind})`);
      }
      const wire = prepared.serialized;
      calls += 1;
      const reply = await callOpenAIResponsesReasoning(
        wire,
        params.apiKey,
        `rr-reply-${calls}`,
      );
      const rounds = responsesToolRounds(wire);
      const replayed = new Set(
        rounds.filter((r) => r.withThinking).map((r) => r.id),
      );
      steps.push({
        step,
        httpStatus: reply.status,
        stopReason: reply.stopReason ?? "?",
        toolRounds: rounds.length,
        roundsWithThinking: replayed.size,
        cacheReadTokens: reply.cacheReadTokens,
        cacheWriteTokens: 0,
        outputTokens: reply.outputTokens,
        inputTransformations: -1,
      });
      if (reply.stopReason === "incomplete") {
        throw new Error(`${step}: reply incomplete (raise max_output_tokens)`);
      }
      for (const id of replayed) {
        if (!reasoned.has(id)) {
          throw new Error(
            `${step}: round ${id} sent with reasoning its reply never had`,
          );
        }
      }
      if (previous !== undefined && !editedSincePrevious) {
        const expected = new Set(previous.replayed);
        for (const r of rounds) {
          if (!previous.ids.has(r.id) && reasoned.has(r.id)) expected.add(r.id);
        }
        const same =
          expected.size === replayed.size &&
          [...expected].every((id) => replayed.has(id));
        if (!same) {
          throw new Error(
            `${step}: append-only request replayed [${[...replayed].join(", ")}], expected [${[...expected].join(", ")}]`,
          );
        }
      }
      if (
        editedSincePrevious &&
        previous !== undefined &&
        previous.replayed.size > 0 &&
        replayed.size >= previous.replayed.size
      ) {
        throw new Error(
          `${step}: reasoning was not dropped after the edit (${previous.replayed.size} -> ${replayed.size} rounds)`,
        );
      }
      previous = { ids: new Set(rounds.map((r) => r.id)), replayed };
      editedSincePrevious = false;
      return reply;
    };

    const toolRound = async (n: number): Promise<void> => {
      const range = 100 * n + 17;
      const k = eitherNotBothCount(range, 3, 7);
      await session.recordTurn({
        kind: "user_turn",
        turnId: asTurnId(`rr-u${n}`),
        content: [
          {
            kind: "text",
            text: `Read src/limits-K.ts, where K is how many integers from 1 to ${range} are divisible by 3 or by 7 but not by both. Then tell me LIMIT_K multiplied by K.`,
          },
        ],
        timestamp: clock.advance(1_000),
      });
      let reply = await send(`round ${n}: question`);
      if (reply.parsed.toolUses.length === 0) {
        throw new Error(`round ${n}: expected a read_file call`);
      }
      for (let call = 1; reply.parsed.toolUses.length > 0; call += 1) {
        if (call > 3) throw new Error(`round ${n}: more than 3 tool calls`);
        const firstUse = reply.parsed.toolUses[0];
        if (firstUse?.providerMetadata?.openaiReasoning !== undefined) {
          reasoned.add(firstUse.toolCallId);
        }
        if (reply.parsed.textBlocks.length > 0) preambles += 1;
        await session.recordResponse(
          reply.parsed.toToolExchange(
            reply.parsed.toolUses.map((use) => ({
              kind: "tool_result" as const,
              toolCallId: use.toolCallId,
              content: `// src/limits-${k}.ts\nexport const LIMIT_${k} = ${n * 7};\n${"// padding line so Stage-1 masking has output to reclaim\n".repeat(60)}`,
            })),
          ),
        );
        clock.advance(1_000);
        reply = await send(`round ${n}: after tool result ${call}`);
      }
      await session.recordResponse(
        reply.parsed.assistantTurn ?? {
          kind: "assistant_turn" as const,
          turnId: asTurnId(`rr-a${n}`),
          content: [{ kind: "text" as const, text: "Done." }],
          timestamp: clock.now(),
        },
      );
      clock.advance(1_000);
      peakBeforeEdit = Math.max(peakBeforeEdit, previous?.replayed.size ?? 0);
    };

    for (const n of [1, 2, 3]) await toolRound(n);
    if (peakBeforeEdit < 2) {
      throw new Error(
        `rounds 1-3: at most ${peakBeforeEdit} round(s) went back with reasoning in one request; need 2 or more (rounds that reasoned: ${reasoned.size})`,
      );
    }
    const masked = await session.compactWorkingMaterial({
      runStage1: true,
      runStage2: false,
    });
    if (masked.stage1MaskedCount < 1) {
      throw new Error("Stage-1 masking masked nothing");
    }
    editedSincePrevious = true;
    for (const n of [4, 5]) await toolRound(n);
    if (preambles < 1) {
      throw new Error(
        "no reply carried a text preamble with its call, so reasoning around a preamble was never replayed",
      );
    }

    return {
      adapter: label,
      modelId: adapter.modelId,
      stage2SpansCompacted: 0,
      consolidationSummary: "not run",
      turns: [],
      thinkingSteps: steps,
      passed: true,
    };
  } catch (err) {
    return {
      adapter: label,
      modelId: adapter.modelId,
      stage2SpansCompacted: 0,
      consolidationSummary: "not run",
      turns: [],
      thinkingSteps: steps,
      passed: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

const selectedScenarios = new Set(
  (process.env.CAIRN_LIVE_SCENARIOS ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name.length > 0),
);
const runs = (scenario: string): boolean =>
  selectedScenarios.size === 0 || selectedScenarios.has(scenario);

const reports: AdapterLiveReport[] = [];

const anthropicKey = process.env.ANTHROPIC_API_KEY;
if (anthropicKey && runs("anthropic")) {
  const model = process.env.CAIRN_ANTHROPIC_MODEL ?? "claude-sonnet-5-5";
  reports.push(
    await runLiveScenario({
      label: "Anthropic Messages",
      adapter: new AnthropicMessagesAdapter({ modelId: model, maxTokens: 256 }),
      summarizer: createAnthropicSummarizer({
        apiKey: anthropicKey,
        modelId: model,
      }),
      send: (wire) => callAnthropic(wire, anthropicKey),
    }),
  );
}
if (anthropicKey && runs("anthropic-thinking")) {
  reports.push(
    await runAnthropicThinkingScenario({
      apiKey: anthropicKey,
      modelId:
        process.env.CAIRN_ANTHROPIC_THINKING_MODEL ?? "claude-sonnet-5-6",
      summarizerModelId:
        process.env.CAIRN_ANTHROPIC_SUMMARIZER_MODEL ?? "claude-haiku-5-5",
      effort: thinkingEffort,
    }),
  );
}

const openaiKey = process.env.OPENAI_API_KEY;
const openaiModel = process.env.CAIRN_OPENAI_MODEL ?? "gpt-4o-mini";
if (openaiKey && runs("openai-responses")) {
  const model = openaiModel;
  reports.push(
    await runLiveScenario({
      label: "OpenAI Responses",
      adapter: new OpenAIResponsesAdapter({
        modelId: model,
        maxOutputTokens: 96,
        promptCacheKey: "cairn-live-responses-v2",
      }),
      summarizer: createOpenAIResponsesSummarizer({
        apiKey: openaiKey,
        modelId: model,
      }),
      send: (wire) => callOpenAIResponses(wire, openaiKey),
    }),
  );
}
if (openaiKey && runs("openai-responses-reasoning")) {
  reports.push(
    await runOpenAIResponsesReasoningScenario({
      apiKey: openaiKey,
      modelId: process.env.CAIRN_OPENAI_REASONING_MODEL ?? "gpt-5.4-mini",
    }),
  );
}
if (openaiKey && runs("openai-chat")) {
  const model = openaiModel;
  reports.push(
    await runLiveScenario({
      label: "OpenAI Chat Completions",
      adapter: new OpenAIChatCompletionsAdapter({
        modelId: model,
        maxTokens: 96,
      }),
      summarizer: createOpenAIChatSummarizer({
        apiKey: openaiKey,
        modelId: model,
      }),
      send: (wire) => callOpenAIChat(wire, openaiKey),
    }),
  );
}
if (openaiKey && runs("openai-chat-reasoning")) {
  // A reasoning model: it accepts only max_completion_tokens, and its reasoning counts
  // against that budget, so the budget is large and a reply cut off by it fails the run.
  const model = process.env.CAIRN_OPENAI_REASONING_MODEL ?? "gpt-5.4-mini";
  reports.push(
    await runLiveScenario({
      label: "OpenAI Chat Completions (reasoning model)",
      adapter: new OpenAIChatCompletionsAdapter({
        modelId: model,
        maxTokens: 4_096,
      }),
      summarizer: createOpenAIChatSummarizer({
        apiKey: openaiKey,
        modelId: model,
      }),
      send: async (wire) => {
        if (wire.max_completion_tokens === undefined || "max_tokens" in wire) {
          throw new Error(
            "Reasoning request must carry max_completion_tokens and no max_tokens",
          );
        }
        const reply = await callOpenAIChat(wire, openaiKey);
        if (reply.stopReason === "length") {
          throw new Error(
            "Reasoning reply was cut off at max_completion_tokens (finish_reason length)",
          );
        }
        return reply;
      },
    }),
  );
}

const geminiKey = process.env.GEMINI_API_KEY;
if (geminiKey && runs("gemini")) {
  const model = process.env.CAIRN_GEMINI_MODEL ?? "gemini-3.5-flash-lite";
  reports.push(
    await runLiveScenario({
      label: "Gemini GenerateContent",
      adapter: new GeminiGenerateContentAdapter({
        modelId: model,
        maxOutputTokens: 96,
      }),
      summarizer: createGeminiSummarizer({
        apiKey: geminiKey,
        modelId: model,
      }),
      send: (wire) => callGemini(wire, geminiKey),
    }),
  );
}

if (reports.length === 0) {
  console.error(
    "No scenario ran: no provider API keys found in environment (ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY), or CAIRN_LIVE_SCENARIOS selected none whose key is set.",
  );
  process.exit(1);
}

console.log("# cairn Live Provider Verification Results\n");
for (const report of reports) {
  console.log(
    `## ${report.adapter} (\`${report.modelId}\`) — ${report.passed ? "PASS" : "FAIL"}`,
  );
  console.log(
    `- Stage-2 LLM compaction: ${report.stage2SpansCompacted} span(s) | Zone 3 LLM consolidation: ${report.consolidationSummary}`,
  );
  if (report.error !== undefined) {
    console.log(`Error: ${report.error}`);
  }
  if (report.thinkingSteps !== undefined) {
    console.log(
      "\n| Request | HTTP | Stop | Tool rounds | With thinking | Cache Read | Cache Write | Output Tok | input_transformations |",
    );
    console.log("|---|---:|---|---:|---:|---:|---:|---:|---:|");
    for (const t of report.thinkingSteps) {
      console.log(
        `| ${t.step} | ${t.httpStatus} | ${t.stopReason} | ${t.toolRounds} | ${t.roundsWithThinking} | ${t.cacheReadTokens} | ${t.cacheWriteTokens} | ${t.outputTokens} | ${t.inputTransformations} |`,
      );
    }
    console.log("");
    continue;
  }
  console.log(
    "\n| Turn | HTTP | Prefix FP | Same Prefix? | Input Tok | Cache Read | Cache Write | Output Tok | Reply |",
  );
  console.log("|---|---:|---|---:|---:|---:|---:|---:|---|");
  for (const t of report.turns) {
    console.log(
      `| ${t.turn} | ${t.httpStatus} | \`${t.prefixFingerprint}\` | ${t.prefixMatchedTurn1 ? "yes" : "no (expected on closeTask/consolidate)"} | ${t.inputTokens} | ${t.cacheReadTokens} | ${t.cacheWriteTokens} | ${t.outputTokens} | ${t.replySnippet.replaceAll("|", "\\|")} |`,
    );
  }
  console.log("");
}

if (reports.some((r) => !r.passed)) {
  process.exit(1);
}
