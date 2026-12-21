import { asTaskId, type SessionId, type TaskId } from "../domain/ids.js";
import type { CanonicalSessionState } from "../domain/state.js";

// Internal (not on the compiler barrel): the task ids recorded as an artifact's source
// when no task is active. The synthetic values are persisted in events; never change them.

/** Source task of session-level artifacts when the session has never had a task. */
export const SESSION_SOURCE_TASK_ID: TaskId = asTaskId("session");

/** Source task of consolidated pins when the session has never had a task. */
export const CONSOLIDATION_SOURCE_TASK_ID: TaskId = asTaskId("consolidation");

/** Source task of handoff proposals ingested with no active task and no fallback. */
export function handoffSourceTaskId(sourceSessionId: SessionId): TaskId {
  return asTaskId(`handoff-${sourceSessionId}`);
}

/** The active task, else the most recently started task, else `fallback`. */
export function resolveSourceTaskId(
  state: CanonicalSessionState,
  fallback: TaskId,
): TaskId {
  return (
    state.activeTaskId ??
    state.taskOrder[state.taskOrder.length - 1] ??
    fallback
  );
}
