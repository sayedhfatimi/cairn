import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  mkdtemp,
  open,
  readdir,
  readFile,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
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
  type SqliteExecutor,
  type SqliteParam,
  type SqliteRow,
  SqliteSessionStore,
} from "../../src/adapters/sqlite/index.js";
import {
  asSessionId,
  type CanonicalEvent,
  ConcurrencyConflictError,
  ContextSession,
  createSequentialIdGenerator,
  createStateSnapshot,
  InvariantViolationError,
  type SessionStateSnapshot,
} from "../../src/core/index.js";

/**
 * Characterisation tests for the session stores' internals that no other test reaches:
 * the JSONL advisory lock (contention timeout, stale reclaim, the `.lock.reclaim` guard),
 * the `listSessions()` filename guard, atomic rewrites, header/line error messages and the
 * exact SQL the SQLite store issues. Written against the base code (cairn 0.9.0) and
 * expected to pass unchanged across the pass-1 refactor (ADP-18…23).
 */
const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "cairn-store-char-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

function fakeEvent(seq: number, sessionId = "s"): CanonicalEvent {
  return {
    eventId: `e${seq}`,
    seq,
    timestamp: 1_000 + seq,
    type: "TurnRecorded",
    sessionId,
  } as unknown as CanonicalEvent;
}

/** A valid snapshot for `sessionId` whose `seq` (and folded `lastSeq`) is `seq`. */
async function snapshotAt(
  sessionId: string,
  seq: number,
): Promise<SessionStateSnapshot> {
  const session = await ContextSession.open({
    sessionId: asSessionId(sessionId),
    store: new InMemorySessionStore(),
    provider: new MockProviderAdapter(),
    summarizer: new DeterministicSummarizer(),
    clock: new ManualClock(1_000),
    idGenerator: createSequentialIdGenerator(),
  });
  const base = createStateSnapshot(session.state, 5_000 + seq);
  return {
    ...base,
    seq,
    state: { ...base.state, lastSeq: seq },
  } as SessionStateSnapshot;
}

const OLD = new Date(Date.now() - 3_600_000);

function delayMs(ms: number): Promise<void> {
  return new Promise((wake) => {
    setTimeout(wake, ms);
  });
}

describe("JsonlSessionStore characterisation", () => {
  test("a fresh foreign lock times out with the exact message and is left untouched", async () => {
    const dir = await makeTempDir();
    const store = new JsonlSessionStore({
      directory: dir,
      lockMaxRetries: 2,
      lockRetryDelayMs: 1,
    });
    const lockPath = join(dir, "s.jsonl.lock");
    await writeFile(lockPath, "foreign", "utf8");
    await expect(
      store.appendEvents(asSessionId("s"), 0, [fakeEvent(1)]),
    ).rejects.toThrow(
      new InvariantViolationError(
        `Timed out acquiring JSONL advisory lock "${lockPath}".`,
      ),
    );
    expect(await readFile(lockPath, "utf8")).toBe("foreign");
    expect((await readdir(dir)).sort()).toEqual(["s.jsonl.lock"]);
  });

  test("a stale foreign lock is reclaimed and every lock/temp file is removed afterwards", async () => {
    const dir = await makeTempDir();
    const store = new JsonlSessionStore({
      directory: dir,
      lockMaxRetries: 2,
      lockRetryDelayMs: 1,
      lockStaleMs: 1_000,
    });
    const lockPath = join(dir, "s.jsonl.lock");
    await writeFile(lockPath, "foreign", "utf8");
    await utimes(lockPath, OLD, OLD);
    await store.appendEvents(asSessionId("s"), 0, [fakeEvent(1)]);
    expect((await readdir(dir)).sort()).toEqual(["s.jsonl"]);
    expect(await readFile(join(dir, "s.jsonl"), "utf8")).toBe(
      `${JSON.stringify({ cairnFormatVersion: 1, sessionId: "s" })}\n${JSON.stringify(fakeEvent(1))}\n`,
    );
  });

  test("lockStaleMs <= 0 disables stale reclaim", async () => {
    const dir = await makeTempDir();
    const store = new JsonlSessionStore({
      directory: dir,
      lockMaxRetries: 1,
      lockRetryDelayMs: 1,
      lockStaleMs: 0,
    });
    const lockPath = join(dir, "s.jsonl.lock");
    await writeFile(lockPath, "foreign", "utf8");
    await utimes(lockPath, OLD, OLD);
    await expect(store.saveSnapshot(await snapshotAt("s", 1))).rejects.toThrow(
      InvariantViolationError,
    );
    expect(await readFile(lockPath, "utf8")).toBe("foreign");
  });

  test("an abandoned .lock.reclaim guard (older than lockStaleMs) is removed and the stale lock reclaimed (tracker B1)", async () => {
    const dir = await makeTempDir();
    const store = new JsonlSessionStore({
      directory: dir,
      lockMaxRetries: 3,
      lockRetryDelayMs: 1,
      lockStaleMs: 1_000,
    });
    const lockPath = join(dir, "s.jsonl.lock");
    const guardPath = `${lockPath}.reclaim`;
    await writeFile(lockPath, "foreign", "utf8");
    await utimes(lockPath, OLD, OLD);
    await writeFile(guardPath, "", "utf8");
    await utimes(guardPath, OLD, OLD);
    await store.appendEvents(asSessionId("s"), 0, [fakeEvent(1)]);
    expect((await readdir(dir)).sort()).toEqual(["s.jsonl"]);
    expect(await readFile(join(dir, "s.jsonl"), "utf8")).toBe(
      `${JSON.stringify({ cairnFormatVersion: 1, sessionId: "s" })}\n${JSON.stringify(fakeEvent(1))}\n`,
    );

    // The same wedge on the snapshot path recovers too.
    await writeFile(lockPath, "foreign", "utf8");
    await utimes(lockPath, OLD, OLD);
    await writeFile(guardPath, "foreign-guard", "utf8");
    await utimes(guardPath, OLD, OLD);
    await store.saveSnapshot(await snapshotAt("s", 1));
    expect((await readdir(dir)).sort()).toEqual(["s.jsonl", "s.snapshot.json"]);
  });

  test("a fresh .lock.reclaim guard is waited for with the retry delay, never removed, and the call succeeds once it goes away", async () => {
    const dir = await makeTempDir();
    const lockPath = join(dir, "s.jsonl.lock");
    const guardPath = `${lockPath}.reclaim`;

    // Held for the whole call: times out, and neither the lock nor the guard is touched.
    const short = new JsonlSessionStore({
      directory: dir,
      lockMaxRetries: 2,
      lockRetryDelayMs: 1,
      lockStaleMs: 60_000,
    });
    await writeFile(lockPath, "foreign", "utf8");
    await utimes(lockPath, OLD, OLD);
    await writeFile(guardPath, "foreign-guard", "utf8");
    await expect(
      short.appendEvents(asSessionId("s"), 0, [fakeEvent(1)]),
    ).rejects.toThrow(`Timed out acquiring JSONL advisory lock "${lockPath}".`);
    expect(await readFile(lockPath, "utf8")).toBe("foreign");
    expect(await readFile(guardPath, "utf8")).toBe("foreign-guard");

    // Released part-way: the waiting call retries with delays (no zero-delay spin that
    // burns every retry at once) and reclaims the stale lock after the guard is gone.
    const patient = new JsonlSessionStore({
      directory: dir,
      lockMaxRetries: 40,
      lockRetryDelayMs: 10,
      lockStaleMs: 60_000,
    });
    const started = Date.now();
    const releaseGuard = delayMs(60).then(() => rm(guardPath));
    await patient.appendEvents(asSessionId("s"), 0, [fakeEvent(1)]);
    await releaseGuard;
    expect(Date.now() - started).toBeGreaterThanOrEqual(50);
    expect((await readdir(dir)).sort()).toEqual(["s.jsonl"]);
  });

  test("a reclaim guard whose close() fails does not wedge the store", async () => {
    const dir = await makeTempDir();
    const store = new JsonlSessionStore({
      directory: dir,
      lockMaxRetries: 3,
      lockRetryDelayMs: 1,
      lockStaleMs: 1_000,
    });
    const lockPath = join(dir, "s.jsonl.lock");
    await writeFile(lockPath, "foreign", "utf8");
    await utimes(lockPath, OLD, OLD);

    // The first FileHandle closed during the call is the reclaim guard's (the lock's own
    // `open(…, "wx")` fails with EEXIST first, so it never gets a handle).
    const probe = await open(join(dir, "probe"), "w");
    const fileHandleProto = Object.getPrototypeOf(probe) as {
      close(): Promise<void>;
    };
    await probe.close();
    await rm(join(dir, "probe"));
    const realClose = fileHandleProto.close;
    let failures = 0;
    const closeSpy = spyOn(fileHandleProto, "close").mockImplementation(
      async function (this: unknown) {
        await realClose.call(this);
        if (failures === 0) {
          failures += 1;
          throw Object.assign(new Error("EIO: injected close failure"), {
            code: "EIO",
          });
        }
      },
    );
    try {
      // No retry after the failure: the guard must already have been cleaned up by the
      // failing attempt itself, not aged out or retaken later.
      const once = new JsonlSessionStore({
        directory: dir,
        lockMaxRetries: 0,
        lockRetryDelayMs: 1,
        lockStaleMs: 1_000,
      });
      await expect(
        once.appendEvents(asSessionId("s"), 0, [fakeEvent(1)]),
      ).rejects.toThrow(
        `Timed out acquiring JSONL advisory lock "${lockPath}".`,
      );
      expect(failures).toBe(1);
      expect((await readdir(dir)).sort()).toEqual(["s.jsonl.lock"]);
      await store.appendEvents(asSessionId("s"), 0, [fakeEvent(1)]);
    } finally {
      closeSpy.mockRestore();
    }
    expect(failures).toBe(1);
    expect((await readdir(dir)).sort()).toEqual(["s.jsonl"]);
  });

  test("lockStaleMs <= 0 never reclaims anything: a stale lock and a stale guard are both left untouched", async () => {
    const dir = await makeTempDir();
    const store = new JsonlSessionStore({
      directory: dir,
      lockMaxRetries: 2,
      lockRetryDelayMs: 1,
      lockStaleMs: 0,
    });
    const lockPath = join(dir, "s.jsonl.lock");
    const guardPath = `${lockPath}.reclaim`;
    await writeFile(lockPath, "foreign", "utf8");
    await utimes(lockPath, OLD, OLD);
    await writeFile(guardPath, "foreign-guard", "utf8");
    await utimes(guardPath, OLD, OLD);
    await expect(
      store.appendEvents(asSessionId("s"), 0, [fakeEvent(1)]),
    ).rejects.toThrow(`Timed out acquiring JSONL advisory lock "${lockPath}".`);
    expect(await readFile(lockPath, "utf8")).toBe("foreign");
    expect(await readFile(guardPath, "utf8")).toBe("foreign-guard");
    expect((await readdir(dir)).sort()).toEqual([
      "s.jsonl.lock",
      "s.jsonl.lock.reclaim",
    ]);
  });

  test("listSessions() keeps only safe *.jsonl stems, sorted; a missing directory lists nothing", async () => {
    const dir = await makeTempDir();
    const missing = new JsonlSessionStore({ directory: join(dir, "nope") });
    expect(await missing.listSessions()).toEqual([]);

    for (const name of [
      "b.jsonl",
      "a.jsonl",
      "a.b.jsonl",
      "bad name.jsonl",
      "x..y.jsonl",
      "...jsonl",
      ".jsonl",
      "notes.txt",
      "c.snapshot.json",
      "d.jsonl.lock",
      "e.jsonl.tmp.1.abc",
      "f.JSONL",
    ]) {
      await writeFile(join(dir, name), "", "utf8");
    }
    const store = new JsonlSessionStore({ directory: dir });
    expect(await store.listSessions()).toEqual([
      asSessionId("a"),
      asSessionId("a.b"),
      asSessionId("b"),
    ]);
  });

  test("unsafe session ids are rejected with the exact message", async () => {
    const dir = await makeTempDir();
    const store = new JsonlSessionStore({ directory: dir });
    for (const id of ["x..y", "bad name", "ü"]) {
      await expect(store.exists(asSessionId(id))).rejects.toThrow(
        new InvariantViolationError(
          `Unsafe SessionId for JsonlSessionStore filename: "${id}".`,
        ),
      );
    }
  });

  test("header and event-line errors carry the exact messages", async () => {
    const dir = await makeTempDir();
    const store = new JsonlSessionStore({ directory: dir });
    const recovering = new JsonlSessionStore({
      directory: dir,
      recoverTruncatedTail: true,
    });
    const header = JSON.stringify({ cairnFormatVersion: 1, sessionId: "h" });
    const file = join(dir, "h.jsonl");

    await writeFile(file, "{not json\n", "utf8");
    await expect(store.loadEvents(asSessionId("h"))).rejects.toThrow(
      new InvariantViolationError(
        `Corrupt JSONL header on line 1 of "${file}".`,
      ),
    );

    for (const bad of [
      "[]",
      "null",
      JSON.stringify({ cairnFormatVersion: 2, sessionId: "h" }),
      JSON.stringify({ cairnFormatVersion: 1, sessionId: "other" }),
    ]) {
      await writeFile(file, `${bad}\n`, "utf8");
      await expect(store.loadEvents(asSessionId("h"))).rejects.toThrow(
        new InvariantViolationError(
          `Invalid JSONL header in "${file}": expected cairnFormatVersion=1 and sessionId="h".`,
        ),
      );
    }

    await writeFile(file, `${header}\n[1]\n{"seq":2}\n`, "utf8");
    await expect(store.loadEvents(asSessionId("h"))).rejects.toThrow(
      new InvariantViolationError(
        `Expected JSON object on line 2 of "${file}".`,
      ),
    );
    await expect(recovering.loadEvents(asSessionId("h"))).rejects.toThrow(
      new InvariantViolationError(
        `Expected JSON object on line 2 of "${file}".`,
      ),
    );

    // A non-object final line is a recoverable tail; a corrupt final line too.
    await writeFile(file, `${header}\n{"seq":1}\n  \n"tail"`, "utf8");
    expect(await recovering.loadEvents(asSessionId("h"))).toEqual([
      { seq: 1 } as unknown as CanonicalEvent,
    ]);
    await expect(store.loadEvents(asSessionId("h"))).rejects.toThrow(
      new InvariantViolationError(
        `Expected JSON object on line 3 of "${file}".`,
      ),
    );
    await writeFile(file, `${header}\n{"seq":1}\n{"seq":`, "utf8");
    await expect(store.loadEvents(asSessionId("h"))).rejects.toThrow(
      new InvariantViolationError(
        `Corrupt JSONL event on line 3 of "${file}".`,
      ),
    );
    expect(
      await recovering.loadEvents(asSessionId("h"), { afterSeq: 0 }),
    ).toEqual([{ seq: 1 } as unknown as CanonicalEvent]);
    expect(
      await recovering.loadEvents(asSessionId("h"), { afterSeq: 1 }),
    ).toEqual([]);
  });

  test("appends after a recovered tail or a missing final newline rewrite the file atomically", async () => {
    const dir = await makeTempDir();
    const recovering = new JsonlSessionStore({
      directory: dir,
      recoverTruncatedTail: true,
    });
    const strict = new JsonlSessionStore({ directory: dir });
    const header = JSON.stringify({ cairnFormatVersion: 1, sessionId: "r" });
    const file = join(dir, "r.jsonl");
    const e1 = JSON.stringify(fakeEvent(1, "r"));
    const e2 = JSON.stringify(fakeEvent(2, "r"));
    const e3 = JSON.stringify(fakeEvent(3, "r"));

    await writeFile(file, `${header}\n  ${e1}  \n{"partial":`, "utf8");
    await recovering.appendEvents(asSessionId("r"), 1, [fakeEvent(2, "r")]);
    expect(await readFile(file, "utf8")).toBe(`${header}\n${e1}\n${e2}\n`);

    await writeFile(file, `${header}\n${e1}\n${e2}`, "utf8");
    await strict.appendEvents(asSessionId("r"), 2, [fakeEvent(3, "r")]);
    expect(await readFile(file, "utf8")).toBe(
      `${header}\n${e1}\n${e2}\n${e3}\n`,
    );

    await expect(
      strict.appendEvents(asSessionId("r"), 2, [fakeEvent(4, "r")]),
    ).rejects.toThrow(ConcurrencyConflictError);
    await strict.appendEvents(asSessionId("r"), 3, []);
    expect((await readdir(dir)).sort()).toEqual(["r.jsonl"]);

    // Empty file: header-less append writes the header first.
    await writeFile(join(dir, "n.jsonl"), "", "utf8");
    await strict.appendEvents(asSessionId("n"), 0, [fakeEvent(1, "n")]);
    expect(await readFile(join(dir, "n.jsonl"), "utf8")).toBe(
      `${JSON.stringify({ cairnFormatVersion: 1, sessionId: "n" })}\n${JSON.stringify(fakeEvent(1, "n"))}\n`,
    );
  });

  test("snapshot sidecar: newline-terminated JSON, older seq never overwrites, corrupt/foreign sidecars load as null", async () => {
    const dir = await makeTempDir();
    const store = new JsonlSessionStore({ directory: dir });
    const snapPath = join(dir, "q.snapshot.json");
    expect(await store.loadSnapshot(asSessionId("q"))).toBeNull();

    const s5 = await snapshotAt("q", 5);
    await store.saveSnapshot(s5);
    expect(await readFile(snapPath, "utf8")).toBe(`${JSON.stringify(s5)}\n`);
    await store.saveSnapshot(await snapshotAt("q", 3));
    expect(await readFile(snapPath, "utf8")).toBe(`${JSON.stringify(s5)}\n`);
    expect(await store.loadSnapshot(asSessionId("q"))).toEqual(s5);
    expect((await readdir(dir)).sort()).toEqual(["q.snapshot.json"]);

    await writeFile(snapPath, "{corrupt", "utf8");
    expect(await store.loadSnapshot(asSessionId("q"))).toBeNull();
    await writeFile(
      snapPath,
      JSON.stringify(await snapshotAt("other", 5)),
      "utf8",
    );
    expect(await store.loadSnapshot(asSessionId("q"))).toBeNull();
  });
});

interface RecordedCall {
  readonly op: "exec" | "run" | "all";
  readonly sql: string;
  readonly params?: readonly SqliteParam[];
}

function recordingExecutor(rowsFor: (sql: string) => readonly SqliteRow[]): {
  readonly executor: SqliteExecutor;
  readonly calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const executor: SqliteExecutor = {
    exec(sql) {
      calls.push({ op: "exec", sql });
    },
    run(sql, params) {
      calls.push({
        op: "run",
        sql,
        ...(params !== undefined ? { params } : {}),
      });
    },
    all<TRow extends SqliteRow = SqliteRow>(
      sql: string,
      params?: readonly SqliteParam[],
    ): readonly TRow[] {
      calls.push({
        op: "all",
        sql,
        ...(params !== undefined ? { params } : {}),
      });
      return rowsFor(sql) as readonly TRow[];
    },
  };
  return { executor, calls };
}

describe("SqliteSessionStore characterisation", () => {
  test("issues the exact SQL, in order, for every operation", async () => {
    const event = fakeEvent(1, "q");
    const snap = await snapshotAt("q", 1);
    const { executor, calls } = recordingExecutor((sql) => {
      if (sql.includes("session_id FROM cairn_sessions")) {
        return [{ session_id: "q" }];
      }
      if (sql.includes("COUNT(*)")) return [{ cnt: 1 }];
      if (sql.includes("MAX(seq)")) return [{ max_seq: null }];
      if (sql.includes("FROM cairn_snapshots")) {
        return [{ payload_json: JSON.stringify(snap) }];
      }
      if (sql.includes("FROM cairn_events")) {
        return [{ seq: 1, payload_json: JSON.stringify(event) }];
      }
      return [];
    });
    const store = new SqliteSessionStore({ executor });
    const id = asSessionId("q");

    expect(await store.listSessions()).toEqual([id]);
    expect(await store.exists(id)).toBe(true);
    expect(await store.loadEvents(id)).toEqual([event]);
    expect(await store.loadEvents(id, { afterSeq: 0 })).toEqual([event]);
    expect(await store.loadSnapshot(id)).toEqual(snap);
    await store.saveSnapshot(snap);
    await store.appendEvents(id, 0, [event, fakeEvent(2, "q")]);
    await store.appendEvents(id, 0, []);
    await expect(store.appendEvents(id, 5, [])).rejects.toThrow(
      ConcurrencyConflictError,
    );

    // Exact SQL text and parameters recorded from the base code (ADP-23 guard).
    const expected = JSON.parse(
      readFileSync(
        join(import.meta.dir, "__fixtures__", "sqlite-calls.json"),
        "utf8",
      ),
    ) as unknown;
    expect(JSON.stringify(calls)).toBe(JSON.stringify(expected));
  });

  test("corrupt or non-object event payloads throw the exact messages; unusable snapshots load as null", async () => {
    let payload = "{bad";
    let snapRows: readonly SqliteRow[] = [];
    const { executor } = recordingExecutor((sql) => {
      if (sql.includes("FROM cairn_events")) {
        return [{ seq: 7, payload_json: payload }];
      }
      if (sql.includes("FROM cairn_snapshots")) return snapRows;
      return [];
    });
    const store = new SqliteSessionStore({ executor });
    const id = asSessionId("z");
    await expect(store.loadEvents(id)).rejects.toThrow(
      new InvariantViolationError(
        `Corrupt SQLite event JSON for session "z" at seq 7.`,
      ),
    );
    for (const bad of ["[]", "null", "3"]) {
      payload = bad;
      await expect(store.loadEvents(id)).rejects.toThrow(
        new InvariantViolationError(
          `Expected JSON object for session "z" at seq 7.`,
        ),
      );
    }
    expect(await store.loadSnapshot(id)).toBeNull();
    snapRows = [{ payload_json: 5 }];
    expect(await store.loadSnapshot(id)).toBeNull();
    snapRows = [{ payload_json: "{bad" }];
    expect(await store.loadSnapshot(id)).toBeNull();
    snapRows = [{ payload_json: JSON.stringify(await snapshotAt("other", 1)) }];
    expect(await store.loadSnapshot(id)).toBeNull();
  });

  test("a failing schema init is retried on the next call", async () => {
    let failInit = true;
    const calls: string[] = [];
    const store = new SqliteSessionStore({
      executor: {
        exec(sql) {
          calls.push(sql.trim().slice(0, 12));
          if (failInit) {
            failInit = false;
            throw new Error("init failed");
          }
        },
        run() {},
        all() {
          return [];
        },
      },
    });
    await expect(store.listSessions()).rejects.toThrow("init failed");
    expect(await store.listSessions()).toEqual([]);
    expect(await store.exists(asSessionId("a"))).toBe(false);
    expect(calls).toEqual(["CREATE TABLE", "CREATE TABLE"]);
  });
});
