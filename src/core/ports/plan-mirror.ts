import type { LivingPlan } from "../domain/entities.js";

/** Optional external copy of the Living Plan (for example a plan file) that core writes to. */
export interface PlanMirror {
  /**
   * @deprecated Not called by core: the Living Plan in the event log is authoritative and
   * an external file is never read back into it. Kept for compatibility.
   */
  read(): Promise<string | null>;
  /**
   * Called after each committed Living Plan revision (open with an initial plan,
   * `updatePlan`, an approved plan proposal). Best-effort: a failure is reported as a
   * `PlanMirrorWriteFailedAdvisory` with the next `prepareRequest`.
   */
  write(plan: LivingPlan): Promise<void>;
}
