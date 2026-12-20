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
  type ProviderAdapter,
  type SummarizationPort,
} from "../src/core/index.js";

if (process.env.CAIRN_LIVE_TEST !== "1") {
  console.error(
    "Refusing to run live provider tests without CAIRN_LIVE_TEST=1.",
  );
  process.exit(1);
}

interface ProviderReply {
  readonly status: number;
  readonly text: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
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

const reports: AdapterLiveReport[] = [];

const anthropicKey = process.env.ANTHROPIC_API_KEY;
if (anthropicKey) {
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

const openaiKey = process.env.OPENAI_API_KEY;
if (openaiKey) {
  const model = process.env.CAIRN_OPENAI_MODEL ?? "gpt-4o-mini";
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

const geminiKey = process.env.GEMINI_API_KEY;
if (geminiKey) {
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
    "No provider API keys found in environment (ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY).",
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
