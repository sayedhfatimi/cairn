import { InvariantViolationError } from "../domain/errors.js";
import type { SessionId } from "../domain/ids.js";
import {
  isValidStateSnapshot,
  restoreStateFromSnapshot,
  type SessionStateSnapshot,
} from "../domain/snapshot.js";
import {
  type CanonicalSessionState,
  createInitialState,
  foldAll,
} from "../domain/state.js";
import type { SessionStore } from "../ports/session-store.js";

/** The folded state `ContextSession.resume()` starts from, and the seq of the snapshot it used. */
export interface ResumeState {
  readonly state: CanonicalSessionState;
  /** Seq of the snapshot checkpoint the state was folded from (0 after a full replay). */
  readonly lastSnapshotSeq: number;
}

/**
 * Loads a session for `ContextSession.resume()` (internal, not on the barrel): from the
 * store's snapshot checkpoint plus the event tail when the snapshot is valid and its anchor
 * event is still in the log, otherwise by replaying the whole event log.
 */
export async function loadResumeState(
  store: SessionStore,
  sessionId: SessionId,
): Promise<ResumeState> {
  let state: CanonicalSessionState | null = null;
  let lastSnapshotSeq = 0;

  if (store.loadSnapshot !== undefined && (await store.exists(sessionId))) {
    let rawSnapshot: SessionStateSnapshot | null = null;
    try {
      rawSnapshot = await store.loadSnapshot(sessionId);
    } catch {
      rawSnapshot = null;
    }

    if (isValidStateSnapshot(rawSnapshot, sessionId)) {
      try {
        const baseState = restoreStateFromSnapshot(rawSnapshot);
        // Load from seq - 1 so we verify the snapshot's anchor event (seq AND eventId)
        // still exists in the canonical event log (detecting truncated/rolled-back or
        // recreated session streams).
        const tailEvents = await store.loadEvents(sessionId, {
          afterSeq: rawSnapshot.seq - 1,
        });
        const hasAnchor = tailEvents.some(
          (e) =>
            e.seq === rawSnapshot.seq &&
            e.eventId === rawSnapshot.anchorEventId,
        );
        if (hasAnchor) {
          const delta = tailEvents.filter((e) => e.seq > rawSnapshot.seq);
          state = foldAll(delta, baseState);
          lastSnapshotSeq = rawSnapshot.seq;
        } else {
          state = null;
          lastSnapshotSeq = 0;
        }
      } catch {
        // Canonical event log is authoritative; fall back cleanly to full replay on mismatch.
        state = null;
        lastSnapshotSeq = 0;
      }
    }
  }

  if (state === null) {
    const events = await store.loadEvents(sessionId);
    if (events.length === 0) {
      throw new InvariantViolationError(
        `Cannot resume session "${sessionId}": no events found in SessionStore.`,
      );
    }
    state = foldAll(events, createInitialState());
    if (state.sessionId !== sessionId) {
      throw new InvariantViolationError(
        `SessionStore returned events for session "${String(state.sessionId)}" when resuming "${sessionId}".`,
      );
    }
  }

  return { state, lastSnapshotSeq };
}
