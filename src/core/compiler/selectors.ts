import type { Lesson, Pin, Proposal, TaskStub } from "../domain/entities.js";
import type { CanonicalSessionState } from "../domain/state.js";

// Internal (not on the compiler barrel): "matching records, oldest first" selectors over
// canonical state. Every list the compiler shows or hands on is in creation order.

/** The values matching `predicate`, sorted by `createdSeq` (stable). */
export function sortedByCreatedSeq<T extends { readonly createdSeq: number }>(
  values: Iterable<T>,
  predicate: (value: T) => boolean,
): T[] {
  return [...values]
    .filter(predicate)
    .sort((a, b) => a.createdSeq - b.createdSeq);
}

/** Active Zone 3 (consolidated) pins. */
export function selectActiveConsolidatedPins(
  state: CanonicalSessionState,
): Pin[] {
  return sortedByCreatedSeq(
    state.pins.values(),
    (p) => p.status === "active" && p.placement === "consolidated",
  );
}

export function selectActiveLessons(state: CanonicalSessionState): Lesson[] {
  return sortedByCreatedSeq(
    state.lessons.values(),
    (l) => l.status === "active",
  );
}

export function selectActiveStubs(state: CanonicalSessionState): TaskStub[] {
  return sortedByCreatedSeq(state.stubs.values(), (s) => s.status === "active");
}

/** Proposals still awaiting a decision. */
export function selectPendingProposals(
  state: CanonicalSessionState,
): Proposal[] {
  return sortedByCreatedSeq(
    state.proposals.values(),
    (p) => p.status === "proposed",
  );
}
