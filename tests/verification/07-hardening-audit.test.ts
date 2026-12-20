import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { appendFile, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CairnCliController } from "../../examples/cli-engine.js";
import { createCliProviderBundle } from "../../examples/cli-providers.js";
import { parseAnthropicResponse } from "../../src/adapters/anthropic/index.js";
import {
  GeminiGenerateContentAdapter,
  parseGeminiResponse,
} from "../../src/adapters/gemini/index.js";
import { JsonlSessionStore } from "../../src/adapters/jsonl/index.js";
import {
  DeterministicSummarizer,
  InMemoryPlanMirror,
  InMemorySessionStore,
  ManualClock,
  MockProviderAdapter,
} from "../../src/adapters/memory/index.js";
import { parseOpenAIResponsesResponse } from "../../src/adapters/openai/index.js";
import {
  OpenAIChatCompletionsAdapter,
  parseOpenAIChatResponse,
} from "../../src/adapters/openai-chat/index.js";
import {
  createSyncSqliteExecutor,
  SqliteSessionStore,
} from "../../src/adapters/sqlite/index.js";
import {
  createAnthropicSummarizer,
  LlmSummarizer,
} from "../../src/adapters/summarizers/index.js";
import {
  asPinId,
  asSessionId,
  asToolCallId,
  asTurnId,
  CAIRN_SCHEMA_VERSION,
  ContextSession,
  canonicalStringify,
  compileProjection,
  createSequentialIdGenerator,
  createStateSnapshot,
  DEFAULT_BUDGET_CONFIG,
  isValidStateSnapshot,
  planStage1MaskBatch,
  planStage2CompactionSpans,
  type RequestProjection,
  TokenCache,
} from "../../src/core/index.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("Audit hardening regressions (core, persistence, wire, summarizers, CLI)", () => {
  test("ContextSession serializes concurrent async operations cleanly without TokenCache miss or EventSequenceError", async () => {
    const store = new InMemorySessionStore();
    const clock = new ManualClock(1_000);
    const mirror = new InMemoryPlanMirror();
    const session = await ContextSession.open({
      sessionId: asSessionId("concurrent-core"),
      store,
      provider: new MockProviderAdapter({
        modelId: "async-tok",
        countTokens: async (text) => {
          await new Promise((r) => setTimeout(r, 2));
          return Math.ceil(text.length / 4);
        },
      }),
      summarizer: new DeterministicSummarizer(),
      planMirror: mirror,
      initialPlan: { content: "Rev 1 plan", reason: "Start" },
      clock,
      idGenerator: createSequentialIdGenerator(),
      startInitialTask: false,
    });

    // initialPlan was synced to planMirror on open()
    expect(mirror.writes.at(-1)?.revision).toBe(1);

    const header = { systemPrompt: "Concurrent test header." };
    const results = await Promise.all([
      session.recordTurn({
        kind: "user_turn",
        turnId: asTurnId("c-u1"),
        content: [{ kind: "text", text: "First concurrent turn" }],
        timestamp: clock.advance(100),
      }),
      session.prepareRequest(header, [{ kind: "text", text: "Pending A" }]),
      session.pin({ kind: "verbatim", content: "Concurrent pin invariant." }),
      session.recordTurn({
        kind: "user_turn",
        turnId: asTurnId("c-u2"),
        content: [{ kind: "text", text: "Second concurrent turn" }],
        timestamp: clock.advance(100),
      }),
      session.saveSnapshot(),
      session.updatePlan("Rev 2 plan", "Concurrent plan update"),
    ]);

    expect(results[1].status).toBe("ready");
    expect(session.state.turns.size).toBe(2);
    expect(session.state.livingPlan?.revision).toBe(2);
    expect(mirror.writes.at(-1)?.revision).toBe(2);
  });

  test("pin() with historical provenance.sourceTaskId stays visible in active task Zone 4 and promotes on closeTask", async () => {
    const store = new InMemorySessionStore();
    const clock = new ManualClock(1_000);
    const session = await ContextSession.open({
      sessionId: asSessionId("pin-lifecycle-prov"),
      store,
      provider: new MockProviderAdapter({ modelId: "mock" }),
      summarizer: new DeterministicSummarizer(),
      clock,
    });
    const task1Id = session.state.activeTaskId;
    if (task1Id === null) throw new Error("Expected task1");
    await session.closeTask({ outcome: "completed", stubLine: "Task 1 done" });

    const task2Id = await session.startTask("Task 2");
    const pinId = await session.pin({
      kind: "verbatim",
      content: "Restored invariant from Task 1",
      provenance: { sourceTaskId: task1Id },
    });

    const pin = session.state.pins.get(pinId);
    expect(pin?.createdTaskId).toBe(task2Id);
    expect(pin?.provenance.sourceTaskId).toBe(task1Id);
    expect(session.inspect().inPlacePins.map((p) => p.pinId)).toEqual([pinId]);

    const prep = await session.prepareRequest({ systemPrompt: "Header" }, [
      { kind: "text", text: "Hello" },
    ]);
    expect(prep.status).toBe("ready");
    if (prep.status === "ready") {
      expect(
        prep.projection.zone4WorkingMaterial.some(
          (e) => e.kind === "in_place_pin" && e.pinId === pinId,
        ),
      ).toBe(true);
    }

    const closed = await session.closeTask({
      outcome: "completed",
      stubLine: "Task 2 done",
    });
    expect(closed.promotedPinIds).toEqual([pinId]);
    expect(session.inspect().consolidatedPins.map((p) => p.pinId)).toEqual([
      pinId,
    ]);

    // Lesson and plan proposals with historical provenance.sourceTaskId preserve it on approval
    await session.startTask("Task 3");
    const lessonPropId = await session.proposeLesson(
      "Lesson discovered from Task 1",
      { provenance: { sourceTaskId: task1Id } },
    );
    await session.approveProposal(lessonPropId);
    const approvedLesson = [...session.state.lessons.values()][0];
    expect(approvedLesson?.sourceTaskId).toBe(task1Id);

    const planPropId = await session.proposePlanUpdate(
      "Plan informed by Task 1",
      "Carry over Task 1 discovery",
      { sourceTaskId: task1Id },
    );
    await session.approveProposal(planPropId);
    expect(session.state.livingPlan?.sourceTaskId).toBe(task1Id);
  });

  test("resume() rejects snapshots with mismatched anchorEventId (recreated session) or corrupt entity payloads", async () => {
    const store1 = new InMemorySessionStore();
    const sessionId = asSessionId("recreated-sess");
    const s1 = await ContextSession.open({
      sessionId,
      store: store1,
      provider: new MockProviderAdapter({ modelId: "mock" }),
      summarizer: new DeterministicSummarizer(),
      idGenerator: createSequentialIdGenerator(),
    });
    await s1.pin({ kind: "verbatim", content: "STALE_SESSION_PIN" });
    const staleSnapshot = createStateSnapshot(s1.state, 1_000);

    // Corrupt entity value inside tasks, turns (non-array content), or proposals (missing payload.content) rejected
    expect(
      isValidStateSnapshot(
        {
          ...staleSnapshot,
          state: {
            ...staleSnapshot.state,
            tasks: [[String(s1.state.activeTaskId), {}]],
          },
        },
        sessionId,
      ),
    ).toBe(false);
    expect(
      isValidStateSnapshot(
        {
          ...staleSnapshot,
          state: {
            ...staleSnapshot.state,
            turns: [
              [
                "bad-turn",
                {
                  taskId: String(s1.state.activeTaskId),
                  seq: 2,
                  turnGroup: {
                    kind: "user_turn",
                    turnId: "bad-turn",
                    content: "not-an-array",
                    timestamp: 100,
                  },
                },
              ],
            ],
          },
        },
        sessionId,
      ),
    ).toBe(false);
    expect(
      isValidStateSnapshot(
        {
          ...staleSnapshot,
          state: {
            ...staleSnapshot.state,
            proposals: [
              [
                "bad-prop",
                {
                  proposalId: "bad-prop",
                  kind: "pin",
                  status: "proposed",
                  epistemicStatus: "derived",
                  payload: { kind: "pin" },
                  provenance: { sourceTaskId: String(s1.state.activeTaskId) },
                  createdTaskId: String(s1.state.activeTaskId),
                  createdAt: 100,
                  createdSeq: 2,
                },
              ],
            ],
          },
        },
        sessionId,
      ),
    ).toBe(false);

    // Recreate a brand-new session with the SAME sessionId and SAME seq, but different eventIds
    const store2 = new InMemorySessionStore();
    const s2 = await ContextSession.open({
      sessionId,
      store: store2,
      provider: new MockProviderAdapter({ modelId: "mock" }),
      summarizer: new DeterministicSummarizer(),
    });
    await s2.pin({ kind: "verbatim", content: "FRESH_SESSION_PIN" });
    // Inject stale snapshot from s1 (same seq, different anchorEventId)
    await store2.saveSnapshot(staleSnapshot);

    const resumed = await ContextSession.resume({
      sessionId,
      store: store2,
      provider: new MockProviderAdapter({ modelId: "mock" }),
      summarizer: new DeterministicSummarizer(),
    });
    const contents = [...resumed.state.pins.values()].map((p) => p.content);
    expect(contents).toEqual(["FRESH_SESSION_PIN"]);
  });

  test("Stage-2 compaction barriers, compileProjection NaN guards, canonicalStringify, masking :: safety, defensive cloning, and TokenCache LRU", async () => {
    // 1. Stage-2 chronological barrier around turn-anchored pin created later
    const store = new InMemorySessionStore();
    const clock = new ManualClock(1_000);
    const session = await ContextSession.open({
      sessionId: asSessionId("stage2-barriers"),
      store,
      provider: new MockProviderAdapter({ modelId: "mock" }),
      summarizer: new DeterministicSummarizer(),
      clock,
      budget: { ...DEFAULT_BUDGET_CONFIG, compactionKeepRecentTurns: 1 },
    });
    await session.recordTurn({
      kind: "user_turn",
      turnId: asTurnId("t1"),
      content: [{ kind: "text", text: "Turn 1" }],
      timestamp: clock.advance(100),
    });
    await session.recordTurn({
      kind: "user_turn",
      turnId: asTurnId("t2"),
      content: [{ kind: "text", text: "Turn 2" }],
      timestamp: clock.advance(100),
    });
    // Pin anchored to t1, created AFTER t2 (at higher seq)
    await session.pin({
      kind: "verbatim",
      content: "Anchor pin from t1",
      provenance: { sourceTurnId: asTurnId("t1") },
    });
    await session.recordTurn({
      kind: "user_turn",
      turnId: asTurnId("t3"),
      content: [{ kind: "text", text: "Turn 3" }],
      timestamp: clock.advance(100),
    });
    await session.recordTurn({
      kind: "user_turn",
      turnId: asTurnId("t4"),
      content: [{ kind: "text", text: "Turn 4 (recent)" }],
      timestamp: clock.advance(100),
    });

    const spans = planStage2CompactionSpans(session.state);
    // t2 (before pin seq) and t3 (after pin seq) must NOT be merged into one span
    expect(spans.map((s) => s.turnIds)).toEqual([
      [asTurnId("t2")],
      [asTurnId("t3")],
    ]);

    // 2. Defensive cloning: mutating caller input after recordTurn() does not corrupt canonical state
    const mutableToolResults = [
      {
        kind: "tool_result" as const,
        toolCallId: asToolCallId("c1"),
        content: "original-canonical-value",
      },
    ];
    await session.recordTurn({
      kind: "tool_exchange",
      turnId: asTurnId("t5-clone"),
      toolUses: [
        {
          kind: "tool_use",
          toolCallId: asToolCallId("c1"),
          name: "read",
          input: { path: "a.ts" },
        },
      ],
      toolResults: mutableToolResults,
      timestamp: clock.advance(100),
    });
    (mutableToolResults[0] as { content: string }).content = "MUTATED!";
    const storedTurn = session.state.turns.get(asTurnId("t5-clone"));
    if (storedTurn?.turnGroup.kind === "tool_exchange") {
      expect(storedTurn.turnGroup.toolResults[0]?.content).toBe(
        "original-canonical-value",
      );
    }

    // 3. compileProjection rejects NaN capabilities/timestamps
    expect(() =>
      compileProjection({
        state: session.state,
        harnessHeader: { systemPrompt: "Header" },
        capabilities: {
          maxContextWindow: Number.NaN,
          cacheTTLMs: 1_000,
          supportsExplicitCacheBreakpoints: false,
        },
        modelId: "mock",
        now: 1_000,
        countTokens: (t) => t.length,
      }),
    ).toThrow("maxContextWindow");

    // 4. canonicalStringify edge cases
    expect(canonicalStringify(undefined)).toBe("null");
    expect(canonicalStringify([1, undefined, () => {}])).toBe("[1,null,null]");
    expect(canonicalStringify({ a: () => {}, b: 1 })).toBe('{"b":1}');
    expect(canonicalStringify(new Date(1_000))).not.toBe(
      canonicalStringify(new Date(9_999)),
    );
    expect(canonicalStringify(42n)).toBe('"42"');
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => canonicalStringify(cyclic)).toThrow("circular");

    // 5. masking.ts has no "::" delimiter collision between (a, b::c) and (a::b, c)
    const maskSession = await ContextSession.open({
      sessionId: asSessionId("mask-delim"),
      store: new InMemorySessionStore(),
      provider: new MockProviderAdapter({ modelId: "mock" }),
      summarizer: new DeterministicSummarizer(),
      budget: {
        ...DEFAULT_BUDGET_CONFIG,
        maskRecencyTurns: 0,
        minMaskTargetTokens: 10,
        minReclaimTokens: 10,
      },
    });
    await maskSession.recordTurn({
      kind: "tool_exchange",
      turnId: asTurnId("a"),
      toolUses: [
        {
          kind: "tool_use",
          toolCallId: asToolCallId("b::c"),
          name: "read",
          input: {},
        },
      ],
      toolResults: [
        {
          kind: "tool_result",
          toolCallId: asToolCallId("b::c"),
          content: "x".repeat(400),
        },
      ],
      timestamp: 1_000,
    });
    await maskSession.pin({
      kind: "verbatim",
      content: "Protect (a, b::c) only",
      provenance: {
        sourceTurnId: asTurnId("a"),
        toolCallId: asToolCallId("b::c"),
      },
    });
    await maskSession.recordTurn({
      kind: "tool_exchange",
      turnId: asTurnId("a::b"),
      toolUses: [
        {
          kind: "tool_use",
          toolCallId: asToolCallId("c"),
          name: "read",
          input: {},
        },
      ],
      toolResults: [
        {
          kind: "tool_result",
          toolCallId: asToolCallId("c"),
          content: "y".repeat(400),
        },
      ],
      timestamp: 2_000,
    });
    const maskPlan = planStage1MaskBatch({
      state: maskSession.state,
      countTokens: (t) => Math.ceil(t.length / 4),
      idGenerator: createSequentialIdGenerator(),
      now: 3_000,
    });
    expect(maskPlan.shouldMask).toBe(true);
    if (maskPlan.shouldMask) {
      expect(maskPlan.candidates).toHaveLength(1);
      expect(maskPlan.candidates[0]?.turnId).toBe(asTurnId("a::b"));
    }

    // 6. TokenCache LRU cap + fallback NaN validation + switchProvider namespace isolation
    const cache = new TokenCache({ maxEntriesPerModel: 2 });
    await cache.count("m1", "one", () => 1);
    await cache.count("m1", "two", () => 2);
    await cache.count("m1", "three", () => 3);
    expect(cache.size("m1")).toBe(2);
    const badLookup = cache.createSyncLookup("m1", () => Number.NaN);
    expect(() => badLookup("uncached")).toThrow("invalid token count");
  });

  test("SqliteSessionStore serializes concurrent multi-session writes and JsonlSessionStore recovers truncated tails, 0-byte files, and stale locks", async () => {
    // 1. SQLite concurrent writes across two sessions sharing one store
    const db = new Database(":memory:");
    try {
      const store = new SqliteSessionStore({
        executor: createSyncSqliteExecutor(db),
      });
      const [sA, sB] = await Promise.all([
        ContextSession.open({
          sessionId: asSessionId("sql-conc-a"),
          store,
          provider: new MockProviderAdapter({ modelId: "m" }),
          summarizer: new DeterministicSummarizer(),
        }),
        ContextSession.open({
          sessionId: asSessionId("sql-conc-b"),
          store,
          provider: new MockProviderAdapter({ modelId: "m" }),
          summarizer: new DeterministicSummarizer(),
        }),
      ]);
      await Promise.all([
        sA.recordTurn({
          kind: "user_turn",
          turnId: asTurnId("a-u1"),
          content: [{ kind: "text", text: "A1" }],
          timestamp: 100,
        }),
        sB.recordTurn({
          kind: "user_turn",
          turnId: asTurnId("b-u1"),
          content: [{ kind: "text", text: "B1" }],
          timestamp: 100,
        }),
        sA.saveSnapshot(),
      ]);
      expect(sA.state.lastSeq).toBe(3);
      expect(sB.state.lastSeq).toBe(3);
    } finally {
      db.close();
    }

    // 2. JSONL recoverTruncatedTail rewrites cleanly on next append (no mid-file corruption!)
    const dir = await mkdtemp(join(tmpdir(), "cairn-jsonl-hardening-"));
    tempDirs.push(dir);
    const sid = asSessionId("trunc-recover");
    const store = new JsonlSessionStore({
      directory: dir,
      recoverTruncatedTail: true,
      lockStaleMs: 10,
    });
    const session = await ContextSession.open({
      sessionId: sid,
      store,
      provider: new MockProviderAdapter({ modelId: "m" }),
      summarizer: new DeterministicSummarizer(),
    });
    const filePath = join(dir, `${sid}.jsonl`);
    await appendFile(filePath, '{"seq":3,"partial":true', "utf8");

    const resumed = await ContextSession.resume({
      sessionId: sid,
      store,
      provider: new MockProviderAdapter({ modelId: "m" }),
      summarizer: new DeterministicSummarizer(),
    });
    await resumed.recordTurn({
      kind: "user_turn",
      turnId: asTurnId("after-trunc-u1"),
      content: [{ kind: "text", text: "Clean write after recovery" }],
      timestamp: 500,
    });
    // Now even a STRICT store reads all 3 events cleanly!
    const strictStore = new JsonlSessionStore({
      directory: dir,
      recoverTruncatedTail: false,
    });
    expect((await strictStore.loadEvents(sid)).length).toBe(3);

    // 3. Stale .lock recovery
    const lockPath = `${filePath}.lock`;
    await writeFile(lockPath, '{"pid":99999}', "utf8");
    const past = new Date(Date.now() - 60_000);
    await utimes(lockPath, past, past);
    await resumed.recordTurn({
      kind: "user_turn",
      turnId: asTurnId("after-stale-lock"),
      content: [{ kind: "text", text: "Recovered stale lock" }],
      timestamp: 600,
    });
    expect(resumed.state.lastSeq).toBe(4);

    // lockStaleMs: 0 disables stale reclamation (must NOT delete an existing lock)
    await writeFile(lockPath, '{"pid":99999}', "utf8");
    await utimes(lockPath, past, past);
    const noReclaimStore = new JsonlSessionStore({
      directory: dir,
      lockStaleMs: 0,
      lockMaxRetries: 2,
      lockRetryDelayMs: 5,
    });
    await expect(noReclaimStore.appendEvents(sid, 4, [])).rejects.toThrow(
      "Timed out acquiring JSONL advisory lock",
    );
    await rm(lockPath, { force: true });

    // 4. Existing 0-byte .jsonl file gets valid header on appendEvents
    const emptySid = asSessionId("zero-byte-sess");
    await writeFile(join(dir, `${emptySid}.jsonl`), "", "utf8");
    const emptyOpened = await ContextSession.open({
      sessionId: emptySid,
      store,
      provider: new MockProviderAdapter({ modelId: "m" }),
      summarizer: new DeterministicSummarizer(),
    });
    expect(emptyOpened.state.lastSeq).toBe(2);
    expect((await strictStore.loadEvents(emptySid)).length).toBe(2);
    expect(session.state.lastSeq).toBe(2);
  });

  test("Wire adapters, summarizers, and CLI regressions (synthetic toolCallIds, null usage, Gemini model strip, CLI resume)", async () => {
    // 1. Turn-scoped synthetic toolCallIds in Gemini & OpenAI Chat (no cross-turn collisions)
    const g1 = parseGeminiResponse(
      {
        candidates: [
          {
            content: {
              parts: [{ functionCall: { name: "read", args: {} } }],
            },
          },
        ],
        usageMetadata: null,
        modelVersion: null,
      },
      { turnId: asTurnId("turn-1") },
    );
    const g2 = parseGeminiResponse(
      {
        candidates: [
          {
            content: {
              parts: [{ functionCall: { name: "read", args: {} } }],
            },
          },
        ],
      },
      { turnId: asTurnId("turn-2") },
    );
    expect(g1.toolUses[0]?.toolCallId).not.toBe(g2.toolUses[0]?.toolCallId);
    expect(g1.usage).toBeNull();

    const c1 = parseOpenAIChatResponse(
      {
        choices: [
          {
            message: {
              tool_calls: [{ function: { name: "read", arguments: "{}" } }],
            },
          },
        ],
        usage: null,
        model: null,
      },
      { turnId: asTurnId("chat-t1") },
    );
    const c2 = parseOpenAIChatResponse(
      {
        choices: [
          {
            message: {
              tool_calls: [{ function: { name: "read", arguments: "{}" } }],
            },
          },
        ],
      },
      { turnId: asTurnId("chat-t2") },
    );
    expect(c1.toolUses[0]?.toolCallId).not.toBe(c2.toolUses[0]?.toolCallId);
    expect(c1.usage).toBeNull();

    expect(
      parseOpenAIResponsesResponse(
        { output_text: "ok", usage: null, model: null },
        { turnId: asTurnId("oai-null") },
      ).usage,
    ).toBeNull();
    expect(
      parseAnthropicResponse(
        { content: [{ type: "text", text: "ok" }], usage: null, model: null },
        { turnId: asTurnId("ant-null") },
      ).usage,
    ).toBeNull();

    // 2. Gemini leading model turn guard + parallel thoughtSignature preservation
    const geminiAdapter = new GeminiGenerateContentAdapter({
      modelId: "gemini-3.5-flash-lite",
    });
    const proj: RequestProjection = {
      schemaVersion: CAIRN_SCHEMA_VERSION,
      zone1Header: { systemPrompt: "System" },
      zone2LivingPlan: { revision: 1, content: "Plan" },
      zone3Survivors: null,
      primaryCacheBreakpoint: { afterZone: 2 },
      prefixFingerprint: "fp",
      zone4WorkingMaterial: [
        {
          kind: "turn_group",
          turnId: asTurnId("par-tool"),
          turnGroup: {
            kind: "tool_exchange",
            turnId: asTurnId("par-tool"),
            toolUses: [
              {
                kind: "tool_use",
                toolCallId: asToolCallId("c1"),
                name: "f1",
                input: {},
                providerMetadata: { thoughtSignature: "REAL_SIG_1" },
              },
              {
                kind: "tool_use",
                toolCallId: asToolCallId("c2"),
                name: "f2",
                input: {},
              },
            ],
            toolResults: [
              {
                kind: "tool_result",
                toolCallId: asToolCallId("c1"),
                content: "r1",
              },
              {
                kind: "tool_result",
                toolCallId: asToolCallId("c2"),
                content: "r2",
              },
            ],
            timestamp: 100,
          },
        },
      ],
    };
    const gemWire = geminiAdapter.serialize(proj);
    expect(gemWire.contents[0]?.role).toBe("user");
    expect(geminiAdapter.validateWireRequest(gemWire)).toEqual([]);
    const modelParts = gemWire.contents[1]?.parts ?? [];
    expect(modelParts[0]).toMatchObject({ thoughtSignature: "REAL_SIG_1" });
    expect("thoughtSignature" in (modelParts[1] ?? {})).toBe(false);

    // 3. OpenAI Chat coalesceSystemMessages option
    const chatCoalesced = new OpenAIChatCompletionsAdapter({
      modelId: "local-llama",
      coalesceSystemMessages: true,
    }).serialize(proj);
    expect(
      chatCoalesced.messages.filter((m) => m.role === "system"),
    ).toHaveLength(1);

    // 4. LlmSummarizer: dropped <2-ID group must not poison usedPinIds for later valid group
    const summarizer = new LlmSummarizer({
      complete: async () =>
        JSON.stringify({
          mergedPins: [
            { mergedFrom: ["p1", "hallucinated"], content: "Drop me" },
            { mergedFrom: ["p1", "p2"], content: "Keep me" },
          ],
        }),
    });
    const draft = await summarizer.draftConsolidation({
      activePins: [
        {
          pinId: asPinId("p1"),
          kind: "verbatim",
          status: "active",
          placement: "consolidated",
          content: "One",
          epistemicStatus: "authoritative",
          provenance: { sourceTaskId: "t1" as never },
          createdTaskId: "t1" as never,
          createdAt: 1,
          createdSeq: 1,
        },
        {
          pinId: asPinId("p2"),
          kind: "verbatim",
          status: "active",
          placement: "consolidated",
          content: "Two",
          epistemicStatus: "authoritative",
          provenance: { sourceTaskId: "t1" as never },
          createdTaskId: "t1" as never,
          createdAt: 2,
          createdSeq: 2,
        },
      ],
    });
    expect(draft.mergedPins).toHaveLength(1);
    expect(draft.mergedPins[0]?.mergedFrom).toEqual([
      asPinId("p1"),
      asPinId("p2"),
    ]);

    // 5. Fetch summarizer handles non-JSON 502 HTML error cleanly without SyntaxError
    const badGatewaySumm = createAnthropicSummarizer({
      apiKey: "k",
      modelId: "claude-sonnet-4-6",
      fetch: async () => ({
        ok: false,
        status: 502,
        json: async () => {
          throw new SyntaxError("Unexpected token '<'");
        },
        text: async () => "<html>Bad Gateway</html>",
      }),
    });
    await expect(
      badGatewaySumm.distillPin({ sourceText: "test" }),
    ).rejects.toThrow("HTTP 502");

    // 6. CLI Gemini responder strips top-level "model" field from body
    let capturedGeminiBody: Record<string, unknown> | undefined;
    const gemBundle = createCliProviderBundle(
      {
        provider: "gemini",
        modelId: "gemini-3.5-flash-lite",
        sessionName: "cli-gem-test",
        apiKey: "test-key",
      },
      async (_url, init) => {
        capturedGeminiBody = JSON.parse(init?.body ?? "{}") as Record<
          string,
          unknown
        >;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            candidates: [{ content: { parts: [{ text: "Hello Gemini" }] } }],
          }),
        };
      },
    );
    await gemBundle.responder.respond(gemBundle.provider.serialize(proj), "Hi");
    expect(capturedGeminiBody).toBeDefined();
    expect("model" in (capturedGeminiBody ?? {})).toBe(false);

    // 7. CLI controller after resume() generates non-colliding TurnIds
    const cliStore = new InMemorySessionStore();
    const cliSid = asSessionId("cli-resume-ids");
    const sInit = await ContextSession.open({
      sessionId: cliSid,
      store: cliStore,
      provider: new MockProviderAdapter({ modelId: "mock" }),
      summarizer: new DeterministicSummarizer(),
    });
    const ctrl1 = new CairnCliController({
      session: sInit,
      header: { systemPrompt: "CLI" },
      responder: { respond: async () => "Reply 1" },
    });
    await ctrl1.handleLine("First message");

    const sResumed = await ContextSession.resume({
      sessionId: cliSid,
      store: cliStore,
      provider: new MockProviderAdapter({ modelId: "mock" }),
      summarizer: new DeterministicSummarizer(),
    });
    const ctrl2 = new CairnCliController({
      session: sResumed,
      header: { systemPrompt: "CLI" },
      responder: { respond: async () => "Reply 2" },
    });
    const res2 = await ctrl2.handleLine("Second message after resume");
    expect(res2.output).toContain("Reply 2");
    expect(sResumed.state.turns.size).toBe(4);
  });
});
