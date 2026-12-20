import type { MaskTarget } from "../domain/entities.js";
import type { MaskBatchAppliedEvent } from "../domain/events.js";
import {
  asBatchId,
  asEventId,
  makeArchiveRef,
  type ToolCallId,
  type TurnId,
} from "../domain/ids.js";
import type { CanonicalSessionState } from "../domain/state.js";
import { CAIRN_SCHEMA_VERSION } from "../domain/types.js";
import type { IdGenerator } from "../ports/runtime.js";

export interface PlanStage1MaskInput {
  readonly state: CanonicalSessionState;
  readonly countTokens: (text: string) => number;
  readonly idGenerator: IdGenerator;
  readonly now: number;
}

export type Stage1MaskSkipReason =
  "no_active_task" | "no_eligible_candidates" | "below_min_reclaim";

export type Stage1MaskPlan =
  | {
      readonly shouldMask: true;
      readonly event: MaskBatchAppliedEvent;
      readonly totalReclaimableTokens: number;
      readonly candidates: readonly MaskTarget[];
    }
  | {
      readonly shouldMask: false;
      readonly reason: Stage1MaskSkipReason;
      readonly totalReclaimableTokens: number;
      readonly candidates: readonly MaskTarget[];
    };

function addToolPair(
  map: Map<TurnId, Set<ToolCallId>>,
  turnId: TurnId,
  toolCallId: ToolCallId,
): void {
  let set = map.get(turnId);
  if (set === undefined) {
    set = new Set();
    map.set(turnId, set);
  }
  set.add(toolCallId);
}

function hasToolPair(
  map: ReadonlyMap<TurnId, ReadonlySet<ToolCallId>>,
  turnId: TurnId,
  toolCallId: ToolCallId,
): boolean {
  return map.get(turnId)?.has(toolCallId) ?? false;
}

export function planStage1MaskBatch(
  input: PlanStage1MaskInput,
): Stage1MaskPlan {
  const { state, countTokens, idGenerator, now } = input;
  const activeTaskId = state.activeTaskId;
  if (!state.opened || state.sessionId === null || activeTaskId === null) {
    return {
      shouldMask: false,
      reason: "no_active_task",
      totalReclaimableTokens: 0,
      candidates: [],
    };
  }

  const activeTask = state.tasks.get(activeTaskId);
  if (activeTask === undefined) {
    return {
      shouldMask: false,
      reason: "no_active_task",
      totalReclaimableTokens: 0,
      candidates: [],
    };
  }

  // Exclude turns already replaced by Stage-2 compaction in this task
  const compactedTurnIds = new Set<TurnId>();
  for (const comp of state.compactions) {
    if (comp.taskId !== activeTaskId) continue;
    for (const tid of comp.replacedTurnIds) {
      compactedTurnIds.add(tid);
    }
  }

  const visibleTurnIds = activeTask.turnIds.filter(
    (tid) => !compactedTurnIds.has(tid),
  );
  const staleCount = Math.max(
    0,
    visibleTurnIds.length - state.budget.maskRecencyTurns,
  );
  const staleTurnIds = visibleTurnIds.slice(0, staleCount);

  // Track already-masked tool outputs in this task
  const alreadyMasked = new Map<TurnId, Set<ToolCallId>>();
  for (const batch of state.maskBatches) {
    if (batch.taskId !== activeTaskId) continue;
    for (const target of batch.targets) {
      addToolPair(alreadyMasked, target.turnId, target.toolCallId);
    }
  }

  // Track pin-protected turns and specific tool outputs (active in-place pins)
  const pinnedWholeTurns = new Set<TurnId>();
  const pinnedToolOutputs = new Map<TurnId, Set<ToolCallId>>();
  for (const pin of state.pins.values()) {
    if (
      pin.status !== "active" ||
      pin.placement !== "in-place" ||
      pin.createdTaskId !== activeTaskId
    ) {
      continue;
    }
    const { sourceTurnId, toolCallId } = pin.provenance;
    if (sourceTurnId !== undefined) {
      if (toolCallId !== undefined) {
        addToolPair(pinnedToolOutputs, sourceTurnId, toolCallId);
      } else {
        pinnedWholeTurns.add(sourceTurnId);
      }
    }
  }

  const candidates: MaskTarget[] = [];
  let totalReclaimableTokens = 0;

  for (const turnId of staleTurnIds) {
    if (pinnedWholeTurns.has(turnId)) continue;
    const recorded = state.turns.get(turnId);
    if (recorded === undefined || recorded.turnGroup.kind !== "tool_exchange") {
      continue;
    }

    for (const result of recorded.turnGroup.toolResults) {
      if (
        hasToolPair(alreadyMasked, turnId, result.toolCallId) ||
        hasToolPair(pinnedToolOutputs, turnId, result.toolCallId)
      ) {
        continue;
      }
      const originalTokens = countTokens(result.content);
      if (originalTokens < state.budget.minMaskTargetTokens) {
        continue;
      }

      const archiveRef = makeArchiveRef(
        state.sessionId,
        activeTaskId,
        turnId,
        result.toolCallId,
      );
      const placeholder = `[Masked tool output (${originalTokens} tok) — restore via ${archiveRef}]`;
      const placeholderTokens = countTokens(placeholder);
      const reclaimedTokens = Math.max(0, originalTokens - placeholderTokens);
      if (reclaimedTokens <= 0) {
        continue;
      }

      candidates.push({
        turnId,
        toolCallId: result.toolCallId,
        archiveRef,
        placeholder,
        originalTokens,
        reclaimedTokens,
      });
      totalReclaimableTokens += reclaimedTokens;
    }
  }

  if (candidates.length === 0) {
    return {
      shouldMask: false,
      reason: "no_eligible_candidates",
      totalReclaimableTokens: 0,
      candidates: [],
    };
  }

  if (totalReclaimableTokens < state.budget.minReclaimTokens) {
    return {
      shouldMask: false,
      reason: "below_min_reclaim",
      totalReclaimableTokens,
      candidates,
    };
  }

  const event: MaskBatchAppliedEvent = {
    eventId: asEventId(idGenerator.next("ev")),
    seq: state.lastSeq + 1,
    timestamp: now,
    schemaVersion: CAIRN_SCHEMA_VERSION,
    type: "MaskBatchApplied",
    batchId: asBatchId(idGenerator.next("batch")),
    taskId: activeTaskId,
    targets: candidates,
  };

  return {
    shouldMask: true,
    event,
    totalReclaimableTokens,
    candidates,
  };
}
