import {
  access,
  appendFile,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  asSessionId,
  CAIRN_SCHEMA_VERSION,
  type CanonicalEvent,
  ConcurrencyConflictError,
  InvariantViolationError,
  type LoadEventsOptions,
  type SessionId,
  type SessionStateSnapshot,
  type SessionStore,
} from "../../core/index.js";
import { isJsonObject, parseSnapshotJson } from "../shared/store.js";

export const JSONL_ADAPTER_ID = "jsonl" as const;

export const JSONL_FORMAT_VERSION = CAIRN_SCHEMA_VERSION;

export interface JsonlSessionHeader {
  readonly cairnFormatVersion: typeof JSONL_FORMAT_VERSION;
  readonly sessionId: SessionId;
}

export interface JsonlSessionStoreOptions {
  readonly directory: string;
  /**
   * When true, ignores a single partially flushed/unparseable final line (e.g. after a mid-write crash)
   * while still throwing on mid-file corruption or invalid headers. Defaults to false (strict).
   */
  readonly recoverTruncatedTail?: boolean;
  /** Maximum retries waiting for an advisory `.lock` file before failing (default 50). */
  readonly lockMaxRetries?: number;
  /** Delay between lock acquisition retries in ms (default 10). */
  readonly lockRetryDelayMs?: number;
  /**
   * Age in ms after which an abandoned `.lock` file (e.g. from a SIGKILL/OOM crash)
   * is considered stale and safely reclaimed (default 30,000ms).
   */
  readonly lockStaleMs?: number;
}

const SAFE_SESSION_FILENAME = /^[A-Za-z0-9._-]+$/;

/** On-disk names: `<sessionId>.jsonl`, `<sessionId>.snapshot.json`, `<file>.lock`, `<lock>.reclaim`. */
const SESSION_FILE_EXT = ".jsonl";
const SNAPSHOT_FILE_EXT = ".snapshot.json";
const LOCK_FILE_SUFFIX = ".lock";
const RECLAIM_LOCK_SUFFIX = ".reclaim";

/** A session id usable as a file stem: `[A-Za-z0-9._-]` only, not `.`, and no `..` anywhere. */
function isSafeSessionFileStem(stem: string): boolean {
  return (
    SAFE_SESSION_FILENAME.test(stem) &&
    stem !== "." &&
    stem !== ".." &&
    !stem.includes("..")
  );
}

function errnoCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException).code;
}

function delay(ms: number): Promise<void> {
  return new Promise((res) => {
    setTimeout(res, ms);
  });
}

export class JsonlSessionStore implements SessionStore {
  private readonly directory: string;
  private readonly recoverTruncatedTail: boolean;
  private readonly lockMaxRetries: number;
  private readonly lockRetryDelayMs: number;
  private readonly lockStaleMs: number;
  private readonly writeQueues = new Map<SessionId, Promise<void>>();

  constructor(options: JsonlSessionStoreOptions) {
    this.directory = resolve(options.directory);
    this.recoverTruncatedTail = options.recoverTruncatedTail ?? false;
    this.lockMaxRetries = options.lockMaxRetries ?? 50;
    this.lockRetryDelayMs = options.lockRetryDelayMs ?? 10;
    this.lockStaleMs = options.lockStaleMs ?? 30_000;
  }

  private sessionFilePath(sessionId: SessionId): string {
    if (!isSafeSessionFileStem(sessionId)) {
      throw new InvariantViolationError(
        `Unsafe SessionId for JsonlSessionStore filename: "${sessionId}".`,
      );
    }
    return join(this.directory, `${sessionId}${SESSION_FILE_EXT}`);
  }

  private snapshotFilePath(sessionId: SessionId): string {
    const basePath = this.sessionFilePath(sessionId);
    return `${basePath.slice(0, -SESSION_FILE_EXT.length)}${SNAPSHOT_FILE_EXT}`;
  }

  private async withFileLock<T>(
    filePath: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const lockPath = `${filePath}${LOCK_FILE_SUFFIX}`;
    await mkdir(this.directory, { recursive: true });

    const lockToken = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const reclaimLockPath = `${lockPath}${RECLAIM_LOCK_SUFFIX}`;
    const staleEnabled =
      Number.isFinite(this.lockStaleMs) && this.lockStaleMs > 0;

    let acquired = false;
    for (let attempt = 0; attempt <= this.lockMaxRetries; attempt += 1) {
      try {
        const handle = await open(lockPath, "wx");
        try {
          await handle.writeFile(
            JSON.stringify({
              pid: process.pid,
              token: lockToken,
              createdAt: Date.now(),
            }),
            "utf8",
          );
        } catch (writeErr) {
          await handle.close().catch(() => undefined);
          await unlink(lockPath).catch(() => undefined);
          throw writeErr;
        }
        await handle.close();
        acquired = true;
        break;
      } catch (err) {
        const code = errnoCode(err);
        if (code !== "EEXIST") {
          throw err;
        }
        // Reclaim stale lock files safely using an atomic reclaim guard to avoid
        // two processes racing to unlink each other's freshly acquired lock.
        if (staleEnabled) {
          try {
            const st = await stat(lockPath);
            if (Date.now() - st.mtimeMs >= this.lockStaleMs) {
              let reclaimAcquired = false;
              try {
                const rh = await open(reclaimLockPath, "wx");
                await rh.close();
                reclaimAcquired = true;
                const recheck = await stat(lockPath);
                if (Date.now() - recheck.mtimeMs >= this.lockStaleMs) {
                  await unlink(lockPath);
                }
              } catch {
                // Another process is reclaiming or lock already changed; retry cleanly.
              } finally {
                if (reclaimAcquired) {
                  await unlink(reclaimLockPath).catch(() => undefined);
                }
              }
              continue;
            }
          } catch {
            // Lock may have been released concurrently; retry immediately.
            continue;
          }
        }
        if (attempt < this.lockMaxRetries) {
          await delay(this.lockRetryDelayMs);
        }
      }
    }

    if (!acquired) {
      throw new InvariantViolationError(
        `Timed out acquiring JSONL advisory lock "${lockPath}".`,
      );
    }

    try {
      return await fn();
    } finally {
      try {
        const content = await readFile(lockPath, "utf8");
        if (content.includes(lockToken)) {
          await unlink(lockPath);
        }
      } catch {
        // Ignore if already removed
      }
    }
  }

  async listSessions(): Promise<readonly SessionId[]> {
    let entries: string[];
    try {
      entries = await readdir(this.directory);
    } catch (err) {
      const code = errnoCode(err);
      if (code === "ENOENT") {
        return [];
      }
      throw err;
    }

    const sessions: SessionId[] = [];
    for (const entry of entries) {
      if (!entry.endsWith(SESSION_FILE_EXT)) continue;
      const base = entry.slice(0, -SESSION_FILE_EXT.length);
      if (isSafeSessionFileStem(base)) {
        sessions.push(asSessionId(base));
      }
    }
    sessions.sort();
    return sessions;
  }

  async exists(sessionId: SessionId): Promise<boolean> {
    const filePath = this.sessionFilePath(sessionId);
    try {
      await access(filePath);
      return true;
    } catch {
      return false;
    }
  }

  private async readSessionFile(sessionId: SessionId): Promise<{
    readonly hasHeader: boolean;
    readonly events: readonly CanonicalEvent[];
    readonly hadTruncatedTail: boolean;
    readonly endsWithNewline: boolean;
  }> {
    const filePath = this.sessionFilePath(sessionId);
    let raw: string;
    try {
      raw = await readFile(filePath, "utf8");
    } catch (err) {
      const code = errnoCode(err);
      if (code === "ENOENT") {
        return {
          hasHeader: false,
          events: [],
          hadTruncatedTail: false,
          endsWithNewline: true,
        };
      }
      throw err;
    }

    const endsWithNewline = raw.length === 0 || raw.endsWith("\n");
    const lines = raw
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    if (lines.length === 0) {
      return {
        hasHeader: false,
        events: [],
        hadTruncatedTail: false,
        endsWithNewline,
      };
    }

    const headerLine = lines[0];
    let header: unknown;
    try {
      header = JSON.parse(headerLine ?? "");
    } catch {
      throw new InvariantViolationError(
        `Corrupt JSONL header on line 1 of "${filePath}".`,
      );
    }

    if (
      !isJsonObject(header) ||
      header.cairnFormatVersion !== JSONL_FORMAT_VERSION ||
      header.sessionId !== sessionId
    ) {
      throw new InvariantViolationError(
        `Invalid JSONL header in "${filePath}": expected cairnFormatVersion=${JSONL_FORMAT_VERSION} and sessionId="${sessionId}".`,
      );
    }

    const events: CanonicalEvent[] = [];
    let hadTruncatedTail = false;
    for (let i = 1; i < lines.length; i += 1) {
      const line = lines[i] ?? "";
      const isLastLine = i === lines.length - 1;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        if (this.recoverTruncatedTail && isLastLine) {
          hadTruncatedTail = true;
          break;
        }
        throw new InvariantViolationError(
          `Corrupt JSONL event on line ${i + 1} of "${filePath}".`,
        );
      }
      if (!isJsonObject(parsed)) {
        if (this.recoverTruncatedTail && isLastLine) {
          hadTruncatedTail = true;
          break;
        }
        throw new InvariantViolationError(
          `Expected JSON object on line ${i + 1} of "${filePath}".`,
        );
      }
      // Stored lines are trusted as canonical events (shape is not re-validated here).
      events.push(parsed as unknown as CanonicalEvent);
    }

    return {
      hasHeader: true,
      events,
      hadTruncatedTail,
      endsWithNewline,
    };
  }

  async loadEvents(
    sessionId: SessionId,
    options?: LoadEventsOptions,
  ): Promise<readonly CanonicalEvent[]> {
    const { events } = await this.readSessionFile(sessionId);
    const afterSeq = options?.afterSeq;
    if (afterSeq !== undefined) {
      return events.filter((e) => e.seq > afterSeq);
    }
    return events;
  }

  async loadSnapshot(
    sessionId: SessionId,
  ): Promise<SessionStateSnapshot | null> {
    const snapPath = this.snapshotFilePath(sessionId);
    let raw: string;
    try {
      raw = await readFile(snapPath, "utf8");
    } catch (err) {
      const code = errnoCode(err);
      if (code === "ENOENT") {
        return null;
      }
      throw err;
    }

    // Corrupt or truncated snapshot never blocks canonical event replay.
    return parseSnapshotJson(raw, sessionId);
  }

  async saveSnapshot(snapshot: SessionStateSnapshot): Promise<void> {
    const filePath = this.sessionFilePath(snapshot.sessionId);
    const snapPath = this.snapshotFilePath(snapshot.sessionId);

    const prior = this.writeQueues.get(snapshot.sessionId) ?? Promise.resolve();
    let releaseQueue: (() => void) | undefined;
    const currentGate = new Promise<void>((res) => {
      releaseQueue = res;
    });
    this.writeQueues.set(snapshot.sessionId, currentGate);

    await prior;
    try {
      await this.withFileLock(filePath, async () => {
        const existing = await this.loadSnapshot(snapshot.sessionId);
        if (existing !== null && existing.seq > snapshot.seq) {
          return;
        }
        const tmpPath = `${snapPath}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 10)}`;
        try {
          await writeFile(tmpPath, `${JSON.stringify(snapshot)}\n`, "utf8");
          await rename(tmpPath, snapPath);
        } catch (err) {
          try {
            await unlink(tmpPath);
          } catch {
            // Ignore cleanup failure
          }
          throw err;
        }
      });
    } finally {
      releaseQueue?.();
      if (this.writeQueues.get(snapshot.sessionId) === currentGate) {
        this.writeQueues.delete(snapshot.sessionId);
      }
    }
  }

  async appendEvents(
    sessionId: SessionId,
    expectedSeq: number,
    events: readonly CanonicalEvent[],
  ): Promise<void> {
    const filePath = this.sessionFilePath(sessionId);

    const prior = this.writeQueues.get(sessionId) ?? Promise.resolve();
    let releaseQueue: (() => void) | undefined;
    const currentGate = new Promise<void>((res) => {
      releaseQueue = res;
    });
    this.writeQueues.set(sessionId, currentGate);

    await prior;
    try {
      await this.withFileLock(filePath, async () => {
        const {
          hasHeader,
          events: existing,
          hadTruncatedTail,
          endsWithNewline,
        } = await this.readSessionFile(sessionId);
        const actualSeq = existing.length;
        if (actualSeq !== expectedSeq) {
          throw new ConcurrencyConflictError(sessionId, expectedSeq, actualSeq);
        }
        if (events.length === 0) {
          return;
        }

        const header: JsonlSessionHeader = {
          cairnFormatVersion: JSONL_FORMAT_VERSION,
          sessionId,
        };

        // If a truncated final line was recovered or the file lacked a trailing newline,
        // atomically rewrite the clean stream before appending so we never turn a recovered
        // tail into mid-file corruption.
        if (hadTruncatedTail || (hasHeader && !endsWithNewline)) {
          const cleanLines: string[] = [
            JSON.stringify(header),
            ...existing.map((e) => JSON.stringify(e)),
            ...events.map((e) => JSON.stringify(e)),
          ];
          const tmpPath = `${filePath}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 10)}`;
          try {
            await writeFile(tmpPath, `${cleanLines.join("\n")}\n`, "utf8");
            await rename(tmpPath, filePath);
          } catch (err) {
            try {
              await unlink(tmpPath);
            } catch {
              // Ignore cleanup failure
            }
            throw err;
          }
          return;
        }

        const linesToWrite: string[] = [];
        if (!hasHeader) {
          linesToWrite.push(JSON.stringify(header));
        }

        for (const event of events) {
          linesToWrite.push(JSON.stringify(event));
        }

        await appendFile(filePath, `${linesToWrite.join("\n")}\n`, "utf8");
      });
    } finally {
      releaseQueue?.();
      if (this.writeQueues.get(sessionId) === currentGate) {
        this.writeQueues.delete(sessionId);
      }
    }
  }
}
