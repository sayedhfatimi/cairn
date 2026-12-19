import {
  access,
  appendFile,
  mkdir,
  open,
  readdir,
  readFile,
  unlink,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  asSessionId,
  CAIRN_SCHEMA_VERSION,
  type CanonicalEvent,
  ConcurrencyConflictError,
  InvariantViolationError,
  type SessionId,
  type SessionStore,
} from "../../core/index.js";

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
}

const SAFE_SESSION_FILENAME = /^[A-Za-z0-9._-]+$/;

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
  private readonly writeQueues = new Map<SessionId, Promise<void>>();

  constructor(options: JsonlSessionStoreOptions) {
    this.directory = resolve(options.directory);
    this.recoverTruncatedTail = options.recoverTruncatedTail ?? false;
    this.lockMaxRetries = options.lockMaxRetries ?? 50;
    this.lockRetryDelayMs = options.lockRetryDelayMs ?? 10;
  }

  private sessionFilePath(sessionId: SessionId): string {
    if (
      !SAFE_SESSION_FILENAME.test(sessionId) ||
      sessionId === "." ||
      sessionId === ".." ||
      sessionId.includes("..")
    ) {
      throw new InvariantViolationError(
        `Unsafe SessionId for JsonlSessionStore filename: "${sessionId}".`,
      );
    }
    return join(this.directory, `${sessionId}.jsonl`);
  }

  private async withFileLock<T>(
    filePath: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const lockPath = `${filePath}.lock`;
    await mkdir(this.directory, { recursive: true });

    let acquired = false;
    for (let attempt = 0; attempt <= this.lockMaxRetries; attempt += 1) {
      try {
        const handle = await open(lockPath, "wx");
        await handle.close();
        acquired = true;
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "EEXIST") {
          throw err;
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
        await unlink(lockPath);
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
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        return [];
      }
      throw err;
    }

    const sessions: SessionId[] = [];
    for (const entry of entries) {
      if (!entry.endsWith(".jsonl")) continue;
      const base = entry.slice(0, -".jsonl".length);
      if (
        SAFE_SESSION_FILENAME.test(base) &&
        base !== "." &&
        base !== ".." &&
        !base.includes("..")
      ) {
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

  async loadEvents(sessionId: SessionId): Promise<readonly CanonicalEvent[]> {
    const filePath = this.sessionFilePath(sessionId);
    let raw: string;
    try {
      raw = await readFile(filePath, "utf8");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        return [];
      }
      throw err;
    }

    const lines = raw
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    if (lines.length === 0) {
      return [];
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
      typeof header !== "object" ||
      header === null ||
      (header as { cairnFormatVersion?: unknown }).cairnFormatVersion !==
        JSONL_FORMAT_VERSION ||
      (header as { sessionId?: unknown }).sessionId !== sessionId
    ) {
      throw new InvariantViolationError(
        `Invalid JSONL header in "${filePath}": expected cairnFormatVersion=${JSONL_FORMAT_VERSION} and sessionId="${sessionId}".`,
      );
    }

    const events: CanonicalEvent[] = [];
    for (let i = 1; i < lines.length; i += 1) {
      const line = lines[i] ?? "";
      const isLastLine = i === lines.length - 1;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        if (this.recoverTruncatedTail && isLastLine) {
          break;
        }
        throw new InvariantViolationError(
          `Corrupt JSONL event on line ${i + 1} of "${filePath}".`,
        );
      }
      if (typeof parsed !== "object" || parsed === null) {
        if (this.recoverTruncatedTail && isLastLine) {
          break;
        }
        throw new InvariantViolationError(
          `Expected JSON object on line ${i + 1} of "${filePath}".`,
        );
      }
      events.push(parsed as CanonicalEvent);
    }

    return events;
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
        const existing = await this.loadEvents(sessionId);
        const actualSeq = existing.length;
        if (actualSeq !== expectedSeq) {
          throw new ConcurrencyConflictError(sessionId, expectedSeq, actualSeq);
        }
        if (events.length === 0) {
          return;
        }

        const linesToWrite: string[] = [];
        if (actualSeq === 0 && !(await this.exists(sessionId))) {
          const header: JsonlSessionHeader = {
            cairnFormatVersion: JSONL_FORMAT_VERSION,
            sessionId,
          };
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
