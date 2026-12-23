import { afterEach, describe, expect, mock, test } from "bun:test";
import * as realFs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Deterministic interleavings for the JSONL `.lock.reclaim` guard (tracker B1): a peer
 * process is simulated by a one-shot hook that rewrites the guard file just before the
 * store's next filesystem call on it. The same hook simulates an append finishing between
 * an unlocked `loadEvents` read and its locked re-read (tracker B14). `node:fs/promises`
 * is replaced by a passthrough whose hook is inactive unless a test arms it, so other
 * test files are unaffected.
 */
const real = { ...realFs };

type Hook = (
  op: string,
  path: string,
  phase: "before" | "after",
) => Promise<void>;
let hook: Hook | undefined;

/** Runs `call` between the armed hook's "before" and "after" phases (if armed). */
async function hooked<T>(op: string, path: unknown, call: () => Promise<T>) {
  await hook?.(op, String(path), "before");
  try {
    return await call();
  } finally {
    await hook?.(op, String(path), "after");
  }
}

mock.module("node:fs/promises", () => ({
  ...real,
  default: real,
  readFile: (...args: Parameters<typeof real.readFile>) =>
    hooked("readFile", args[0], () => real.readFile(...args)),
  rename: (...args: Parameters<typeof real.rename>) =>
    hooked("rename", args[0], () => real.rename(...args)),
  unlink: (...args: Parameters<typeof real.unlink>) =>
    hooked("unlink", args[0], () => real.unlink(...args)),
  stat: (...args: Parameters<typeof real.stat>) =>
    hooked("stat", args[0], () => real.stat(...args)),
  appendFile: (...args: Parameters<typeof real.appendFile>) =>
    hooked("appendFile", args[0], () => real.appendFile(...args)),
  open: (...args: Parameters<typeof real.open>) =>
    hooked(`open:${String(args[1])}`, args[0], () => real.open(...args)),
}));

const { JsonlSessionStore } = await import("../../src/adapters/jsonl/index.js");
const { asSessionId, ConcurrencyConflictError, InvariantViolationError } =
  await import("../../src/core/index.js");

const tempDirs: string[] = [];
const OLD = new Date(Date.now() - 3_600_000);
const PEER_GUARD = JSON.stringify({
  pid: 1,
  token: "peer-token",
  createdAt: 1,
});

afterEach(async () => {
  hook = undefined;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await real.rm(dir, { recursive: true, force: true });
    }
  }
});

/** A stale foreign lock and an abandoned (old) guard, as a crashed reclaimer leaves them. */
async function wedgedDir(): Promise<{
  dir: string;
  lockPath: string;
  guardPath: string;
}> {
  const dir = await real.mkdtemp(join(tmpdir(), "cairn-reclaim-race-"));
  tempDirs.push(dir);
  const lockPath = join(dir, "s.jsonl.lock");
  const guardPath = `${lockPath}.reclaim`;
  await real.writeFile(lockPath, "foreign", "utf8");
  await real.utimes(lockPath, OLD, OLD);
  await real.writeFile(guardPath, "", "utf8");
  await real.utimes(guardPath, OLD, OLD);
  return { dir, lockPath, guardPath };
}

/** Arms a one-shot hook: before the first matching call on `guardPath`, a peer replaces the guard. */
function peerTakesGuardBefore(ops: readonly string[], guardPath: string) {
  const state = { fired: 0 };
  hook = async (op, path, phase) => {
    if (
      phase === "before" &&
      state.fired === 0 &&
      path === guardPath &&
      ops.includes(op)
    ) {
      state.fired += 1;
      await real.rm(guardPath, { force: true });
      await real.writeFile(guardPath, PEER_GUARD, "utf8");
    }
  };
  return state;
}

function fakeEvent(seq: number) {
  return {
    eventId: `e${seq}`,
    seq,
    timestamp: 1_000 + seq,
    type: "TurnRecorded",
    sessionId: "s",
  } as never;
}

describe("JsonlSessionStore .lock.reclaim races (tracker B1)", () => {
  test("a peer's fresh guard that replaces the abandoned one just before its removal is kept, and the lock is not touched", async () => {
    const { lockPath, guardPath } = await wedgedDir();
    const store = new JsonlSessionStore({
      directory: join(lockPath, ".."),
      lockMaxRetries: 2,
      lockRetryDelayMs: 1,
      lockStaleMs: 60_000,
    });
    const peer = peerTakesGuardBefore(["rename", "unlink"], guardPath);
    await expect(
      store.appendEvents(asSessionId("s"), 0, [fakeEvent(1)]),
    ).rejects.toThrow(`Timed out acquiring JSONL advisory lock "${lockPath}".`);
    expect(peer.fired).toBe(1);
    expect(await real.readFile(guardPath, "utf8")).toBe(PEER_GUARD);
    expect(await real.readFile(lockPath, "utf8")).toBe("foreign");
    expect((await real.readdir(join(lockPath, ".."))).sort()).toEqual([
      "s.jsonl.lock",
      "s.jsonl.lock.reclaim",
    ]);
  });

  test("a guard taken over before the token check stops the reclaim: the lock and the peer's guard are left alone", async () => {
    const { lockPath, guardPath } = await wedgedDir();
    const store = new JsonlSessionStore({
      directory: join(lockPath, ".."),
      lockMaxRetries: 2,
      lockRetryDelayMs: 1,
      lockStaleMs: 60_000,
    });
    // Arms on the token-check read: the first read of the guard once it holds our token
    // (earlier reads see the abandoned, empty guard).
    const peer = { fired: 0 };
    hook = async (op, path, phase) => {
      if (
        phase !== "before" ||
        op !== "readFile" ||
        path !== guardPath ||
        peer.fired > 0
      ) {
        return;
      }
      const content = await real.readFile(guardPath, "utf8").catch(() => "");
      if (content.includes("token")) {
        peer.fired += 1;
        await real.rm(guardPath, { force: true });
        await real.writeFile(guardPath, PEER_GUARD, "utf8");
      }
    };
    await expect(
      store.appendEvents(asSessionId("s"), 0, [fakeEvent(1)]),
    ).rejects.toThrow(`Timed out acquiring JSONL advisory lock "${lockPath}".`);
    expect(peer.fired).toBe(1);
    expect(await real.readFile(guardPath, "utf8")).toBe(PEER_GUARD);
    expect(await real.readFile(lockPath, "utf8")).toBe("foreign");
    expect((await real.readdir(join(lockPath, ".."))).sort()).toEqual([
      "s.jsonl.lock",
      "s.jsonl.lock.reclaim",
    ]);
  });

  test("our own guard, captured by a peer's mistaken rename and put back after we gave it up, is adopted on the next attempt", async () => {
    const { dir, guardPath } = await wedgedDir();
    const store = new JsonlSessionStore({
      directory: dir,
      lockMaxRetries: 20,
      lockRetryDelayMs: 5,
      lockStaleMs: 60_000,
    });
    // Peer Q judged the abandoned guard aged earlier; after we took our own fresh guard
    // it renames that guard away just before our token check, and links it back only
    // after our token check and our cleanup check have both missed it.
    const capturedPath = `${guardPath}.tmp.999.peer`;
    const state = {
      phase: "idle" as "idle" | "captured" | "restored",
      reads: 0,
    };
    hook = async (op, path, phase) => {
      if (op !== "readFile" || path !== guardPath) {
        return;
      }
      if (phase === "before" && state.phase === "idle") {
        const content = await real.readFile(guardPath, "utf8").catch(() => "");
        if (content.includes("token")) {
          await real.rename(guardPath, capturedPath);
          state.phase = "captured";
        }
      } else if (phase === "after" && state.phase === "captured") {
        state.reads += 1;
        if (state.reads === 2) {
          await real.link(capturedPath, guardPath);
          await real.unlink(capturedPath);
          state.phase = "restored";
        }
      }
    };
    await store.appendEvents(asSessionId("s"), 0, [fakeEvent(1)]);
    expect(state.phase).toBe("restored");
    expect((await real.readdir(dir)).sort()).toEqual(["s.jsonl"]);
  });

  test("our guard, captured during our own cleanup and put back after it, is removed once the lock is acquired", async () => {
    const { dir, guardPath } = await wedgedDir();
    const store = new JsonlSessionStore({
      directory: dir,
      lockMaxRetries: 5,
      lockRetryDelayMs: 1,
      lockStaleMs: 60_000,
    });
    // Reads of the guard while it holds our token: the 1st is the token check (left
    // alone); before the 2nd (our cleanup check) a peer renames it away by mistake, and
    // links it back right after, when we have already moved on.
    const capturedPath = `${guardPath}.tmp.999.peer`;
    const state = { ownReads: 0, restored: false };
    hook = async (op, path, phase) => {
      if (op !== "readFile" || path !== guardPath) {
        return;
      }
      if (phase === "before") {
        const content = await real.readFile(guardPath, "utf8").catch(() => "");
        if (content.includes("token")) {
          state.ownReads += 1;
          if (state.ownReads === 2) {
            await real.rename(guardPath, capturedPath);
          }
        }
      } else if (state.ownReads === 2 && !state.restored) {
        state.restored = true;
        await real.link(capturedPath, guardPath);
        await real.unlink(capturedPath);
      }
    };
    await store.appendEvents(asSessionId("s"), 0, [fakeEvent(1)]);
    expect(state.restored).toBe(true);
    expect((await real.readdir(dir)).sort()).toEqual(["s.jsonl"]);
  });

  test("a leftover guard capture file is never listed as a session and blocks nothing", async () => {
    const { dir, guardPath } = await wedgedDir();
    await real.writeFile(`${guardPath}.tmp.123.abcdefgh`, "", "utf8");
    const store = new JsonlSessionStore({
      directory: dir,
      lockMaxRetries: 3,
      lockRetryDelayMs: 1,
      lockStaleMs: 1_000,
    });
    await store.appendEvents(asSessionId("s"), 0, [fakeEvent(1)]);
    expect(await store.listSessions()).toEqual([asSessionId("s")]);
    expect((await real.readdir(dir)).sort()).toEqual([
      "s.jsonl",
      "s.jsonl.lock.reclaim.tmp.123.abcdefgh",
    ]);
  });
});

describe("JsonlSessionStore loadEvents against an in-flight append (tracker B14)", () => {
  const HEADER = JSON.stringify({ cairnFormatVersion: 1, sessionId: "s" });
  const E1 = JSON.stringify(fakeEvent(1));
  const E2 = JSON.stringify(fakeEvent(2));
  const PEER_LOCK = JSON.stringify({
    pid: 1,
    token: "writer-token",
    createdAt: 1,
  });

  /** A session file whose last line is the first half of event 2, unterminated. */
  async function midAppendDir(): Promise<{
    dir: string;
    file: string;
    lockPath: string;
  }> {
    const dir = await real.mkdtemp(join(tmpdir(), "cairn-partial-tail-"));
    tempDirs.push(dir);
    const file = join(dir, "s.jsonl");
    await real.writeFile(file, `${HEADER}\n${E1}\n${E2.slice(0, 20)}`, "utf8");
    return { dir, file, lockPath: `${file}.lock` };
  }

  test("a partial last line seen without the lock is re-read under it once the writer finishes", async () => {
    const { dir, file, lockPath } = await midAppendDir();
    // After the store's first (unlocked) read, the writer completes the line but keeps its
    // lock for a while longer; the store's second read must wait for it and hold the lock.
    const reads: { lockAtRead: string | undefined }[] = [];
    let release: Promise<void> = Promise.resolve();
    hook = async (op, path, phase) => {
      if (op !== "readFile" || path !== file) {
        return;
      }
      if (phase === "before") {
        reads.push({
          lockAtRead: await real
            .readFile(lockPath, "utf8")
            .catch(() => undefined),
        });
      } else if (reads.length === 1) {
        await real.appendFile(file, `${E2.slice(20)}\n`, "utf8");
        release = new Promise((done) => {
          setTimeout(() => {
            void real.unlink(lockPath).then(done);
          }, 30);
        });
      }
    };
    for (const recoverTruncatedTail of [false, true]) {
      reads.length = 0;
      await real.writeFile(
        file,
        `${HEADER}\n${E1}\n${E2.slice(0, 20)}`,
        "utf8",
      );
      // The writer holds the lock while its append is in flight.
      await real.writeFile(lockPath, PEER_LOCK, "utf8");
      const store = new JsonlSessionStore({
        directory: dir,
        recoverTruncatedTail,
        lockMaxRetries: 1_000,
        lockRetryDelayMs: 1,
      });
      expect(await store.loadEvents(asSessionId("s"))).toEqual([
        fakeEvent(1),
        fakeEvent(2),
      ]);
      await release;
      expect(reads).toHaveLength(2);
      // First read: unlocked, while the writer held its lock.
      expect(reads[0]?.lockAtRead).toBe(PEER_LOCK);
      // Second read: under the store's own lock, taken after the writer released its own.
      const owner = JSON.parse(reads[1]?.lockAtRead ?? "null") as {
        pid?: number;
        token?: string;
      } | null;
      expect(owner?.pid).toBe(process.pid);
      expect(owner?.token).not.toBe("writer-token");
      expect(await real.readdir(dir)).toEqual(["s.jsonl"]);
    }
  });

  test("a partial last line still there under the lock follows today's rules", async () => {
    const { dir, file } = await midAppendDir();
    const strict = new JsonlSessionStore({ directory: dir });
    const recovering = new JsonlSessionStore({
      directory: dir,
      recoverTruncatedTail: true,
    });
    await expect(strict.loadEvents(asSessionId("s"))).rejects.toThrow(
      `Corrupt JSONL event on line 3 of "${file}".`,
    );
    expect(await recovering.loadEvents(asSessionId("s"))).toEqual([
      fakeEvent(1),
    ]);
    expect(await real.readdir(dir)).toEqual(["s.jsonl"]);
  });

  test("when the lock cannot be taken, the first read is judged by today's rules, never a lock timeout", async () => {
    const { dir, file, lockPath } = await midAppendDir();
    // A fresh lock that is never released (e.g. a crashed writer, not yet stale).
    await real.writeFile(lockPath, PEER_LOCK, "utf8");
    const options = {
      directory: dir,
      lockMaxRetries: 2,
      lockRetryDelayMs: 1,
      lockStaleMs: 60_000,
    };
    const strict = new JsonlSessionStore(options);
    const recovering = new JsonlSessionStore({
      ...options,
      recoverTruncatedTail: true,
    });
    await expect(strict.loadEvents(asSessionId("s"))).rejects.toThrow(
      new InvariantViolationError(
        `Corrupt JSONL event on line 3 of "${file}".`,
      ),
    );
    expect(await recovering.loadEvents(asSessionId("s"))).toEqual([
      fakeEvent(1),
    ]);
    expect(await real.readFile(lockPath, "utf8")).toBe(PEER_LOCK);
    expect((await real.readdir(dir)).sort()).toEqual([
      "s.jsonl",
      "s.jsonl.lock",
    ]);
  });

  test("a complete or newline-terminated last line is read without the lock when no append is in progress", async () => {
    const dir = await real.mkdtemp(join(tmpdir(), "cairn-partial-tail-"));
    tempDirs.push(dir);
    const file = join(dir, "s.jsonl");
    const lockPath = `${file}.lock`;
    const lockAttempts: string[] = [];
    hook = async (op, path, phase) => {
      if (phase === "before" && op.startsWith("open:") && path === lockPath) {
        lockAttempts.push(op);
      }
    };
    const store = new JsonlSessionStore({ directory: dir });
    for (const text of [
      `${HEADER}\n${E1}\n${E2}\n`,
      `${HEADER}\n${E1}\n${E2}`,
      `${HEADER}\n${E1}\n${E2}\n   `,
    ]) {
      await real.writeFile(file, text, "utf8");
      expect(await store.loadEvents(asSessionId("s"))).toEqual([
        fakeEvent(1),
        fakeEvent(2),
      ]);
    }
    expect(lockAttempts).toEqual([]);
    expect(await real.readdir(dir)).toEqual(["s.jsonl"]);
  });

  test("a complete tail while a peer's fresh lock is never released: the reader waits a short budget, then returns its first read", async () => {
    const dir = await real.mkdtemp(join(tmpdir(), "cairn-partial-tail-"));
    tempDirs.push(dir);
    const file = join(dir, "s.jsonl");
    const lockPath = `${file}.lock`;
    await real.writeFile(file, `${HEADER}\n${E1}\n${E2}\n`, "utf8");
    // A crashed writer's lock, not yet stale.
    await real.writeFile(lockPath, PEER_LOCK, "utf8");
    let lockAttempts = 0;
    let fileReads = 0;
    hook = async (op, path, phase) => {
      if (phase !== "before") return;
      if (op === "open:wx" && path === lockPath) lockAttempts += 1;
      if (op === "readFile" && path === file) fileReads += 1;
    };
    // Writer defaults: 50 retries, 10 ms apart. A reader gets a fifth of the retries.
    const store = new JsonlSessionStore({ directory: dir });
    expect(await store.loadEvents(asSessionId("s"))).toEqual([
      fakeEvent(1),
      fakeEvent(2),
    ]);
    expect(lockAttempts).toBe(11);
    expect(fileReads).toBe(1);
    expect(await real.readFile(lockPath, "utf8")).toBe(PEER_LOCK);
  });

  test("a newline-terminated read while a writer holds the lock waits for it (the batch may be half written)", async () => {
    const dir = await real.mkdtemp(join(tmpdir(), "cairn-partial-tail-"));
    tempDirs.push(dir);
    const file = join(dir, "s.jsonl");
    const lockPath = `${file}.lock`;
    // The writer holds its lock and has written event 1 of its two-event batch.
    await real.writeFile(file, `${HEADER}\n${E1}\n`, "utf8");
    await real.writeFile(lockPath, PEER_LOCK, "utf8");
    let finished: Promise<void> = Promise.resolve();
    hook = async (op, path, phase) => {
      if (op === "readFile" && path === file && phase === "after") {
        hook = undefined;
        finished = (async () => {
          await new Promise((wake) => setTimeout(wake, 30));
          await real.appendFile(file, `${E2}\n`, "utf8");
          await real.unlink(lockPath);
        })();
      }
    };
    const store = new JsonlSessionStore({
      directory: dir,
      lockMaxRetries: 1_000,
      lockRetryDelayMs: 1,
    });
    expect(await store.loadEvents(asSessionId("s"))).toEqual([
      fakeEvent(1),
      fakeEvent(2),
    ]);
    await finished;
    expect(await real.readdir(dir)).toEqual(["s.jsonl"]);
  });

  test("a newline-terminated read the file outgrew after the writer released its lock is read again", async () => {
    const dir = await real.mkdtemp(join(tmpdir(), "cairn-partial-tail-"));
    tempDirs.push(dir);
    const file = join(dir, "s.jsonl");
    await real.writeFile(file, `${HEADER}\n${E1}\n`, "utf8");
    // The read ends after event 1; the writer then appends event 2 and releases its lock
    // before the store looks for the lock.
    hook = async (op, path, phase) => {
      if (op === "readFile" && path === file && phase === "after") {
        hook = undefined;
        await real.appendFile(file, `${E2}\n`, "utf8");
      }
    };
    const store = new JsonlSessionStore({ directory: dir });
    expect(await store.loadEvents(asSessionId("s"))).toEqual([
      fakeEvent(1),
      fakeEvent(2),
    ]);
  });
});

describe("JsonlSessionStore append record vs a peer during a stall (R3-08 review)", () => {
  test("a peer's append landing between our write and our stat is never hidden by the remembered count", async () => {
    const dir = await real.mkdtemp(join(tmpdir(), "cairn-append-stall-"));
    tempDirs.push(dir);
    const file = join(dir, "s.jsonl");
    const store = new JsonlSessionStore({ directory: dir });
    await store.appendEvents(asSessionId("s"), 0, [fakeEvent(1)]);
    // While our second append is between its write and its stat (a stall of lockStaleMs
    // or more), a peer reclaims the lock and appends event 3.
    let fired = false;
    hook = async (op, path, phase) => {
      if (op === "appendFile" && path === file && phase === "after" && !fired) {
        fired = true;
        await real.appendFile(file, `${JSON.stringify(fakeEvent(3))}\n`);
      }
    };
    await store.appendEvents(asSessionId("s"), 1, [fakeEvent(2)]);
    hook = undefined;
    await expect(
      store.appendEvents(asSessionId("s"), 2, [fakeEvent(3)]),
    ).rejects.toThrow(ConcurrencyConflictError);
    expect(
      (await store.loadEvents(asSessionId("s"))).map((e) => e.seq),
    ).toEqual([1, 2, 3]);
  });
});

describe("JsonlSessionStore abandoned guard: only ENOENT counts as removed (R3-06 review)", () => {
  for (const failingOp of ["stat", "rename"] as const) {
    test(`a guard whose ${failingOp} fails with EPERM is waited out, not treated as removed`, async () => {
      const { dir, lockPath, guardPath } = await wedgedDir();
      let guardTakes = 0;
      hook = async (op, path, phase) => {
        if (path !== guardPath || phase !== "before") return;
        if (op === "open:wx") guardTakes += 1;
        if (op === failingOp) {
          throw Object.assign(new Error(`EPERM: ${op} ${path}`), {
            code: "EPERM",
          });
        }
      };
      const store = new JsonlSessionStore({
        directory: dir,
        lockMaxRetries: 0,
        lockRetryDelayMs: 1,
      });
      await expect(
        store.appendEvents(asSessionId("s"), 0, [fakeEvent(1)]),
      ).rejects.toThrow("Timed out acquiring JSONL advisory lock");
      hook = undefined;
      // One attempt to take the guard; a guard read as "removed" would be tried again.
      expect(guardTakes).toBe(1);
      expect(await real.readFile(lockPath, "utf8")).toBe("foreign");
      expect(await real.readFile(guardPath, "utf8")).toBe("");
    });
  }
});

describe("JsonlSessionStore append record vs a peer before our write (R3-08 review 2)", () => {
  test("a peer's append between the count check and our write is never hidden by the remembered count", async () => {
    const dir = await real.mkdtemp(join(tmpdir(), "cairn-append-early-peer-"));
    tempDirs.push(dir);
    const file = join(dir, "s.jsonl");
    const store = new JsonlSessionStore({ directory: dir });
    await store.appendEvents(asSessionId("s"), 0, [fakeEvent(1)]);
    // The first stat of the next append checks the remembered count; right after it, a
    // peer (that reclaimed the lock during a stall) appends.
    let stats = 0;
    hook = async (op, path, phase) => {
      if (op === "stat" && path === file && phase === "before") {
        stats += 1;
        if (stats === 2) {
          await real.appendFile(file, `${JSON.stringify(fakeEvent(2))}\n`);
        }
      }
    };
    await store.appendEvents(asSessionId("s"), 1, [fakeEvent(2)]);
    hook = undefined;
    await expect(
      store.appendEvents(asSessionId("s"), 2, [fakeEvent(3)]),
    ).rejects.toThrow(ConcurrencyConflictError);
    expect(
      (await real.readFile(file, "utf8"))
        .trim()
        .split("\n")
        .map((l) => (JSON.parse(l) as { seq?: number }).seq ?? "hdr"),
    ).toEqual(["hdr", 1, 2, 2]);
  });
});

describe("JsonlSessionStore lock budgets: a reader waits no longer than a writer (shorter for larger budgets), writers keep the full budget", () => {
  const PEER_LOCK = JSON.stringify({
    pid: 1,
    token: "writer-token",
    createdAt: 1,
  });

  /** A session file plus a peer's fresh lock that is never released; counts lock attempts. */
  async function heldLockDir(tail: string): Promise<{
    dir: string;
    attempts: () => number;
  }> {
    const dir = await real.mkdtemp(join(tmpdir(), "cairn-lock-budget-"));
    tempDirs.push(dir);
    const file = join(dir, "s.jsonl");
    const lockPath = `${file}.lock`;
    await real.writeFile(
      file,
      `${JSON.stringify({ cairnFormatVersion: 1, sessionId: "s" })}\n${JSON.stringify(fakeEvent(1))}\n${tail}`,
      "utf8",
    );
    await real.writeFile(lockPath, PEER_LOCK, "utf8");
    let count = 0;
    hook = async (op, path, phase) => {
      if (phase === "before" && op === "open:wx" && path === lockPath) {
        count += 1;
      }
    };
    return { dir, attempts: () => count };
  }

  test("appendEvents and saveSnapshot make lockMaxRetries + 1 attempts before timing out", async () => {
    const { dir, attempts } = await heldLockDir("");
    const store = new JsonlSessionStore({
      directory: dir,
      lockMaxRetries: 10,
      lockRetryDelayMs: 1,
    });
    await expect(
      store.appendEvents(asSessionId("s"), 1, [fakeEvent(2)]),
    ).rejects.toThrow("Timed out acquiring JSONL advisory lock");
    expect(attempts()).toBe(11);
    await expect(
      store.saveSnapshot({ sessionId: "s", seq: 1 } as never),
    ).rejects.toThrow("Timed out acquiring JSONL advisory lock");
    expect(attempts()).toBe(22);
  });

  test.each([
    [0.5, 1, 1],
    [0, 1, 1],
    [-1, 0, 0],
    [-3, 0, 0],
    [2, 2, 3],
  ])(
    "a reader never makes more lock attempts than a writer (lockMaxRetries %p: reader %p, writer %p)",
    async (lockMaxRetries, readerAttempts, writerAttempts) => {
      const { dir, attempts } = await heldLockDir(
        JSON.stringify(fakeEvent(2)).slice(0, 10),
      );
      const options = { directory: dir, lockMaxRetries, lockRetryDelayMs: 1 };
      const reader = new JsonlSessionStore({
        ...options,
        recoverTruncatedTail: true,
      });
      expect(
        (await reader.loadEvents(asSessionId("s"))).map((e) => e.seq),
      ).toEqual([1]);
      expect(attempts()).toBe(readerAttempts);
      const writer = new JsonlSessionStore(options);
      await expect(
        writer.appendEvents(asSessionId("s"), 1, [fakeEvent(2)]),
      ).rejects.toThrow("Timed out acquiring JSONL advisory lock");
      expect(attempts()).toBe(readerAttempts + writerAttempts);
    },
  );
});
