import type { LivingPlan, PlanMirror } from "../../core/index.js";

export class InMemoryPlanMirror implements PlanMirror {
  private content: string | null;
  readonly writes: LivingPlan[] = [];

  constructor(initialContent: string | null = null) {
    this.content = initialContent;
  }

  async read(): Promise<string | null> {
    return this.content;
  }

  async write(plan: LivingPlan): Promise<void> {
    this.content = plan.content;
    this.writes.push(plan);
  }
}
