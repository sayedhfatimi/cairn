import { access, appendFile, mkdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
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
}

const SAFE_SESSION_FILENAME = /^[A-Za-z0-9._-]+$/;

export class JsonlSessionStore implements SessionStore {
  private readonly directory: string;

  constructor(options: JsonlSessionStoreOptions) {
    this.directory = resolve(options.directory);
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
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        throw new InvariantViolationError(
          `Corrupt JSONL event on line ${i + 1} of "${filePath}".`,
        );
      }
      if (typeof parsed !== "object" || parsed === null) {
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
    const existing = await this.loadEvents(sessionId);
    const actualSeq = existing.length;
    if (actualSeq !== expectedSeq) {
      throw new ConcurrencyConflictError(sessionId, expectedSeq, actualSeq);
    }
    if (events.length === 0) {
      return;
    }

    await mkdir(this.directory, { recursive: true });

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
  }
}
