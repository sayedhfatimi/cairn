import {
  asSessionId,
  type CanonicalEvent,
  ConcurrencyConflictError,
  InvariantViolationError,
  type LoadEventsOptions,
  type SessionId,
  type SessionStateSnapshot,
  type SessionStore,
} from "../../core/index.js";
import { isJsonObject, parseSnapshotJson } from "../shared/store.js";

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

CREATE TABLE IF NOT EXISTS cairn_snapshots (
  session_id TEXT PRIMARY KEY NOT NULL,
  seq INTEGER NOT NULL,
  snapshot_version INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  payload_json TEXT NOT NULL
);
`;

/** A stored event row as read back for replay (a type alias, so it satisfies `SqliteRow`). */
type EventPayloadRow = {
  readonly seq: number;
  readonly payload_json: string;
};

/** Replay query prefix; `loadEvents` appends `AND seq > ?` for `afterSeq`, then the order. */
const SELECT_EVENTS_SQL =
  "SELECT seq, payload_json FROM cairn_events WHERE session_id = ?";

export class SqliteSessionStore implements SessionStore {
  private readonly executor: SqliteExecutor;
  private initPromise: Promise<void> | null = null;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(options: SqliteSessionStoreOptions) {
    this.executor = options.executor;
  }

  /**
   * Runs `fn` after every earlier call on this store has settled (reads included), so
   * one executor never sees interleaved statements or transactions.
   */
  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writeQueue.then(fn, fn);
    this.writeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async ensureSchema(): Promise<void> {
    if (this.initPromise !== null) {
      return this.initPromise;
    }
    const promise = (async () => {
      await this.executor.exec(INIT_SCHEMA_SQL);
    })();
    this.initPromise = promise;
    try {
      await promise;
    } catch (err) {
      if (this.initPromise === promise) {
        this.initPromise = null;
      }
      throw err;
    }
  }

  async listSessions(): Promise<readonly SessionId[]> {
    return this.runSerialized(async () => {
      await this.ensureSchema();
      const rows = await this.executor.all<{ readonly session_id: string }>(
        "SELECT session_id FROM cairn_sessions ORDER BY session_id ASC",
      );
      return rows.map((r) => asSessionId(r.session_id));
    });
  }

  async exists(sessionId: SessionId): Promise<boolean> {
    return this.runSerialized(async () => {
      await this.ensureSchema();
      const rows = await this.executor.all<{ readonly cnt: number }>(
        "SELECT COUNT(*) AS cnt FROM cairn_sessions WHERE session_id = ?",
        [sessionId],
      );
      return Number(rows[0]?.cnt ?? 0) > 0;
    });
  }

  async loadEvents(
    sessionId: SessionId,
    options?: LoadEventsOptions,
  ): Promise<readonly CanonicalEvent[]> {
    return this.runSerialized(async () => {
      await this.ensureSchema();
      const afterSeq = options?.afterSeq;
      const rows = await this.executor.all<EventPayloadRow>(
        afterSeq !== undefined
          ? `${SELECT_EVENTS_SQL} AND seq > ? ORDER BY seq ASC`
          : `${SELECT_EVENTS_SQL} ORDER BY seq ASC`,
        afterSeq !== undefined ? [sessionId, afterSeq] : [sessionId],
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
        if (!isJsonObject(parsed)) {
          throw new InvariantViolationError(
            `Expected JSON object for session "${sessionId}" at seq ${row.seq}.`,
          );
        }
        // Stored lines are trusted as canonical events (shape is not re-validated here).
        events.push(parsed as unknown as CanonicalEvent);
      }
      return events;
    });
  }

  async loadSnapshot(
    sessionId: SessionId,
  ): Promise<SessionStateSnapshot | null> {
    return this.runSerialized(async () => {
      await this.ensureSchema();
      const rows = await this.executor.all<{ readonly payload_json: string }>(
        "SELECT payload_json FROM cairn_snapshots WHERE session_id = ?",
        [sessionId],
      );
      const raw = rows[0]?.payload_json;
      if (typeof raw !== "string") {
        return null;
      }
      return parseSnapshotJson(raw, sessionId);
    });
  }

  async saveSnapshot(snapshot: SessionStateSnapshot): Promise<void> {
    return this.runSerialized(async () => {
      await this.ensureSchema();
      await this.executor.run(
        `INSERT INTO cairn_snapshots (session_id, seq, snapshot_version, created_at, payload_json)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           seq = excluded.seq,
           snapshot_version = excluded.snapshot_version,
           created_at = excluded.created_at,
           payload_json = excluded.payload_json
         WHERE excluded.seq >= cairn_snapshots.seq`,
        [
          snapshot.sessionId,
          snapshot.seq,
          snapshot.snapshotVersion,
          snapshot.createdAt,
          JSON.stringify(snapshot),
        ],
      );
    });
  }

  async appendEvents(
    sessionId: SessionId,
    expectedSeq: number,
    events: readonly CanonicalEvent[],
  ): Promise<void> {
    return this.runSerialized(async () => {
      await this.ensureSchema();

      await this.executor.exec("BEGIN IMMEDIATE");
      try {
        const rows = await this.executor.all<{
          readonly max_seq: number | null;
        }>(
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
    });
  }
}
