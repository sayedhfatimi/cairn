import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonlSessionStore } from "../../src/adapters/jsonl/index.js";
import {
  DeterministicSummarizer,
  InMemorySessionStore,
  ManualClock,
  MockProviderAdapter,
} from "../../src/adapters/memory/index.js";
import {
  createSyncSqliteExecutor,
  type SqliteExecutor,
  SqliteSessionStore,
} from "../../src/adapters/sqlite/index.js";
import {
  asSessionId,
  asToolCallId,
  asTurnId,
  CAIRN_SNAPSHOT_VERSION,
  ContextSession,
  createSequentialIdGenerator,
  createStateSnapshot,
  DEFAULT_BUDGET_CONFIG,
  foldAll,
  isValidStateSnapshot,
  makeArchiveRef,
  restoreStateFromSnapshot,
  type SessionStateSnapshot,
  type SessionStore,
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

async function buildRichSession(
  store: SessionStore,
  sessionId: ReturnType<typeof asSessionId>,
  snapshotIntervalEvents?: number,
): Promise<{
  session: ContextSession;
  clock: ManualClock;
  task1Id: NonNullable<ContextSession["state"]["activeTaskId"]>;
}> {
  const clock = new ManualClock(1_000);
  const session = await ContextSession.open({
    sessionId,
    store,
    provider: new MockProviderAdapter({ modelId: "mock-snap-v1" }),
    summarizer: new DeterministicSummarizer(),
    clock,
    idGenerator: createSequentialIdGenerator(),
    ...(snapshotIntervalEvents !== undefined ? { snapshotIntervalEvents } : {}),
    budget: {
      ...DEFAULT_BUDGET_CONFIG,
      maskRecencyTurns: 1,
      minMaskTargetTokens: 50,
      minReclaimTokens: 50,
      compactionKeepRecentTurns: 2,
    },
  });

  const task1Id = session.state.activeTaskId;
  if (task1Id === null) {
    throw new Error("Expected initial active task");
  }

  await session.updatePlan("Milestone 1: auth & snapshots", "Initial plan");
  await session.updatePlan("Milestone 2: full parity", "Updated plan");
  await session.addLesson("Never silently evict authoritative pins.");
  await session.recordTurn({
    kind: "user_turn",
    turnId: asTurnId("t1-u1"),
    content: [{ kind: "text", text: "Check auth invariants" }],
    timestamp: clock.advance(1_000),
  });
  await session.pin({
    kind: "verbatim",
    content: "PIN_ONE: Tokens verify HMAC-SHA256.",
  });
  await session.closeTask({
    outcome: "completed",
    stubLine: "Task 1: auth invariants established",
  });

  await session.startTask("Task 2 snapshot test");
  await session.recordTurn({
    kind: "tool_exchange",
    turnId: asTurnId("t2-tool"),
    assistantPreamble: [{ kind: "text", text: "Reading large file." }],
    toolUses: [
      {
        kind: "tool_use",
        toolCallId: asToolCallId("call-1"),
        name: "read_file",
        input: { path: "src/auth.ts" },
      },
    ],
    toolResults: [
      {
        kind: "tool_result",
        toolCallId: asToolCallId("call-1"),
        content: `// auth.ts\n${"export const CHECK = true;\n".repeat(40)}`,
      },
    ],
    timestamp: clock.advance(1_000),
  });
  await session.recordTurn({
    kind: "user_turn",
    turnId: asTurnId("t2-u2"),
    content: [{ kind: "text", text: "Summarize findings." }],
    timestamp: clock.advance(1_000),
  });
  await session.recordResponse(
    {
      kind: "assistant_turn",
      turnId: asTurnId("t2-a2"),
      content: [{ kind: "text", text: "Auth checks verified." }],
      timestamp: clock.advance(1_000),
    },
    { inputTokens: 420, outputTokens: 25, cacheReadTokens: 300 },
  );
  await session.compactWorkingMaterial({ runStage1: true, runStage2: true });
  await session.pin({
    kind: "verbatim",
    content: "PIN_TWO: In-place Task 2 invariant.",
  });
  await session.proposePin({
    kind: "verbatim",
    content: "Pending proposal stays derived.",
  });
  await session.restore(makeArchiveRef(sessionId, task1Id));
  await session.prepareRequest({ systemPrompt: "Snapshot test header." }, [
    { kind: "text", text: "Warm telemetry fields." },
  ]);

  return { session, clock, task1Id };
}

describe("Optional SessionStore snapshot checkpoints", () => {
  test("pure createStateSnapshot / restoreStateFromSnapshot round-trips full CanonicalSessionState and rejects invalid payloads", async () => {
    const store = new InMemorySessionStore();
    const sessionId = asSessionId("pure-snap-1");
    const { session } = await buildRichSession(store, sessionId);

    const snapshot = createStateSnapshot(session.state, 99_999);
    expect(snapshot.snapshotVersion).toBe(CAIRN_SNAPSHOT_VERSION);
    expect(snapshot.seq).toBe(session.state.lastSeq);
    expect(isValidStateSnapshot(snapshot, sessionId)).toBe(true);
    expect(isValidStateSnapshot(snapshot, asSessionId("wrong-session"))).toBe(
      false,
    );

    const jsonRoundTrip: unknown = JSON.parse(JSON.stringify(snapshot));
    expect(isValidStateSnapshot(jsonRoundTrip, sessionId)).toBe(true);
    const restored = restoreStateFromSnapshot(
      jsonRoundTrip as SessionStateSnapshot,
    );

    expect(restored.opened).toBe(session.state.opened);
    expect(restored.sessionId).toBe(session.state.sessionId);
    expect(restored.approvalMode).toBe(session.state.approvalMode);
    expect(restored.coldCacheMode).toBe(session.state.coldCacheMode);
    expect(restored.budget).toEqual(session.state.budget);
    expect(restored.lastSeq).toBe(session.state.lastSeq);
    expect(restored.activeTaskId).toBe(session.state.activeTaskId);
    expect(restored.taskOrder).toEqual(session.state.taskOrder);
    expect(restored.livingPlan).toEqual(session.state.livingPlan);
    expect(restored.planHistory).toEqual(session.state.planHistory);
    expect([...restored.tasks.entries()]).toEqual([
      ...session.state.tasks.entries(),
    ]);
    expect([...restored.turns.entries()]).toEqual([
      ...session.state.turns.entries(),
    ]);
    expect([...restored.pins.entries()]).toEqual([
      ...session.state.pins.entries(),
    ]);
    expect([...restored.lessons.entries()]).toEqual([
      ...session.state.lessons.entries(),
    ]);
    expect([...restored.stubs.entries()]).toEqual([
      ...session.state.stubs.entries(),
    ]);
    expect([...restored.proposals.entries()]).toEqual([
      ...session.state.proposals.entries(),
    ]);
    expect(restored.maskBatches).toEqual(session.state.maskBatches);
    expect(restored.compactions).toEqual(session.state.compactions);
    expect(restored.restoredSpans).toEqual(session.state.restoredSpans);
    expect(restored.lastRequestAt).toBe(session.state.lastRequestAt);
    expect(restored.lastRequestAt).not.toBeNull();
    expect(restored.lastPrefixFingerprint).toBe(
      session.state.lastPrefixFingerprint,
    );
    expect(restored.lastPrefixFingerprint).not.toBeNull();
    expect(restored.lastModelId).toBe(session.state.lastModelId);
    expect(restored.lastModelId).toBe("mock-snap-v1");

    // Rejects mismatched seq, unsupported snapshotVersion, missing/malformed nullable fields, or array tuple values
    expect(
      isValidStateSnapshot({ ...snapshot, snapshotVersion: 999 }, sessionId),
    ).toBe(false);
    expect(
      isValidStateSnapshot({ ...snapshot, seq: snapshot.seq + 1 }, sessionId),
    ).toBe(false);
    expect(
      isValidStateSnapshot(
        {
          ...snapshot,
          state: { ...snapshot.state, activeTaskId: undefined },
        },
        sessionId,
      ),
    ).toBe(false);
    expect(
      isValidStateSnapshot(
        {
          ...snapshot,
          state: { ...snapshot.state, livingPlan: undefined },
        },
        sessionId,
      ),
    ).toBe(false);
    expect(
      isValidStateSnapshot(
        {
          ...snapshot,
          state: { ...snapshot.state, lastRequestAt: "not-a-number" },
        },
        sessionId,
      ),
    ).toBe(false);
    expect(
      isValidStateSnapshot(
        {
          ...snapshot,
          state: { ...snapshot.state, pins: [["pin-1", []]] },
        },
        sessionId,
      ),
    ).toBe(false);
  });

  test("InMemorySessionStore + ContextSession: auto-snapshots via snapshotIntervalEvents, O(delta) resume, and corrupt fallback", async () => {
    const inner = new InMemorySessionStore();
    const loadCalls: { afterSeq: number | undefined; count: number }[] = [];
    const spiedStore: SessionStore = {
      exists: (id) => inner.exists(id),
      appendEvents: (id, expectedSeq, events) =>
        inner.appendEvents(id, expectedSeq, events),
      loadSnapshot: (id) => inner.loadSnapshot(id),
      saveSnapshot: (snap) => inner.saveSnapshot(snap),
      loadEvents: async (id, opts) => {
        const result = await inner.loadEvents(id, opts);
        loadCalls.push({ afterSeq: opts?.afterSeq, count: result.length });
        return result;
      },
    };

    const sessionId = asSessionId("mem-snap-1");
    const { session, clock } = await buildRichSession(spiedStore, sessionId, 5);
    const snapBeforeTail = await inner.loadSnapshot(sessionId);
    expect(snapBeforeTail).not.toBeNull();

    // Save an explicit snapshot, then append 2 trailing events after the checkpoint
    const explicitSnap = await session.saveSnapshot();
    expect(explicitSnap?.seq).toBe(session.state.lastSeq);
    const seqAtSnap = session.state.lastSeq;

    await session.recordTurn({
      kind: "user_turn",
      turnId: asTurnId("t2-tail-u"),
      content: [{ kind: "text", text: "Post-snapshot user turn" }],
      timestamp: clock.advance(1_000),
    });
    await session.recordResponse({
      kind: "assistant_turn",
      turnId: asTurnId("t2-tail-a"),
      content: [{ kind: "text", text: "Post-snapshot assistant reply" }],
      timestamp: clock.advance(1_000),
    });

    loadCalls.length = 0;
    const resumed = await ContextSession.resume({
      sessionId,
      store: spiedStore,
      provider: new MockProviderAdapter({ modelId: "mock-snap-v1" }),
      summarizer: new DeterministicSummarizer(),
    });

    // Verified O(1 + delta) anchor load: anchor at seqAtSnap + 2 delta events with afterSeq === seqAtSnap - 1
    expect(loadCalls).toEqual([{ afterSeq: seqAtSnap - 1, count: 3 }]);
    expect(resumed.state.lastSeq).toBe(seqAtSnap + 2);
    expect(resumed.inspect()).toEqual(session.inspect());

    // Exact-latest snapshot (0 delta events) resumes cleanly
    await resumed.saveSnapshot();
    loadCalls.length = 0;
    const resumedAtTip = await ContextSession.resume({
      sessionId,
      store: spiedStore,
      provider: new MockProviderAdapter({ modelId: "mock-snap-v1" }),
      summarizer: new DeterministicSummarizer(),
    });
    expect(loadCalls).toEqual([{ afterSeq: seqAtSnap + 1, count: 1 }]);
    expect(resumedAtTip.inspect()).toEqual(session.inspect());

    // Custom store implementing loadSnapshot but ignoring afterSeq still resumes cleanly
    const ignoreAfterSeqStore: SessionStore = {
      exists: (id) => inner.exists(id),
      appendEvents: (id, expectedSeq, events) =>
        inner.appendEvents(id, expectedSeq, events),
      loadSnapshot: (id) => inner.loadSnapshot(id),
      loadEvents: (id) => inner.loadEvents(id),
    };
    const ignoredResumed = await ContextSession.resume({
      sessionId,
      store: ignoreAfterSeqStore,
      provider: new MockProviderAdapter({ modelId: "mock-snap-v1" }),
      summarizer: new DeterministicSummarizer(),
    });
    expect(ignoredResumed.inspect()).toEqual(session.inspect());

    // Monotonic InMemorySessionStore.saveSnapshot + clear() clearing snapshots
    const olderState = foldAll((await inner.loadEvents(sessionId)).slice(0, 2));
    await inner.saveSnapshot(createStateSnapshot(olderState, 500));
    expect((await inner.loadSnapshot(sessionId))?.seq).toBe(seqAtSnap + 2);

    // Corrupt snapshot gracefully falls back to full replay without throwing
    const corruptStore: SessionStore = {
      exists: (id) => inner.exists(id),
      appendEvents: (id, expectedSeq, events) =>
        inner.appendEvents(id, expectedSeq, events),
      loadEvents: (id, opts) => inner.loadEvents(id, opts),
      loadSnapshot: async () =>
        ({
          snapshotVersion: 99,
          schemaVersion: 1,
          sessionId,
          seq: 1,
          createdAt: 1,
          state: {},
        }) as unknown as SessionStateSnapshot,
    };
    const recovered = await ContextSession.resume({
      sessionId,
      store: corruptStore,
      provider: new MockProviderAdapter({ modelId: "mock-snap-v1" }),
      summarizer: new DeterministicSummarizer(),
    });
    expect(recovered.state.lastSeq).toBe(session.state.lastSeq);
    expect(recovered.inspect()).toEqual(session.inspect());

    // Legacy store without loadSnapshot / saveSnapshot stays 100% compatible
    const legacyStore: SessionStore = {
      exists: (id) => inner.exists(id),
      loadEvents: (id) => inner.loadEvents(id),
      appendEvents: (id, expectedSeq, events) =>
        inner.appendEvents(id, expectedSeq, events),
    };
    const legacyResumed = await ContextSession.resume({
      sessionId,
      store: legacyStore,
      provider: new MockProviderAdapter({ modelId: "mock-snap-v1" }),
      summarizer: new DeterministicSummarizer(),
    });
    expect(await legacyResumed.saveSnapshot()).toBeNull();
    expect(legacyResumed.inspect()).toEqual(session.inspect());

    inner.clear();
    expect(await inner.loadSnapshot(sessionId)).toBeNull();
  });

  test("resume() falls back when snapshot is ahead of event log, auto-snapshot errors never break canonical writes, and snapshotIntervalEvents is validated", async () => {
    const inner = new InMemorySessionStore();
    const sessionId = asSessionId("edge-snap-1");
    const { session, clock } = await buildRichSession(inner, sessionId);

    // Build a valid snapshot whose seq is AHEAD of a truncated canonical log
    const allEvents = await inner.loadEvents(sessionId);
    const fullSnapshot = createStateSnapshot(session.state, clock.now());
    const truncatedEvents = allEvents.slice(0, allEvents.length - 3);
    const truncatedStore = new InMemorySessionStore();
    await truncatedStore.appendEvents(sessionId, 0, truncatedEvents);
    await truncatedStore.saveSnapshot(fullSnapshot);

    const aheadRecovered = await ContextSession.resume({
      sessionId,
      store: truncatedStore,
      provider: new MockProviderAdapter({ modelId: "mock-snap-v1" }),
      summarizer: new DeterministicSummarizer(),
    });
    expect(aheadRecovered.state.lastSeq).toBe(truncatedEvents.length);
    // Subsequent canonical write MUST succeed without ConcurrencyConflictError
    await aheadRecovered.recordTurn({
      kind: "user_turn",
      turnId: asTurnId("after-ahead-recovery"),
      content: [{ kind: "text", text: "Recovered cleanly" }],
      timestamp: clock.advance(1_000),
    });
    expect(aheadRecovered.state.lastSeq).toBe(truncatedEvents.length + 1);

    // Failing saveSnapshot() during maybeAutoSnapshot() must NOT break open() or commitEvents()
    let saveAttempts = 0;
    const flakyStore: SessionStore = {
      exists: (id) => inner.exists(id),
      loadEvents: (id, opts) => inner.loadEvents(id, opts),
      appendEvents: (id, expectedSeq, events) =>
        inner.appendEvents(id, expectedSeq, events),
      loadSnapshot: (id) => inner.loadSnapshot(id),
      saveSnapshot: async () => {
        saveAttempts += 1;
        throw new Error("Simulated disk full during snapshot");
      },
    };
    const flakyId = asSessionId("flaky-snap-1");
    const flakySession = await ContextSession.open({
      sessionId: flakyId,
      store: flakyStore,
      provider: new MockProviderAdapter({ modelId: "mock-snap-v1" }),
      summarizer: new DeterministicSummarizer(),
      snapshotIntervalEvents: 1,
    });
    expect(saveAttempts).toBe(1);
    await flakySession.recordTurn({
      kind: "user_turn",
      turnId: asTurnId("flaky-u1"),
      content: [{ kind: "text", text: "Canonical write succeeds" }],
      timestamp: clock.advance(1_000),
    });
    expect(saveAttempts).toBe(2);
    expect(flakySession.state.lastSeq).toBe(3);
    // Explicit saveSnapshot() still surfaces the store error
    await expect(flakySession.saveSnapshot()).rejects.toThrow(
      "Simulated disk full during snapshot",
    );

    // switchProvider() preserves snapshotIntervalEvents and triggers auto-snapshots
    const switchStore = new InMemorySessionStore();
    const switchId = asSessionId("switch-snap-1");
    const s1 = await ContextSession.open({
      sessionId: switchId,
      store: switchStore,
      provider: new MockProviderAdapter({ modelId: "p1" }),
      summarizer: new DeterministicSummarizer(),
      snapshotIntervalEvents: 2,
    });
    const seqAfterOpen = s1.state.lastSeq;
    expect((await switchStore.loadSnapshot(switchId))?.seq).toBe(seqAfterOpen);
    const s2 = s1.switchProvider(new MockProviderAdapter({ modelId: "p2" }));
    await s2.recordTurn({
      kind: "user_turn",
      turnId: asTurnId("sw-u1"),
      content: [{ kind: "text", text: "Turn 1" }],
      timestamp: clock.advance(1_000),
    });
    await s2.recordTurn({
      kind: "user_turn",
      turnId: asTurnId("sw-u2"),
      content: [{ kind: "text", text: "Turn 2" }],
      timestamp: clock.advance(1_000),
    });
    expect((await switchStore.loadSnapshot(switchId))?.seq).toBe(
      seqAfterOpen + 2,
    );

    // Invalid snapshotIntervalEvents rejected eagerly on open() and resume()
    for (const bad of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(
        ContextSession.open({
          sessionId: asSessionId(`bad-int-${String(bad)}`),
          store: new InMemorySessionStore(),
          provider: new MockProviderAdapter({ modelId: "p1" }),
          summarizer: new DeterministicSummarizer(),
          snapshotIntervalEvents: bad,
        }),
      ).rejects.toThrow("snapshotIntervalEvents");
      await expect(
        ContextSession.resume({
          sessionId: switchId,
          store: switchStore,
          provider: new MockProviderAdapter({ modelId: "p1" }),
          summarizer: new DeterministicSummarizer(),
          snapshotIntervalEvents: bad,
        }),
      ).rejects.toThrow("snapshotIntervalEvents");
    }
  });

  test("JsonlSessionStore persists atomic sidecar snapshots, hides them from listSessions(), and recovers from corrupt snapshots", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cairn-jsonl-snap-"));
    tempDirs.push(dir);

    const store = new JsonlSessionStore({ directory: dir });
    const sessionId = asSessionId("jsonl-snap-1");
    const { session, clock } = await buildRichSession(store, sessionId);

    const snap = await session.saveSnapshot();
    if (snap === null) {
      throw new Error("Expected snapshot from JsonlSessionStore");
    }
    expect(snap.seq).toBe(session.state.lastSeq);

    // Older snapshot never overwrites newer JSONL sidecar snapshot
    const olderJsonlState = foldAll(
      (await store.loadEvents(sessionId)).slice(0, 2),
    );
    await store.saveSnapshot(createStateSnapshot(olderJsonlState, 500));
    expect((await store.loadSnapshot(sessionId))?.seq).toBe(snap.seq);

    // Sidecar .snapshot.json does NOT pollute listSessions()
    expect(await store.listSessions()).toEqual([sessionId]);

    // Append a trailing turn after snapshot
    await session.recordTurn({
      kind: "user_turn",
      turnId: asTurnId("t2-after-jsonl-snap"),
      content: [{ kind: "text", text: "Trailing JSONL turn" }],
      timestamp: clock.advance(1_000),
    });

    const tail = await store.loadEvents(sessionId, { afterSeq: snap.seq });
    expect(tail).toHaveLength(1);
    expect(tail[0]?.seq).toBe(snap.seq + 1);

    const resumed = await ContextSession.resume({
      sessionId,
      store,
      provider: new MockProviderAdapter({ modelId: "mock-snap-v1" }),
      summarizer: new DeterministicSummarizer(),
    });
    expect(resumed.inspect()).toEqual(session.inspect());

    // Truncate/corrupt the sidecar snapshot -> resume falls back cleanly to full .jsonl log
    await writeFile(
      join(dir, `${sessionId}.snapshot.json`),
      "{truncated",
      "utf8",
    );
    expect(await store.loadSnapshot(sessionId)).toBeNull();

    const fullReplayed = await ContextSession.resume({
      sessionId,
      store,
      provider: new MockProviderAdapter({ modelId: "mock-snap-v1" }),
      summarizer: new DeterministicSummarizer(),
    });
    expect(fullReplayed.inspect()).toEqual(session.inspect());
  });

  test("SqliteSessionStore uses indexed WHERE seq > ? tail queries on resume, enforces monotonic snapshots, and falls back on corrupt rows", async () => {
    const db = new Database(":memory:");
    const baseExec = createSyncSqliteExecutor(db);
    const sqlLog: { sql: string; params: readonly unknown[] }[] = [];
    const spyingExec: SqliteExecutor = {
      exec: (sql) => baseExec.exec(sql),
      run: (sql, params = []) => {
        sqlLog.push({ sql, params });
        return baseExec.run(sql, params);
      },
      all: (sql, params = []) => {
        sqlLog.push({ sql, params });
        return baseExec.all(sql, params);
      },
    };

    try {
      const store = new SqliteSessionStore({ executor: spyingExec });
      const sessionId = asSessionId("sqlite-snap-1");
      const { session, clock } = await buildRichSession(store, sessionId);

      const snap = await session.saveSnapshot();
      expect(snap).not.toBeNull();
      const seqAtSnap = snap?.seq ?? 0;

      // Older snapshot never overwrites a newer snapshot (monotonic upsert)
      const allEvents = await store.loadEvents(sessionId);
      const olderState = foldAll(allEvents.slice(0, 2));
      await store.saveSnapshot(createStateSnapshot(olderState, 500));
      const storedSnap = await store.loadSnapshot(sessionId);
      expect(storedSnap?.seq).toBe(seqAtSnap);

      // Append 1 trailing event after checkpoint
      await session.recordTurn({
        kind: "user_turn",
        turnId: asTurnId("t2-after-sqlite-snap"),
        content: [{ kind: "text", text: "Trailing SQLite turn" }],
        timestamp: clock.advance(1_000),
      });

      sqlLog.length = 0;
      const resumed = await ContextSession.resume({
        sessionId,
        store,
        provider: new MockProviderAdapter({ modelId: "mock-snap-v1" }),
        summarizer: new DeterministicSummarizer(),
      });

      // Verify SQLite executed the indexed `WHERE session_id = ? AND seq > ?` tail query
      // (loading from seqAtSnap - 1 to verify anchor + delta)
      const eventQuery = sqlLog.find((entry) =>
        entry.sql.includes("FROM cairn_events"),
      );
      expect(eventQuery?.sql).toContain("AND seq > ?");
      expect(eventQuery?.params).toEqual([sessionId, seqAtSnap - 1]);
      expect(resumed.inspect()).toEqual(session.inspect());

      // Corrupt the snapshot row -> resume falls back seamlessly to full replay
      db.prepare(
        "UPDATE cairn_snapshots SET payload_json = ? WHERE session_id = ?",
      ).run("not-json{", sessionId);

      const fallback = await ContextSession.resume({
        sessionId,
        store,
        provider: new MockProviderAdapter({ modelId: "mock-snap-v1" }),
        summarizer: new DeterministicSummarizer(),
      });
      expect(fallback.inspect()).toEqual(session.inspect());
    } finally {
      db.close();
    }
  });

  test("SqliteSessionStore migrates pre-existing v0.4.0 databases additively without data loss", async () => {
    const db = new Database(":memory:");
    try {
      // Simulate a real v0.2.0-v0.4.0 DB containing only cairn_sessions (created_at, updated_at) and cairn_events
      db.exec(`
        CREATE TABLE cairn_sessions (
          session_id TEXT PRIMARY KEY NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE cairn_events (
          session_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          event_id TEXT NOT NULL,
          event_type TEXT NOT NULL,
          timestamp INTEGER NOT NULL,
          payload_json TEXT NOT NULL,
          PRIMARY KEY (session_id, seq)
        );
      `);
      const seedStore = new InMemorySessionStore();
      const sessionId = asSessionId("legacy-v040-sqlite");
      const { session, clock } = await buildRichSession(seedStore, sessionId);
      const events = await seedStore.loadEvents(sessionId);
      const now = Date.now();
      db.prepare(
        "INSERT INTO cairn_sessions (session_id, created_at, updated_at) VALUES (?, ?, ?)",
      ).run(sessionId, now, now);
      const insertEv = db.prepare(
        "INSERT INTO cairn_events (session_id, seq, event_id, event_type, timestamp, payload_json) VALUES (?, ?, ?, ?, ?, ?)",
      );
      for (const ev of events) {
        insertEv.run(
          sessionId,
          ev.seq,
          ev.eventId,
          ev.type,
          ev.timestamp,
          JSON.stringify(ev),
        );
      }

      // Opening SqliteSessionStore additively creates cairn_snapshots and preserves all existing events + writes
      const migratedStore = new SqliteSessionStore({
        executor: createSyncSqliteExecutor(db),
      });
      const resumed = await ContextSession.resume({
        sessionId,
        store: migratedStore,
        provider: new MockProviderAdapter({ modelId: "mock-snap-v1" }),
        summarizer: new DeterministicSummarizer(),
        clock,
      });
      expect(resumed.inspect()).toEqual(session.inspect());

      // Post-migration appendEvents + saveSnapshot both succeed cleanly
      await resumed.recordTurn({
        kind: "user_turn",
        turnId: asTurnId("post-migration-u1"),
        content: [{ kind: "text", text: "Post-migration write works." }],
        timestamp: clock.advance(1_000),
      });
      const snap = await resumed.saveSnapshot();
      expect(snap?.seq).toBe(events.length + 1);
      expect((await migratedStore.loadSnapshot(sessionId))?.seq).toBe(
        events.length + 1,
      );
    } finally {
      db.close();
    }
  });
});
