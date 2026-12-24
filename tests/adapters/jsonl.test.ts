import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  mkdtemp,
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
  ManualClock,
  MockProviderAdapter,
} from "../../src/adapters/memory/index.js";
import {
  asSessionId,
  asTurnId,
  ConcurrencyConflictError,
  ContextSession,
  createSequentialIdGenerator,
  InvariantViolationError,
} from "../../src/core/index.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "cairn-jsonl-"));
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

describe("JsonlSessionStore (cairn/adapters/jsonl)", () => {
  test("persists header + append-only events, round-trips ContextSession across restarts, and enforces optimistic concurrency", async () => {
    const dir = await makeTempDir();
    const store = new JsonlSessionStore({ directory: dir });
    const sessionId = asSessionId("jsonl-sess-1");

    expect(await store.exists(sessionId)).toBe(false);
    expect(await store.loadEvents(sessionId)).toEqual([]);

    const clock = new ManualClock(1_000);
    const s1 = await ContextSession.open({
      sessionId,
      store,
      provider: new MockProviderAdapter(),
      summarizer: new DeterministicSummarizer(),
      clock,
      idGenerator: createSequentialIdGenerator(),
    });

    await s1.updatePlan("Persist cleanly to JSONL", "Durability test");
    await s1.pin({ kind: "verbatim", content: "Never drop pins on restart" });
    await s1.recordTurn({
      kind: "user_turn",
      turnId: asTurnId("u1"),
      content: [{ kind: "text", text: "Hello durable store" }],
      timestamp: clock.advance(100),
    });

    expect(await store.exists(sessionId)).toBe(true);

    // Inspect raw JSONL file format: header line + 1 event per line
    const raw = await readFile(join(dir, `${sessionId}.jsonl`), "utf8");
    const lines = raw.trimEnd().split("\n");
    expect(lines.length).toBe(1 + s1.state.lastSeq);
    const header = JSON.parse(lines[0] ?? "{}") as {
      cairnFormatVersion: number;
      sessionId: string;
    };
    expect(header.cairnFormatVersion).toBe(1);
    expect(header.sessionId).toBe(sessionId);

    // Resume from a brand-new JsonlSessionStore instance (simulating process restart)
    const freshStore = new JsonlSessionStore({ directory: dir });
    const resumed = await ContextSession.resume({
      sessionId,
      store: freshStore,
      provider: new MockProviderAdapter(),
      summarizer: new DeterministicSummarizer(),
      clock,
      idGenerator: createSequentialIdGenerator(100),
    });

    expect(resumed.state.lastSeq).toBe(s1.state.lastSeq);
    expect(resumed.state.livingPlan?.content).toBe("Persist cleanly to JSONL");
    expect(resumed.state.pins.size).toBe(1);
    expect(resumed.state.turns.has(asTurnId("u1"))).toBe(true);

    // Stale expectedSeq must reject with ConcurrencyConflictError
    await resumed.recordResponse({
      kind: "assistant_turn",
      turnId: asTurnId("a1"),
      content: [{ kind: "text", text: "Resumed!" }],
      timestamp: clock.advance(100),
    });

    await expect(
      s1.recordResponse({
        kind: "assistant_turn",
        turnId: asTurnId("a-conflict"),
        content: [{ kind: "text", text: "Conflict" }],
        timestamp: clock.advance(100),
      }),
    ).rejects.toThrow(ConcurrencyConflictError);
  });

  test("rejects corrupt JSON lines, bad header version, and unsafe sessionId path traversal", async () => {
    const dir = await makeTempDir();
    const store = new JsonlSessionStore({ directory: dir });

    const corruptId = asSessionId("corrupt-sess");
    await writeFile(
      join(dir, `${corruptId}.jsonl`),
      `{"cairnFormatVersion":1,"sessionId":"corrupt-sess"}\n{broken json\n`,
      "utf8",
    );
    await expect(store.loadEvents(corruptId)).rejects.toThrow(
      InvariantViolationError,
    );

    const badVerId = asSessionId("bad-ver");
    await writeFile(
      join(dir, `${badVerId}.jsonl`),
      `{"cairnFormatVersion":99,"sessionId":"bad-ver"}\n`,
      "utf8",
    );
    await expect(store.loadEvents(badVerId)).rejects.toThrow(
      InvariantViolationError,
    );

    await expect(store.exists(asSessionId(".."))).rejects.toThrow(
      InvariantViolationError,
    );
  });

  test("supports listSessions(), opt-in recoverTruncatedTail (while rejecting mid-file corruption), and concurrent append serialization", async () => {
    const dir = await makeTempDir();
    const strictStore = new JsonlSessionStore({ directory: dir });
    const recoveringStore = new JsonlSessionStore({
      directory: dir,
      recoverTruncatedTail: true,
    });

    expect(await strictStore.listSessions()).toEqual([]);

    const s1 = asSessionId("sess-a");
    const s2 = asSessionId("sess-b");
    const clock = new ManualClock(1_000);

    const sessionA = await ContextSession.open({
      sessionId: s1,
      store: strictStore,
      provider: new MockProviderAdapter(),
      summarizer: new DeterministicSummarizer(),
      clock,
      idGenerator: createSequentialIdGenerator(),
    });
    await ContextSession.open({
      sessionId: s2,
      store: strictStore,
      provider: new MockProviderAdapter(),
      summarizer: new DeterministicSummarizer(),
      clock,
      idGenerator: createSequentialIdGenerator(50),
    });

    expect(await strictStore.listSessions()).toEqual([s1, s2]);

    // Simulate a crash leaving a partially written final line on sess-a
    const fileA = join(dir, `${s1}.jsonl`);
    const before = await readFile(fileA, "utf8");
    await writeFile(
      fileA,
      `${before}{"type":"TurnRecorded","truncated":`,
      "utf8",
    );

    // Strict store rejects; recoveringStore recovers all prior intact events cleanly
    await expect(strictStore.loadEvents(s1)).rejects.toThrow(
      InvariantViolationError,
    );
    const recovered = await recoveringStore.loadEvents(s1);
    expect(recovered.length).toBe(sessionA.state.lastSeq);

    // Mid-file corruption MUST STILL throw even with recoverTruncatedTail=true
    const midCorrupt = asSessionId("mid-corrupt");
    await writeFile(
      join(dir, `${midCorrupt}.jsonl`),
      `{"cairnFormatVersion":1,"sessionId":"mid-corrupt"}\n{broken-middle\n{"eventId":"e1","seq":1}\n`,
      "utf8",
    );
    await expect(recoveringStore.loadEvents(midCorrupt)).rejects.toThrow(
      InvariantViolationError,
    );
  });
});

/** A minimal event the store accepts (it does not re-validate event shapes). */
function storeEvent(seq: number, sessionId: string) {
  return {
    eventId: `e${seq}`,
    seq,
    timestamp: 1_000 + seq,
    type: "TurnRecorded",
    sessionId,
  } as never;
}

describe("R3-06: long session ids keep every derived file name within 255 bytes", () => {
  const OLD = new Date(Date.now() - 3_600_000);

  test("a stale lock plus an abandoned guard for a 230-character id is reclaimed, not wedged", async () => {
    const dir = await makeTempDir();
    const id = "a".repeat(230);
    const lockPath = join(dir, `${id}.jsonl.lock`);
    await writeFile(lockPath, "foreign", "utf8");
    await utimes(lockPath, OLD, OLD);
    await writeFile(`${lockPath}.reclaim`, "", "utf8");
    await utimes(`${lockPath}.reclaim`, OLD, OLD);
    const store = new JsonlSessionStore({
      directory: dir,
      lockMaxRetries: 5,
      lockRetryDelayMs: 1,
    });
    await store.appendEvents(asSessionId(id), 0, [storeEvent(1, id)]);
    expect((await store.loadEvents(asSessionId(id))).length).toBe(1);
    // The lock name itself is unchanged for an id where it fits.
    await writeFile(lockPath, "held", "utf8");
    await expect(
      store.appendEvents(asSessionId(id), 1, [storeEvent(2, id)]),
    ).rejects.toThrow("Timed out acquiring JSONL advisory lock");
  });

  test("snapshots, the recovery rewrite and locks work up to the longest id a session file allows", async () => {
    for (const length of [225, 249]) {
      const dir = await makeTempDir();
      const id = "b".repeat(length);
      const sessionId = asSessionId(id);
      const store = new JsonlSessionStore({
        directory: dir,
        recoverTruncatedTail: true,
      });
      const session = await ContextSession.open({
        sessionId,
        store,
        provider: new MockProviderAdapter(),
        summarizer: new DeterministicSummarizer(),
        clock: new ManualClock(1_000),
        idGenerator: createSequentialIdGenerator(),
      });
      await session.updatePlan("Long ids", "R3-06");
      const seq = session.state.lastSeq;
      expect(await session.saveSnapshot()).not.toBeNull();
      expect((await store.loadSnapshot(sessionId))?.seq).toBe(seq);

      // A crash mid-append leaves a partial tail: the next append rewrites the file.
      const file = join(dir, `${id}.jsonl`);
      await writeFile(
        file,
        `${await readFile(file, "utf8")}{"partial":`,
        "utf8",
      );
      await store.appendEvents(sessionId, seq, [storeEvent(seq + 1, id)]);
      expect((await store.loadEvents(sessionId)).length).toBe(seq + 1);

      const names = await readdir(dir);
      expect(names).toContain(`${id}.jsonl`);
      expect(names.every((n) => Buffer.byteLength(n) <= 255)).toBe(true);
      expect(await store.listSessions()).toEqual([sessionId]);
    }
  });
});

describe("R3-07: a crash while the first append writes the header", () => {
  test("recovery mode treats a lone unterminated, unparseable header as an empty file", async () => {
    const dir = await makeTempDir();
    const id = "torn-header";
    const sessionId = asSessionId(id);
    const file = join(dir, `${id}.jsonl`);
    await writeFile(file, '{"cairnFormatVersion":1,"sessi', "utf8");

    const strict = new JsonlSessionStore({ directory: dir });
    await expect(strict.loadEvents(sessionId)).rejects.toThrow(
      "Corrupt JSONL header",
    );

    const recovering = new JsonlSessionStore({
      directory: dir,
      recoverTruncatedTail: true,
    });
    expect(await recovering.loadEvents(sessionId)).toEqual([]);
    await recovering.appendEvents(sessionId, 0, [storeEvent(1, id)]);
    expect((await strict.loadEvents(sessionId)).map((e) => e.seq)).toEqual([1]);

    // A session opens on a torn header too.
    const other = asSessionId("torn-open");
    await writeFile(join(dir, "torn-open.jsonl"), '{"cairnForm', "utf8");
    const session = await ContextSession.open({
      sessionId: other,
      store: recovering,
      provider: new MockProviderAdapter(),
      summarizer: new DeterministicSummarizer(),
      clock: new ManualClock(1_000),
      idGenerator: createSequentialIdGenerator(),
    });
    await session.updatePlan("Recovered", "R3-07");
    expect((await strict.loadEvents(other)).length).toBe(session.state.lastSeq);
  });

  test("recovery mode still rejects a terminated corrupt header or a wrong one", async () => {
    const dir = await makeTempDir();
    const recovering = new JsonlSessionStore({
      directory: dir,
      recoverTruncatedTail: true,
    });
    await writeFile(join(dir, "nl.jsonl"), '{"cairnFormatVersion":1,"se\n');
    await expect(recovering.loadEvents(asSessionId("nl"))).rejects.toThrow(
      "Corrupt JSONL header",
    );
    await writeFile(
      join(dir, "wrong.jsonl"),
      '{"cairnFormatVersion":1,"sessionId":"other"}',
    );
    await expect(recovering.loadEvents(asSessionId("wrong"))).rejects.toThrow(
      "Invalid JSONL header",
    );
  });
});

describe("R3-08: an append does not re-parse the whole log", () => {
  test("an unchanged file is validated without parsing its lines; a peer's append is still seen", async () => {
    const dir = await makeTempDir();
    const id = "big";
    const sessionId = asSessionId(id);
    const store = new JsonlSessionStore({ directory: dir });
    for (let seq = 1; seq <= 50; seq += 1) {
      await store.appendEvents(sessionId, seq - 1, [storeEvent(seq, id)]);
    }

    const parse = spyOn(JSON, "parse");
    try {
      await store.appendEvents(sessionId, 50, [storeEvent(51, id)]);
      expect(parse.mock.calls.length).toBe(0);
      await expect(
        store.appendEvents(sessionId, 50, [storeEvent(52, id)]),
      ).rejects.toThrow(ConcurrencyConflictError);
    } finally {
      parse.mockRestore();
    }

    // Another process (here: another store instance) appends: the cached count is stale
    // and must not be trusted.
    const peer = new JsonlSessionStore({ directory: dir });
    await peer.appendEvents(sessionId, 51, [storeEvent(52, id)]);
    await expect(
      store.appendEvents(sessionId, 51, [storeEvent(53, id)]),
    ).rejects.toThrow(ConcurrencyConflictError);
    await store.appendEvents(sessionId, 52, [storeEvent(53, id)]);
    expect((await peer.loadEvents(sessionId)).length).toBe(53);

    // A file replaced behind the store's back (new inode) is re-read too.
    const file = join(dir, `${id}.jsonl`);
    const lines = (await readFile(file, "utf8")).split("\n").slice(0, 11);
    await rm(file);
    await writeFile(file, `${lines.join("\n")}\n`, "utf8");
    await store.appendEvents(sessionId, 10, [storeEvent(11, id)]);
    expect((await store.loadEvents(sessionId)).length).toBe(11);
  });
});

describe("an unlocked read never returns part of one multi-event append", () => {
  function event(seq: number) {
    return {
      seq,
      eventId: `evt-${seq}`,
      sessionId: "half-batch",
      timestamp: 1_000 + seq,
      type: "PolicyUpdated",
      policy: {},
    };
  }

  test("a read while a writer holds the lock between two lines of its batch waits for the whole batch", async () => {
    const dir = await makeTempDir();
    const store = new JsonlSessionStore({ directory: dir });
    const sessionId = asSessionId("half-batch");
    await store.appendEvents(sessionId, 0, [event(1)] as never);
    const file = join(dir, "half-batch.jsonl");
    const lockPath = `${file}.lock`;

    // A peer mid-append: it holds the lock and has written the first of its two lines.
    await writeFile(
      lockPath,
      JSON.stringify({ pid: 1, token: "peer", createdAt: Date.now() }),
    );
    await writeFile(file, `${JSON.stringify(event(2))}\n`, { flag: "a" });

    const reading = store.loadEvents(sessionId);
    await new Promise((wake) => setTimeout(wake, 40));
    await writeFile(file, `${JSON.stringify(event(3))}\n`, { flag: "a" });
    await rm(lockPath);

    const seqs = (await reading).map((e) => e.seq);
    expect(seqs).toEqual([1, 2, 3]);
  });

  test("a read that a peer's append outgrew before it finished is read again", async () => {
    const dir = await makeTempDir();
    const store = new JsonlSessionStore({ directory: dir });
    const sessionId = asSessionId("half-batch");
    await store.appendEvents(sessionId, 0, [event(1)] as never);
    const file = join(dir, "half-batch.jsonl");
    // What a read caught mid-batch, after which the peer finished and released its lock:
    // the file is now longer than the text read, and no lock is held.
    const caughtMidBatch = `${await readFile(file, "utf8")}${JSON.stringify(event(2))}\n`;
    await writeFile(file, `${caughtMidBatch}${JSON.stringify(event(3))}\n`);
    const fsPromises = await import("node:fs/promises");
    const spy = spyOn(fsPromises, "readFile");
    spy.mockImplementationOnce((async () => caughtMidBatch) as never);
    try {
      const seqs = (await store.loadEvents(sessionId)).map((e) => e.seq);
      expect(seqs).toEqual([1, 2, 3]);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("Review 2026-12-24 R3-05: the recovery rewrite is fsynced", () => {
  function event(seq: number) {
    return {
      seq,
      eventId: `evt-${seq}`,
      sessionId: "torn",
      timestamp: 1_000 + seq,
      type: "PolicyUpdated",
      policy: {},
    } as never;
  }

  /** A session file whose last line was torn, and a recovering store over it. */
  async function tornLog() {
    const dir = await makeTempDir();
    const store = new JsonlSessionStore({
      directory: dir,
      recoverTruncatedTail: true,
    });
    const sessionId = asSessionId("torn");
    await store.appendEvents(sessionId, 0, [event(1), event(2)]);
    const file = join(dir, "torn.jsonl");
    const torn = `${await readFile(file, "utf8")}{"seq":3,"trunc`;
    await writeFile(file, torn);
    return { dir, store, sessionId, file, torn };
  }

  type SyncHook = (path: string) => Promise<void>;

  /** Spies on `open` so each opened handle's `sync` goes through `hook` first. */
  async function spyOnSync(hook: SyncHook) {
    const fsPromises = await import("node:fs/promises");
    const realOpen = fsPromises.open;
    const synced: string[] = [];
    const spy = spyOn(fsPromises, "open");
    spy.mockImplementation((async (path: string, ...rest: unknown[]) => {
      const handle = await (
        realOpen as (
          ...a: unknown[]
        ) => Promise<Awaited<ReturnType<typeof realOpen>>>
      )(path, ...rest);
      const realSync = handle.sync.bind(handle);
      handle.sync = async () => {
        synced.push(String(path));
        await hook(String(path));
        await realSync();
      };
      return handle;
    }) as never);
    return { spy, synced };
  }

  test("the temp file is synced before the rename and the directory after it; the rewrite lands", async () => {
    const { dir, store, sessionId } = await tornLog();
    const { spy, synced } = await spyOnSync(async () => {});
    try {
      await store.appendEvents(sessionId, 2, [event(3)]);
    } finally {
      spy.mockRestore();
    }
    expect(synced).toHaveLength(2);
    expect(synced[0]).toContain("torn.jsonl.tmp.");
    expect(synced[1]).toBe(dir);
    expect((await store.loadEvents(sessionId)).map((e) => e.seq)).toEqual([
      1, 2, 3,
    ]);
  });

  test("a failing file fsync aborts the rewrite and leaves the log as it was", async () => {
    const { dir, store, sessionId, file, torn } = await tornLog();
    const { spy } = await spyOnSync(async (path) => {
      if (path.includes(".tmp.")) throw new Error("EIO: fsync failed");
    });
    try {
      await expect(
        store.appendEvents(sessionId, 2, [event(3)]),
      ).rejects.toThrow("EIO: fsync failed");
    } finally {
      spy.mockRestore();
    }
    expect(await readFile(file, "utf8")).toBe(torn);
    expect(
      (await readdir(dir)).filter((name) => name.includes(".tmp.")),
    ).toEqual([]);
  });

  test("a directory fsync error after the rename landed never fails the append (review L3)", async () => {
    const { dir, store, sessionId } = await tornLog();
    const { spy } = await spyOnSync(async (path) => {
      if (path === dir) {
        throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
      }
    });
    try {
      await store.appendEvents(sessionId, 2, [event(3)]);
    } finally {
      spy.mockRestore();
    }
    expect((await store.loadEvents(sessionId)).map((e) => e.seq)).toEqual([
      1, 2, 3,
    ]);
    // The store goes on from the events it holds.
    await store.appendEvents(sessionId, 3, [event(4)]);
    expect((await store.loadEvents(sessionId)).map((e) => e.seq)).toEqual([
      1, 2, 3, 4,
    ]);
  });

  test("a directory fsync the platform doesn't support is ignored", async () => {
    for (const code of ["EISDIR", "EINVAL", "ENOTSUP", "EPERM"]) {
      const { dir, store, sessionId } = await tornLog();
      const { spy } = await spyOnSync(async (path) => {
        if (path === dir) {
          throw Object.assign(new Error(`${code}: not supported`), { code });
        }
      });
      try {
        await store.appendEvents(sessionId, 2, [event(3)]);
      } finally {
        spy.mockRestore();
      }
      expect((await store.loadEvents(sessionId)).map((e) => e.seq)).toEqual([
        1, 2, 3,
      ]);
    }
  });
});
