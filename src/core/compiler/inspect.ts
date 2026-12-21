import type { BudgetConfig } from "../domain/budget.js";
import type {
  Lesson,
  LivingPlan,
  Pin,
  Proposal,
  Task,
  TaskStub,
} from "../domain/entities.js";
import type { SessionId, ToolCallId, TurnId } from "../domain/ids.js";
import type { CanonicalSessionState } from "../domain/state.js";
import type {
  ApprovalMode,
  ColdCacheMode,
  ControllerMode,
} from "../domain/types.js";
import { formatEffectiveTurnForCounting } from "./masking.js";

export interface CumulativeUsageSummary {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly recordedTurnCount: number;
}

/** Read-only HUD view of a session (`ContextSession.inspect()` / `inspectSession()`). */
export interface SessionInspection {
  readonly opened: boolean;
  readonly sessionId: SessionId | null;
  readonly approvalMode: ApprovalMode;
  readonly coldCacheMode: ColdCacheMode;
  readonly controllerMode: ControllerMode;
  readonly budget: BudgetConfig;
  readonly eventCount: number;
  readonly activeTask: Task | null;
  /** Approximate active-task working tokens (visible uncompacted turns after Stage-1 masks, chars/4 estimate). */
  readonly activeTaskEstimatedTokens: number;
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

/**
 * @deprecated Use `SessionInspection` (renamed so it is not confused with the
 * `SessionStateSnapshot` checkpoint type).
 */
export type SessionSnapshot = SessionInspection;

export function inspectSession(
  state: CanonicalSessionState,
): SessionInspection {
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

  let activeTaskEstimatedTokens = 0;
  if (activeTask !== null) {
    const compactedTurnIds = new Set<TurnId>();
    for (const comp of state.compactions) {
      if (comp.taskId !== activeTask.taskId) continue;
      for (const tid of comp.replacedTurnIds) compactedTurnIds.add(tid);
      activeTaskEstimatedTokens += Math.ceil(comp.summaryText.length / 4);
    }
    const masksByTurn = new Map<TurnId, Map<ToolCallId, string>>();
    const userTurnMasks = new Map<TurnId, string>();
    for (const batch of state.maskBatches) {
      if (batch.taskId !== activeTask.taskId) continue;
      for (const target of batch.targets) {
        if (target.targetKind === "user_turn") {
          userTurnMasks.set(target.turnId, target.placeholder);
          continue;
        }
        if (target.toolCallId === undefined) continue;
        let map = masksByTurn.get(target.turnId);
        if (map === undefined) {
          map = new Map();
          masksByTurn.set(target.turnId, map);
        }
        map.set(target.toolCallId, target.placeholder);
      }
    }
    for (const tid of activeTask.turnIds) {
      if (compactedTurnIds.has(tid)) continue;
      const rec = state.turns.get(tid);
      if (rec === undefined) continue;
      const text = formatEffectiveTurnForCounting(
        rec.turnGroup,
        masksByTurn.get(tid),
        userTurnMasks.get(tid),
      );
      activeTaskEstimatedTokens += Math.ceil(text.length / 4);
    }
    for (const span of state.restoredSpans) {
      if (span.taskId === activeTask.taskId) {
        activeTaskEstimatedTokens += Math.ceil(span.content.length / 4);
      }
    }
  }

  return {
    opened: state.opened,
    sessionId: state.sessionId,
    approvalMode: state.approvalMode,
    coldCacheMode: state.coldCacheMode,
    controllerMode: state.controllerMode,
    budget: state.budget,
    eventCount: state.lastSeq,
    activeTask,
    activeTaskEstimatedTokens,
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
