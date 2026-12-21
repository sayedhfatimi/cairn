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

type Hook = (op: string, path: string) => Promise<void>;
let hook: Hook | undefined;

async function fire(op: string, path: unknown): Promise<void> {
  if (hook !== undefined) {
    await hook(op, String(path));
  }
}

mock.module("node:fs/promises", () => ({
  ...real,
  default: real,
  readFile: async (...args: Parameters<typeof real.readFile>) => {
    await fire("readFile", args[0]);
    return real.readFile(...args);
  },
  rename: async (...args: Parameters<typeof real.rename>) => {
    await fire("rename", args[0]);
    return real.rename(...args);
  },
  unlink: async (...args: Parameters<typeof real.unlink>) => {
    await fire("unlink", args[0]);
    return real.unlink(...args);
  },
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
  hook = async (op, path) => {
    if (state.fired === 0 && path === guardPath && ops.includes(op)) {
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
    const peer = peerTakesGuardBefore(["readFile"], guardPath);
    await expect(
      store.appendEvents(asSessionId("s"), 0, [fakeEvent(1)]),
    ).rejects.toThrow(`Timed out acquiring JSONL advisory lock "${lockPath}".`);
    expect(peer.fired).toBe(1);
    expect(await real.readFile(guardPath, "utf8")).toBe(PEER_GUARD);
    expect(await real.readFile(lockPath, "utf8")).toBe("foreign");
  });
});
