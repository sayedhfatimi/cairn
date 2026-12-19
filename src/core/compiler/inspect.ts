import type { BudgetConfig } from "../domain/budget.js";
import type {
  Lesson,
  LivingPlan,
  Pin,
  Proposal,
  Task,
  TaskStub,
} from "../domain/entities.js";
import type { SessionId } from "../domain/ids.js";
import type { CanonicalSessionState } from "../domain/state.js";
import type { ApprovalMode, ColdCacheMode } from "../domain/types.js";

export interface CumulativeUsageSummary {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly recordedTurnCount: number;
}

export interface SessionSnapshot {
  readonly opened: boolean;
  readonly sessionId: SessionId | null;
  readonly approvalMode: ApprovalMode;
  readonly coldCacheMode: ColdCacheMode;
  readonly budget: BudgetConfig;
  readonly eventCount: number;
  readonly activeTask: Task | null;
  readonly taskCount: number;
  readonly livingPlan: LivingPlan | null;
  readonly consolidatedPins: readonly Pin[];
  readonly inPlacePins: readonly Pin[];
  readonly activeLessons: readonly Lesson[];
  readonly activeStubs: readonly TaskStub[];
  readonly pendingProposals: readonly Proposal[];
  readonly maskBatchCount: number;
  readonly compactionCount: number;
  readonly restoredSpanCount: number;
  readonly lastRequestAt: number | null;
  readonly lastPrefixFingerprint: string | null;
  readonly lastModelId: string | null;
  readonly cumulativeUsage: CumulativeUsageSummary;
}

export function inspectSession(state: CanonicalSessionState): SessionSnapshot {
  const activeTask =
    state.activeTaskId !== null
      ? (state.tasks.get(state.activeTaskId) ?? null)
      : null;

  const consolidatedPins: Pin[] = [];
  const inPlacePins: Pin[] = [];
  for (const pin of state.pins.values()) {
    if (pin.status !== "active") continue;
    if (pin.placement === "consolidated") {
      consolidatedPins.push(pin);
    } else if (
      state.activeTaskId !== null &&
      pin.createdTaskId === state.activeTaskId
    ) {
      inPlacePins.push(pin);
    }
  }
  consolidatedPins.sort((a, b) => a.createdSeq - b.createdSeq);
  inPlacePins.sort((a, b) => a.createdSeq - b.createdSeq);

  const activeLessons = [...state.lessons.values()]
    .filter((l) => l.status === "active")
    .sort((a, b) => a.createdSeq - b.createdSeq);

  const activeStubs = [...state.stubs.values()]
    .filter((s) => s.status === "active")
    .sort((a, b) => a.createdSeq - b.createdSeq);

  const pendingProposals = [...state.proposals.values()]
    .filter((p) => p.status === "proposed")
    .sort((a, b) => a.createdSeq - b.createdSeq);

  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let recordedTurnCount = 0;

  for (const recorded of state.turns.values()) {
    recordedTurnCount += 1;
    if (recorded.usageTelemetry !== undefined) {
      inputTokens += recorded.usageTelemetry.inputTokens;
      outputTokens += recorded.usageTelemetry.outputTokens;
      cacheReadTokens += recorded.usageTelemetry.cacheReadTokens ?? 0;
      cacheWriteTokens += recorded.usageTelemetry.cacheWriteTokens ?? 0;
    }
  }

  return {
    opened: state.opened,
    sessionId: state.sessionId,
    approvalMode: state.approvalMode,
    coldCacheMode: state.coldCacheMode,
    budget: state.budget,
    eventCount: state.lastSeq,
    activeTask,
    taskCount: state.tasks.size,
    livingPlan: state.livingPlan,
    consolidatedPins,
    inPlacePins,
    activeLessons,
    activeStubs,
    pendingProposals,
    maskBatchCount: state.maskBatches.length,
    compactionCount: state.compactions.length,
    restoredSpanCount: state.restoredSpans.length,
    lastRequestAt: state.lastRequestAt,
    lastPrefixFingerprint: state.lastPrefixFingerprint,
    lastModelId: state.lastModelId,
    cumulativeUsage: {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      recordedTurnCount,
    },
  };
}
