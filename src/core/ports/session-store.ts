import type { CanonicalEvent } from "../domain/events.js";
import type { SessionId } from "../domain/ids.js";

export interface SessionStore {
  exists(sessionId: SessionId): Promise<boolean>;
  loadEvents(sessionId: SessionId): Promise<readonly CanonicalEvent[]>;
  appendEvents(
    sessionId: SessionId,
    expectedSeq: number,
    events: readonly CanonicalEvent[],
  ): Promise<void>;
}
