import {
  type CanonicalEvent,
  ConcurrencyConflictError,
  type LoadEventsOptions,
  type SessionId,
  type SessionStateSnapshot,
  type SessionStore,
} from "../../core/index.js";

export class InMemorySessionStore implements SessionStore {
  private readonly streams = new Map<SessionId, CanonicalEvent[]>();
  private readonly snapshots = new Map<SessionId, SessionStateSnapshot>();

  async exists(sessionId: SessionId): Promise<boolean> {
    return this.streams.has(sessionId);
  }

  async loadEvents(
    sessionId: SessionId,
    options?: LoadEventsOptions,
  ): Promise<readonly CanonicalEvent[]> {
    const existing = this.streams.get(sessionId);
    if (existing === undefined) {
      return [];
    }
    const afterSeq = options?.afterSeq;
    const filtered =
      afterSeq !== undefined
        ? existing.filter((e) => e.seq > afterSeq)
        : existing;
    return filtered.map((e) => structuredClone(e));
  }

  async appendEvents(
    sessionId: SessionId,
    expectedSeq: number,
    events: readonly CanonicalEvent[],
  ): Promise<void> {
    const current = this.streams.get(sessionId) ?? [];
    const actualSeq = current.length;
    if (actualSeq !== expectedSeq) {
      throw new ConcurrencyConflictError(sessionId, expectedSeq, actualSeq);
    }
    if (events.length === 0) {
      return;
    }
    const next = [...current, ...events.map((e) => structuredClone(e))];
    this.streams.set(sessionId, next);
  }

  async loadSnapshot(
    sessionId: SessionId,
  ): Promise<SessionStateSnapshot | null> {
    const snap = this.snapshots.get(sessionId);
    return snap !== undefined ? structuredClone(snap) : null;
  }

  async saveSnapshot(snapshot: SessionStateSnapshot): Promise<void> {
    const existing = this.snapshots.get(snapshot.sessionId);
    if (existing !== undefined && existing.seq > snapshot.seq) {
      return;
    }
    this.snapshots.set(snapshot.sessionId, structuredClone(snapshot));
  }

  clear(): void {
    this.streams.clear();
    this.snapshots.clear();
  }
}
