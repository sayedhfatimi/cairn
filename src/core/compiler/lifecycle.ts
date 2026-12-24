import type { Proposal, TaskCloseOutcome } from "../domain/entities.js";
import { assertCloseOutcome } from "../domain/entry-validation.js";
import { InvariantViolationError } from "../domain/errors.js";
import type { TaskClosedEvent } from "../domain/events.js";
import { asStubId, makeArchiveRef, type PinId } from "../domain/ids.js";
import type { CanonicalSessionState } from "../domain/state.js";
import type { EpistemicAuthority } from "../domain/types.js";
import type { IdGenerator } from "../ports/runtime.js";
import { nextEventBase } from "./event-base.js";
import { selectPendingProposals, sortedByCreatedSeq } from "./selectors.js";
import { isActiveInPlacePin } from "./working-view.js";

export interface PlanCloseTaskInput {
  readonly state: CanonicalSessionState;
  readonly outcome: TaskCloseOutcome;
  readonly stubLine?: string;
  readonly actor?: EpistemicAuthority;
  readonly idGenerator: IdGenerator;
  readonly now: number;
}

export interface PlanCloseTaskResult {
  readonly event: TaskClosedEvent;
  readonly promotedPinIds: readonly PinId[];
  readonly pendingProposals: readonly Proposal[];
}

export function planCloseTask(input: PlanCloseTaskInput): PlanCloseTaskResult {
  const { state, outcome, idGenerator, now } = input;
  assertCloseOutcome(outcome);
  if (!state.opened || state.sessionId === null) {
    throw new InvariantViolationError("Cannot close task on unopened session.");
  }
  const activeTaskId = state.activeTaskId;
  if (activeTaskId === null) {
    throw new InvariantViolationError("No active task to close.");
  }
  const task = state.tasks.get(activeTaskId);
  if (task === undefined) {
    throw new InvariantViolationError(`Unknown active task "${activeTaskId}".`);
  }

  const promotedPinIds = sortedByCreatedSeq(state.pins.values(), (p) =>
    isActiveInPlacePin(p, activeTaskId),
  ).map((p) => p.pinId);

  // The default label is computed only when it is used, and guarded: a snapshot written by
  // cairn <=0.12.0 can hold a non-string title (snapshots don't check it; review
  // 2026-12-24 R1-01).
  const title: unknown = task.title;
  const stubLine =
    input.stubLine !== undefined && input.stubLine.trim().length > 0
      ? input.stubLine.trim()
      : typeof title === "string" && title.trim().length > 0
        ? `Task ${activeTaskId} (${title}) ${outcome}`
        : `Task ${activeTaskId} ${outcome}`;

  const event: TaskClosedEvent = {
    ...nextEventBase(state, idGenerator, now),
    type: "TaskClosed",
    taskId: activeTaskId,
    outcome,
    stubId: asStubId(idGenerator.next("stub")),
    stubLine,
    archiveRef: makeArchiveRef(state.sessionId, activeTaskId),
    ...(input.actor !== undefined ? { actor: input.actor } : {}),
  };

  return {
    event,
    promotedPinIds,
    pendingProposals: selectPendingProposals(state),
  };
}
