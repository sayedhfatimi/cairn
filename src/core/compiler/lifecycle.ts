import type { Proposal, TaskCloseOutcome } from "../domain/entities.js";
import { InvariantViolationError } from "../domain/errors.js";
import type { TaskClosedEvent } from "../domain/events.js";
import { asStubId, makeArchiveRef, type PinId } from "../domain/ids.js";
import type { CanonicalSessionState } from "../domain/state.js";
import type { EpistemicAuthority } from "../domain/types.js";
import type { IdGenerator } from "../ports/runtime.js";
import { nextEventBase } from "./event-base.js";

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

  const promotedPinIds = [...state.pins.values()]
    .filter(
      (p) =>
        p.status === "active" &&
        p.placement === "in-place" &&
        p.createdTaskId === activeTaskId,
    )
    .sort((a, b) => a.createdSeq - b.createdSeq)
    .map((p) => p.pinId);

  const pendingProposals = [...state.proposals.values()]
    .filter((p) => p.status === "proposed")
    .sort((a, b) => a.createdSeq - b.createdSeq);

  const defaultLabel =
    task.title !== undefined && task.title.trim().length > 0
      ? `Task ${activeTaskId} (${task.title}) ${outcome}`
      : `Task ${activeTaskId} ${outcome}`;
  const stubLine =
    input.stubLine !== undefined && input.stubLine.trim().length > 0
      ? input.stubLine.trim()
      : defaultLabel;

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

  return { event, promotedPinIds, pendingProposals };
}
