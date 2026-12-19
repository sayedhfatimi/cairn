import {
  AnthropicMessagesAdapter,
  type AnthropicMessagesRequest,
} from "../src/adapters/anthropic/index.js";
import {
  GeminiGenerateContentAdapter,
  type GeminiGenerateContentRequest,
} from "../src/adapters/gemini/index.js";
import {
  DeterministicSummarizer,
  InMemorySessionStore,
  ManualClock,
} from "../src/adapters/memory/index.js";
import {
  OpenAIResponsesAdapter,
  type OpenAIResponsesRequest,
} from "../src/adapters/openai/index.js";
import {
  OpenAIChatCompletionsAdapter,
  type OpenAIChatCompletionsRequest,
} from "../src/adapters/openai-chat/index.js";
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
    "Objective: Verify multi-task continuity, KV prompt-cache prefix stability, tool-call structural integrity, and task-boundary pruning across real provider APIs.",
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
  const body = (await res.json()) as {
    content?: readonly { type: string; text?: string }[];
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cache_read_input_tokens?: number;
      cache_creation_input_tokens?: number;
    };
    error?: { message?: string };
  };
  if (!res.ok) {
    throw new Error(
      `Anthropic HTTP ${res.status}: ${body.error?.message ?? JSON.stringify(body)}`,
    );
  }
  const text = (body.content ?? [])
    .filter((b) => b.type === "text")
    .map((b) => b.text ?? "")
    .join(" ")
    .trim();
  return {
    status: res.status,
    text,
    inputTokens: body.usage?.input_tokens ?? 0,
    outputTokens: body.usage?.output_tokens ?? 0,
    cacheReadTokens: body.usage?.cache_read_input_tokens ?? 0,
    cacheWriteTokens: body.usage?.cache_creation_input_tokens ?? 0,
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
  const body = (await res.json()) as {
    output_text?: string;
    output?: readonly {
      type?: string;
      content?: readonly { type?: string; text?: string }[];
    }[];
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      input_tokens_details?: { cached_tokens?: number };
    };
    error?: { message?: string };
  };
  if (!res.ok) {
    throw new Error(
      `OpenAI Responses HTTP ${res.status}: ${body.error?.message ?? JSON.stringify(body)}`,
    );
  }
  const text =
    body.output_text ??
    (body.output ?? [])
      .flatMap((o) => o.content ?? [])
      .map((c) => c.text ?? "")
      .join(" ")
      .trim();
  return {
    status: res.status,
    text,
    inputTokens: body.usage?.input_tokens ?? 0,
    outputTokens: body.usage?.output_tokens ?? 0,
    cacheReadTokens: body.usage?.input_tokens_details?.cached_tokens ?? 0,
    cacheWriteTokens: 0,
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
  const body = (await res.json()) as {
    choices?: readonly { message?: { content?: string | null } }[];
    usage?: {
      prompt_tokens?: number;
      completion_tokens?: number;
      prompt_tokens_details?: { cached_tokens?: number };
    };
    error?: { message?: string };
  };
  if (!res.ok) {
    throw new Error(
      `OpenAI Chat HTTP ${res.status}: ${body.error?.message ?? JSON.stringify(body)}`,
    );
  }
  const text = (body.choices?.[0]?.message?.content ?? "").trim();
  return {
    status: res.status,
    text,
    inputTokens: body.usage?.prompt_tokens ?? 0,
    outputTokens: body.usage?.completion_tokens ?? 0,
    cacheReadTokens: body.usage?.prompt_tokens_details?.cached_tokens ?? 0,
    cacheWriteTokens: 0,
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
  const body = (await res.json()) as {
    candidates?: readonly {
      content?: { parts?: readonly { text?: string }[] };
    }[];
    usageMetadata?: {
      promptTokenCount?: number;
      candidatesTokenCount?: number;
      cachedContentTokenCount?: number;
    };
    error?: { message?: string };
  };
  if (!res.ok) {
    throw new Error(
      `Gemini HTTP ${res.status}: ${body.error?.message ?? JSON.stringify(body)}`,
    );
  }
  const text = (body.candidates?.[0]?.content?.parts ?? [])
    .map((p) => p.text ?? "")
    .join(" ")
    .trim();
  return {
    status: res.status,
    text,
    inputTokens: body.usageMetadata?.promptTokenCount ?? 0,
    outputTokens: body.usageMetadata?.candidatesTokenCount ?? 0,
    cacheReadTokens: body.usageMetadata?.cachedContentTokenCount ?? 0,
    cacheWriteTokens: 0,
  };
}

async function runLiveScenario<TWire>(params: {
  readonly label: string;
  readonly adapter: ProviderAdapter<TWire>;
  readonly send: (wire: TWire) => Promise<ProviderReply>;
}): Promise<AdapterLiveReport> {
  const { label, adapter, send } = params;
  const turns: TurnMeasurement[] = [];

  try {
    const store = new InMemorySessionStore();
    const clock = new ManualClock(1_000);
    const sessionId = asSessionId(`live-${adapter.id}`);
    const header = buildSubstantialHeader();

    const session = await ContextSession.open({
      sessionId,
      store,
      provider: adapter,
      summarizer: new DeterministicSummarizer(),
      clock,
      idGenerator: createSequentialIdGenerator(),
      budget: {
        ...DEFAULT_BUDGET_CONFIG,
        maskRecencyTurns: 1,
        minMaskTargetTokens: 200,
        minReclaimTokens: 400,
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
          content: `// retry-policy.ts\nexport const MAX_RETRIES = 3;\n${"// padding line for Stage-1 masking threshold\n".repeat(60)}`,
        },
      ],
      timestamp: clock.advance(1_000),
    });
    await session.pin({
      kind: "verbatim",
      content: "LIVE_PIN_MARKER: All retries cap at 3 attempts.",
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

    // --- Turn 4: closeTask boundary prune -> LIVE_PIN_MARKER promotes to Zone 3, Zone 4 resets ---
    await session.closeTask({
      outcome: "completed",
      stubLine: "Task 2: retry policy inspected and pinned",
    });
    await session.startTask("Task 3 post-prune");

    const p4 = await session.prepareRequest(header, [
      {
        kind: "text",
        text: "After task-boundary pruning, what does LIVE_PIN_MARKER specify? Answer in under 12 words.",
      },
    ]);
    if (p4.status !== "ready")
      throw new Error(`Turn 4 blocked: ${p4.reason.kind}`);
    const r4 = await send(p4.serialized);
    turns.push({
      turn: "4. Post-closeTask (Zone 4 pruned)",
      httpStatus: r4.status,
      prefixFingerprint: p4.projection.prefixFingerprint.slice(0, 12),
      prefixMatchedTurn1: p4.projection.prefixFingerprint === turn1Fp,
      inputTokens: r4.inputTokens,
      cacheReadTokens: r4.cacheReadTokens,
      cacheWriteTokens: r4.cacheWriteTokens,
      outputTokens: r4.outputTokens,
      replySnippet: r4.text.slice(0, 80),
    });

    const pinSurvived = /\b(3|three)\b/i.test(r4.text);
    if (!pinSurvived) {
      throw new Error(
        `Promoted pin check failed on Turn 4: reply was "${r4.text}"`,
      );
    }

    return {
      adapter: label,
      modelId: adapter.modelId,
      turns,
      passed: true,
    };
  } catch (err) {
    return {
      adapter: label,
      modelId: adapter.modelId,
      turns,
      passed: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

const reports: AdapterLiveReport[] = [];

const anthropicKey = process.env.ANTHROPIC_API_KEY;
if (anthropicKey) {
  const model = process.env.CAIRN_ANTHROPIC_MODEL ?? "claude-sonnet-4-6";
  reports.push(
    await runLiveScenario({
      label: "Anthropic Messages",
      adapter: new AnthropicMessagesAdapter({ modelId: model, maxTokens: 96 }),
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
        promptCacheKey: "cairn-live-responses-v1",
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
  if (report.error !== undefined) {
    console.log(`Error: ${report.error}`);
  }
  console.log(
    "\n| Turn | HTTP | Prefix FP | Same Prefix? | Input Tok | Cache Read | Cache Write | Output Tok | Reply |",
  );
  console.log("|---|---:|---|---:|---:|---:|---:|---:|---|");
  for (const t of report.turns) {
    console.log(
      `| ${t.turn} | ${t.httpStatus} | \`${t.prefixFingerprint}\` | ${t.prefixMatchedTurn1 ? "yes" : "no (expected on closeTask)"} | ${t.inputTokens} | ${t.cacheReadTokens} | ${t.cacheWriteTokens} | ${t.outputTokens} | ${t.replySnippet.replaceAll("|", "\\|")} |`,
    );
  }
  console.log("");
}

if (reports.some((r) => !r.passed)) {
  process.exit(1);
}
