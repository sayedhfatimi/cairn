import type { BaseCanonicalEvent } from "../domain/events.js";
import { asEventId } from "../domain/ids.js";
import type { CanonicalSessionState } from "../domain/state.js";
import { CAIRN_SCHEMA_VERSION } from "../domain/types.js";
import type { Clock, IdGenerator } from "../ports/runtime.js";

// Internal (not on the compiler barrel): the envelope every canonical event starts with.
// `idGenerator` keeps one counter across prefixes, so the `next("ev")` call made here is
// part of each caller's id sequence: call these exactly where the envelope was built
// before (first property of the event literal, ahead of any id generated inside it).

/**
 * Envelope for an event at `seq`. Draws the event id first, then reads `timestamp`
 * (a fixed number, or `clock.now()` after the id is drawn).
 */
export function makeEventBase(
  idGenerator: IdGenerator,
  seq: number,
  timestamp: number | Clock,
): BaseCanonicalEvent {
  const eventId = asEventId(idGenerator.next("ev"));
  return {
    eventId,
    seq,
    timestamp: typeof timestamp === "number" ? timestamp : timestamp.now(),
    schemaVersion: CAIRN_SCHEMA_VERSION,
  };
}

/** Envelope for the next event appended to `state` (`seq = state.lastSeq + 1`). */
export function nextEventBase(
  state: CanonicalSessionState,
  idGenerator: IdGenerator,
  timestamp: number | Clock,
): BaseCanonicalEvent {
  return makeEventBase(idGenerator, state.lastSeq + 1, timestamp);
}
