import type { LivingPlan } from "../domain/entities.js";

export interface PlanMirror {
  read(): Promise<string | null>;
  write(plan: LivingPlan): Promise<void>;
}
