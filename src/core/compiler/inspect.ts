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
import type {
  ApprovalMode,
  ColdCacheMode,
  ControllerMode,
} from "../domain/types.js";
import {
  collectCompactedTurnIds,
  collectStage1Masks,
  renderMaskedTurnText,
  uncompactedTurnIds,
} from "./working-view.js";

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

/** Characters per token in the inspection's rough estimate. */
const ESTIMATED_CHARS_PER_TOKEN = 4;

function estimateTokensFromChars(text: string): number {
  return Math.ceil(text.length / ESTIMATED_CHARS_PER_TOKEN);
}

/** Usage telemetry summed over every recorded turn, in recording order. */
function summarizeCumulativeUsage(
  state: CanonicalSessionState,
): CumulativeUsageSummary {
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
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    recordedTurnCount,
  };
}

/** chars/4 estimate of the active task's working material (see `activeTaskEstimatedTokens`). */
function estimateActiveTaskTokens(
  state: CanonicalSessionState,
  activeTask: Task,
): number {
  let activeTaskEstimatedTokens = 0;
  const compactedTurnIds = collectCompactedTurnIds(state, activeTask.taskId);
  for (const compaction of state.compactions) {
    if (compaction.taskId !== activeTask.taskId) continue;
    activeTaskEstimatedTokens += estimateTokensFromChars(
      compaction.summaryText,
    );
  }
  const masks = collectStage1Masks(state, activeTask.taskId);
  for (const turnId of uncompactedTurnIds(
    activeTask.turnIds,
    compactedTurnIds,
  )) {
    const recorded = state.turns.get(turnId);
    if (recorded === undefined) continue;
    const text = renderMaskedTurnText(recorded.turnGroup, masks, turnId);
    activeTaskEstimatedTokens += estimateTokensFromChars(text);
  }
  for (const span of state.restoredSpans) {
    if (span.taskId === activeTask.taskId) {
      activeTaskEstimatedTokens += estimateTokensFromChars(span.content);
    }
  }
  return activeTaskEstimatedTokens;
}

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

  const cumulativeUsage = summarizeCumulativeUsage(state);
  const activeTaskEstimatedTokens =
    activeTask !== null ? estimateActiveTaskTokens(state, activeTask) : 0;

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
    cumulativeUsage,
  };
}
