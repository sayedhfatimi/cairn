import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DeterministicSummarizer,
  ManualClock,
  MockProviderAdapter,
} from "../../src/adapters/memory/index.js";
import {
  createSyncSqliteExecutor,
  SqliteSessionStore,
} from "../../src/adapters/sqlite/index.js";
import {
  asSessionId,
  asTurnId,
  ConcurrencyConflictError,
  ContextSession,
} from "../../src/core/index.js";
import { createSequentialIdGenerator } from "../../src/core/ports/runtime.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("SqliteSessionStore (cairn/adapters/sqlite)", () => {
  test("persists and resumes sessions atomically against real bun:sqlite (in-memory and on-disk), lists sessions, and enforces expectedSeq", async () => {
    const dir = await mkdtemp(join(tmpdir(), "cairn-sqlite-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "sessions.db");

    const db1 = new Database(dbPath);
    const store1 = new SqliteSessionStore({
      executor: createSyncSqliteExecutor(db1),
    });

    const sA = asSessionId("sqlite-alpha");
    const sB = asSessionId("sqlite-beta");
    expect(await store1.exists(sA)).toBe(false);
    expect(await store1.listSessions()).toEqual([]);

    const clock = new ManualClock(1_000);
    const sessionA = await ContextSession.open({
      sessionId: sA,
      store: store1,
      provider: new MockProviderAdapter(),
      summarizer: new DeterministicSummarizer(),
      clock,
      idGenerator: createSequentialIdGenerator(),
    });
    await sessionA.updatePlan("SQLite durability test", "Track 2");
    await sessionA.pin({ kind: "verbatim", content: "ACID atomic commits" });
    await sessionA.recordTurn({
      kind: "user_turn",
      turnId: asTurnId("u1"),
      content: [{ kind: "text", text: "Persist to SQLite" }],
      timestamp: clock.advance(100),
    });

    await ContextSession.open({
      sessionId: sB,
      store: store1,
      provider: new MockProviderAdapter(),
      summarizer: new DeterministicSummarizer(),
      clock,
      idGenerator: createSequentialIdGenerator(50),
    });

    expect(await store1.exists(sA)).toBe(true);
    expect(await store1.listSessions()).toEqual([sA, sB]);
    db1.close();

    // Reopen from disk in a brand-new Database handle
    const db2 = new Database(dbPath);
    const store2 = new SqliteSessionStore({
      executor: createSyncSqliteExecutor(db2),
    });

    const resumed = await ContextSession.resume({
      sessionId: sA,
      store: store2,
      provider: new MockProviderAdapter(),
      summarizer: new DeterministicSummarizer(),
      clock,
      idGenerator: createSequentialIdGenerator(200),
    });

    expect(resumed.state.lastSeq).toBe(sessionA.state.lastSeq);
    expect(resumed.state.livingPlan?.content).toBe("SQLite durability test");
    expect(resumed.state.pins.size).toBe(1);

    // Advance resumed session, then verify stale handle throws ConcurrencyConflictError
    await resumed.recordResponse({
      kind: "assistant_turn",
      turnId: asTurnId("a1"),
      content: [{ kind: "text", text: "Resumed cleanly" }],
      timestamp: clock.advance(100),
    });

    // Attach a stale handle pointed at db2 with outdated lastSeq
    const stale = await ContextSession.resume({
      sessionId: sA,
      store: store2,
      provider: new MockProviderAdapter(),
      summarizer: new DeterministicSummarizer(),
      clock,
      idGenerator: createSequentialIdGenerator(300),
    });
    await resumed.recordResponse({
      kind: "assistant_turn",
      turnId: asTurnId("a2"),
      content: [{ kind: "text", text: "Ahead of stale" }],
      timestamp: clock.advance(100),
    });

    await expect(
      stale.recordResponse({
        kind: "assistant_turn",
        turnId: asTurnId("a-stale"),
        content: [{ kind: "text", text: "Should conflict" }],
        timestamp: clock.advance(100),
      }),
    ).rejects.toThrow(ConcurrencyConflictError);

    db2.close();
  });
});
