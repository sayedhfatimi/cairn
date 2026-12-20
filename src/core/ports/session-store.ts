import type { CanonicalEvent } from "../domain/events.js";
import type { SessionId } from "../domain/ids.js";
import type { SessionStateSnapshot } from "../domain/snapshot.js";

export interface LoadEventsOptions {
  /**
   * Optional exclusive sequence cursor. When provided, stores may return only events
   * with `event.seq > afterSeq` so snapshot-accelerated `resume()` avoids reading older history.
   */
  readonly afterSeq?: number;
}

export interface SessionStore {
  exists(sessionId: SessionId): Promise<boolean>;
  loadEvents(
    sessionId: SessionId,
    options?: LoadEventsOptions,
  ): Promise<readonly CanonicalEvent[]>;
  appendEvents(
    sessionId: SessionId,
    expectedSeq: number,
    events: readonly CanonicalEvent[],
  ): Promise<void>;
  /**
   * Optional: load the latest persisted folded state snapshot for fast O(delta) `resume()`.
   * Returning `null` (or omitting this method) falls back transparently to full event replay.
   */
  loadSnapshot?(sessionId: SessionId): Promise<SessionStateSnapshot | null>;
  /**
   * Optional: persist a folded state snapshot alongside the immutable append-only event log.
   */
  saveSnapshot?(snapshot: SessionStateSnapshot): Promise<void>;
}
