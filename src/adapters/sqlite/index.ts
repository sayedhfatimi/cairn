import {
  asSessionId,
  type CanonicalEvent,
  ConcurrencyConflictError,
  InvariantViolationError,
  type SessionId,
  type SessionStore,
} from "../../core/index.js";

export const SQLITE_ADAPTER_ID = "sqlite" as const;

export type SqliteParam = string | number | null;

export interface SqliteRow {
  readonly [column: string]: unknown;
}

/**
 * Minimal runtime-agnostic SQLite driver contract.
 * Compatible with `bun:sqlite`, `node:sqlite`, and `better-sqlite3` via `createSyncSqliteExecutor`.
 */
export interface SqliteExecutor {
  exec(sql: string): void | Promise<void>;
  run(sql: string, params?: readonly SqliteParam[]): void | Promise<void>;
  all<TRow extends SqliteRow = SqliteRow>(
    sql: string,
    params?: readonly SqliteParam[],
  ): readonly TRow[] | Promise<readonly TRow[]>;
}

/**
 * Structural interface matching synchronous SQLite handles (`bun:sqlite`, `better-sqlite3`, `node:sqlite`).
 */
export interface SyncSqliteDatabaseLike {
  exec(sql: string): unknown;
  prepare(sql: string): {
    run(...params: SqliteParam[]): unknown;
    all(...params: SqliteParam[]): unknown[];
  };
}

export function createSyncSqliteExecutor(
  db: SyncSqliteDatabaseLike,
): SqliteExecutor {
  return {
    exec(sql: string): void {
      db.exec(sql);
    },
    run(sql: string, params: readonly SqliteParam[] = []): void {
      db.prepare(sql).run(...params);
    },
    all<TRow extends SqliteRow = SqliteRow>(
      sql: string,
      params: readonly SqliteParam[] = [],
    ): readonly TRow[] {
      return db.prepare(sql).all(...params) as TRow[];
    },
  };
}

export interface SqliteSessionStoreOptions {
  readonly executor: SqliteExecutor;
}

const INIT_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS cairn_sessions (
  session_id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS cairn_events (
  session_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  timestamp INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  PRIMARY KEY (session_id, seq)
);
`;

export class SqliteSessionStore implements SessionStore {
  private readonly executor: SqliteExecutor;
  private initialized = false;

  constructor(options: SqliteSessionStoreOptions) {
    this.executor = options.executor;
  }

  private async ensureSchema(): Promise<void> {
    if (this.initialized) return;
    await this.executor.exec(INIT_SCHEMA_SQL);
    this.initialized = true;
  }

  async listSessions(): Promise<readonly SessionId[]> {
    await this.ensureSchema();
    const rows = await this.executor.all<{ readonly session_id: string }>(
      "SELECT session_id FROM cairn_sessions ORDER BY session_id ASC",
    );
    return rows.map((r) => asSessionId(r.session_id));
  }

  async exists(sessionId: SessionId): Promise<boolean> {
    await this.ensureSchema();
    const rows = await this.executor.all<{ readonly cnt: number }>(
      "SELECT COUNT(*) AS cnt FROM cairn_sessions WHERE session_id = ?",
      [sessionId],
    );
    return Number(rows[0]?.cnt ?? 0) > 0;
  }

  async loadEvents(sessionId: SessionId): Promise<readonly CanonicalEvent[]> {
    await this.ensureSchema();
    const rows = await this.executor.all<{
      readonly seq: number;
      readonly payload_json: string;
    }>(
      "SELECT seq, payload_json FROM cairn_events WHERE session_id = ? ORDER BY seq ASC",
      [sessionId],
    );

    const events: CanonicalEvent[] = [];
    for (const row of rows) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.payload_json);
      } catch {
        throw new InvariantViolationError(
          `Corrupt SQLite event JSON for session "${sessionId}" at seq ${row.seq}.`,
        );
      }
      if (typeof parsed !== "object" || parsed === null) {
        throw new InvariantViolationError(
          `Expected JSON object for session "${sessionId}" at seq ${row.seq}.`,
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
    await this.ensureSchema();

    await this.executor.exec("BEGIN IMMEDIATE");
    try {
      const rows = await this.executor.all<{ readonly max_seq: number | null }>(
        "SELECT MAX(seq) AS max_seq FROM cairn_events WHERE session_id = ?",
        [sessionId],
      );
      const actualSeq = Number(rows[0]?.max_seq ?? 0);
      if (actualSeq !== expectedSeq) {
        throw new ConcurrencyConflictError(sessionId, expectedSeq, actualSeq);
      }

      if (events.length > 0) {
        const firstTs = events[0]?.timestamp ?? 0;
        const lastTs = events[events.length - 1]?.timestamp ?? firstTs;

        await this.executor.run(
          `INSERT INTO cairn_sessions (session_id, created_at, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(session_id) DO UPDATE SET updated_at = excluded.updated_at`,
          [sessionId, firstTs, lastTs],
        );

        for (const event of events) {
          await this.executor.run(
            `INSERT INTO cairn_events (session_id, seq, event_id, event_type, timestamp, payload_json)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [
              sessionId,
              event.seq,
              event.eventId,
              event.type,
              event.timestamp,
              JSON.stringify(event),
            ],
          );
        }
      }

      await this.executor.exec("COMMIT");
    } catch (err) {
      try {
        await this.executor.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure when no transaction is active
      }
      throw err;
    }
  }
}
