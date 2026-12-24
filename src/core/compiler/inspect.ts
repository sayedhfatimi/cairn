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
  selectActiveConsolidatedPins,
  selectActiveLessons,
  selectActiveStubs,
  selectPendingProposals,
  sortedByCreatedSeq,
} from "./selectors.js";
import {
  collectCompactedTurnIds,
  collectStage1Masks,
  isWithdrawnTurn,
  liveRestoredSpans,
  renderMaskedTurnText,
  uncompactedTurnIds,
} from "./working-view.js";

/**
 * Usage telemetry summed over every recorded turn. Withdrawn turns (`TurnsWithdrawn`)
 * still add their usage, because those tokens were spent.
 */
export interface CumulativeUsageSummary {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  /** Recorded turns, withdrawn turns left out. */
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
  /**
   * Approximate active-task working tokens (visible uncompacted turns after Stage-1 masks,
   * chars/4 estimate). From state alone: texts an adapter replays with a turn
   * (`ProviderAdapter.replayTexts`, e.g. thinking) are not included; the request telemetry's
   * `zoneTokens.zone4WorkingMaterial` counts them.
   */
  readonly activeTaskEstimatedTokens: number;
  readonly taskCount: number;
  readonly livingPlan: LivingPlan | null;
  readonly consolidatedPins: readonly Pin[];
  readonly inPlacePins: readonly Pin[];
  readonly activeLessons: readonly Lesson[];
  readonly activeStubs: readonly TaskStub[];
  readonly pendingProposals: readonly Proposal[];
  /** Stage-1 mask batches with at least one target on a turn that is not withdrawn. */
  readonly maskBatchCount: number;
  readonly compactionCount: number;
  /** Restored spans none of whose turns is withdrawn (see `withdrawTurns`). */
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

/**
 * Usage telemetry summed over every recorded turn, in recording order (withdrawn turns
 * included); `recordedTurnCount` leaves withdrawn turns out.
 */
function summarizeCumulativeUsage(
  state: CanonicalSessionState,
): CumulativeUsageSummary {
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let recordedTurnCount = 0;

  for (const recorded of state.turns.values()) {
    if (recorded.withdrawn !== true) {
      recordedTurnCount += 1;
    }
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
  for (const span of liveRestoredSpans(state, activeTask.taskId)) {
    activeTaskEstimatedTokens += estimateTokensFromChars(span.content);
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

  const consolidatedPins = selectActiveConsolidatedPins(state);
  // In-place pins of the active task (any non-consolidated placement, as before).
  const inPlacePins = sortedByCreatedSeq(
    state.pins.values(),
    (pin) =>
      pin.status === "active" &&
      pin.placement !== "consolidated" &&
      state.activeTaskId !== null &&
      pin.createdTaskId === state.activeTaskId,
  );

  const activeLessons = selectActiveLessons(state);
  const activeStubs = selectActiveStubs(state);
  const pendingProposals = selectPendingProposals(state);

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
    maskBatchCount: state.maskBatches.filter((batch) =>
      batch.targets.some((target) => !isWithdrawnTurn(state, target.turnId)),
    ).length,
    compactionCount: state.compactions.length,
    restoredSpanCount: liveRestoredSpans(state).length,
    lastRequestAt: state.lastRequestAt,
    lastPrefixFingerprint: state.lastPrefixFingerprint,
    lastModelId: state.lastModelId,
    cumulativeUsage,
  };
}
