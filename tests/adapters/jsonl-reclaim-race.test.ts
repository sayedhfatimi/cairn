import { afterEach, describe, expect, mock, test } from "bun:test";
import * as realFs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Deterministic interleavings for the JSONL `.lock.reclaim` guard (tracker B1): a peer
 * process is simulated by a one-shot hook that rewrites the guard file just before the
 * store's next filesystem call on it. `node:fs/promises` is replaced by a passthrough
 * whose hook is inactive unless a test arms it, so other test files are unaffected.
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
}));

const { JsonlSessionStore } = await import("../../src/adapters/jsonl/index.js");
const { asSessionId } = await import("../../src/core/index.js");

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
