import type {
  CompactionRecord,
  MaskTarget,
  Pin,
  Proposal,
  ProposalPayload,
  RestoredSpan,
} from "../domain/entities.js";
import type { TaskId, ToolCallId, TurnId } from "../domain/ids.js";
import { PROVISIONAL_MARKER } from "../domain/model-text.js";
import type { WorkingMaterialEntry } from "../domain/projection.js";
import type { CanonicalSessionState } from "../domain/state.js";
import type { AtomicTurnGroup } from "../domain/types.js";
import { renderTurnGroupText } from "./render.js";

// Internal: the active task's working view (what Zone 4 shows of it after Stage-1 masks and
// Stage-2 compactions). Not re-exported from the compiler barrel.

/** A Stage-1 mask as a bare placeholder or any record carrying one (`MaskTarget`, overlays). */
export type Stage1MaskPlaceholder = string | { readonly placeholder: string };

function placeholderText(mask: Stage1MaskPlaceholder): string {
  return typeof mask === "string" ? mask : mask.placeholder;
}

/**
 * Applies Stage-1 masks to one recorded turn group: a masked `user_turn` becomes a single
 * text block holding its placeholder; a `tool_exchange` gets each masked `tool_result`'s
 * content replaced by its placeholder. Returns `group` itself when no mask applies.
 */
export function applyStage1Masks(
  group: AtomicTurnGroup,
  toolMasks: ReadonlyMap<ToolCallId, Stage1MaskPlaceholder> | undefined,
  userTurnMask: Stage1MaskPlaceholder | undefined,
): AtomicTurnGroup {
  if (group.kind === "user_turn" && userTurnMask !== undefined) {
    return {
      ...group,
      content: [{ kind: "text", text: placeholderText(userTurnMask) }],
    };
  }
  if (
    group.kind !== "tool_exchange" ||
    toolMasks === undefined ||
    toolMasks.size === 0
  ) {
    return group;
  }
  let applied = false;
  const toolResults = group.toolResults.map((result) => {
    const mask = toolMasks.get(result.toolCallId);
    if (mask === undefined) {
      return result;
    }
    applied = true;
    return { ...result, content: placeholderText(mask) };
  });
  return applied ? { ...group, toolResults } : group;
}

/** Stage-1 masks of one task, keyed by turn (later batches win for the same target). */
export interface Stage1Masks {
  readonly toolMasks: ReadonlyMap<TurnId, ReadonlyMap<ToolCallId, MaskTarget>>;
  readonly userTurnMasks: ReadonlyMap<TurnId, MaskTarget>;
}

/**
 * Collects the Stage-1 mask targets of `taskId`'s batches, in batch order, skipping
 * targets on withdrawn turns.
 */
export function collectStage1Masks(
  state: CanonicalSessionState,
  taskId: TaskId,
): Stage1Masks {
  const toolMasks = new Map<TurnId, Map<ToolCallId, MaskTarget>>();
  const userTurnMasks = new Map<TurnId, MaskTarget>();
  for (const batch of state.maskBatches) {
    if (batch.taskId !== taskId) continue;
    for (const target of batch.targets) {
      if (isWithdrawnTurn(state, target.turnId)) continue;
      if (target.targetKind === "user_turn") {
        userTurnMasks.set(target.turnId, target);
        continue;
      }
      if (target.toolCallId === undefined) continue;
      let turnMasks = toolMasks.get(target.turnId);
      if (turnMasks === undefined) {
        turnMasks = new Map();
        toolMasks.set(target.turnId, turnMasks);
      }
      turnMasks.set(target.toolCallId, target);
    }
  }
  return { toolMasks, userTurnMasks };
}

/** True when `turnId` was recorded and later withdrawn (`TurnsWithdrawn`). */
export function isWithdrawnTurn(
  state: CanonicalSessionState,
  turnId: TurnId,
): boolean {
  return state.turns.get(turnId)?.withdrawn === true;
}

/**
 * True when a restored span still counts as working material: none of its `turnIds` is
 * withdrawn. A span's content is one string, so a span holding any withdrawn turn is
 * skipped whole (not rendered, counted, used as a compaction barrier or inspected); it
 * stays in `state.restoredSpans`, and the turns that remain can be restored again.
 */
export function isLiveRestoredSpan(
  state: CanonicalSessionState,
  span: RestoredSpan,
): boolean {
  return !span.turnIds.some((turnId) => isWithdrawnTurn(state, turnId));
}

/** The live restored spans (see `isLiveRestoredSpan`) of `taskId`, or of every task. */
export function liveRestoredSpans(
  state: CanonicalSessionState,
  taskId?: TaskId,
): RestoredSpan[] {
  return state.restoredSpans.filter(
    (span) =>
      (taskId === undefined || span.taskId === taskId) &&
      isLiveRestoredSpan(state, span),
  );
}

/** True when `toolCallId`'s output in `turnId` already carries a Stage-1 mask. */
export function hasToolMask(
  masks: Stage1Masks,
  turnId: TurnId,
  toolCallId: ToolCallId,
): boolean {
  return masks.toolMasks.get(turnId)?.has(toolCallId) ?? false;
}

/** Applies `masks` to `group` (recorded as `turnId`). */
export function applyStage1MasksForTurn(
  group: AtomicTurnGroup,
  masks: Stage1Masks,
  turnId: TurnId,
): AtomicTurnGroup {
  return applyStage1Masks(
    group,
    masks.toolMasks.get(turnId),
    masks.userTurnMasks.get(turnId),
  );
}

/** Text of `group` (recorded as `turnId`) as Zone 4 shows it after Stage-1 masks. */
export function renderMaskedTurnText(
  group: AtomicTurnGroup,
  masks: Stage1Masks,
  turnId: TurnId,
): string {
  return renderTurnGroupText(applyStage1MasksForTurn(group, masks, turnId));
}

/** Turn ids that `taskId`'s Stage-2 compactions replaced. */
export function collectCompactedTurnIds(
  state: CanonicalSessionState,
  taskId: TaskId,
): Set<TurnId> {
  const compacted = new Set<TurnId>();
  for (const compaction of state.compactions) {
    if (compaction.taskId !== taskId) continue;
    for (const turnId of compaction.replacedTurnIds) {
      compacted.add(turnId);
    }
  }
  return compacted;
}

/** The task's turn ids, in recorded order, minus the ones `compacted` lists. */
export function uncompactedTurnIds(
  turnIds: readonly TurnId[],
  compacted: ReadonlySet<TurnId>,
): TurnId[] {
  return turnIds.filter((turnId) => !compacted.has(turnId));
}

/**
 * Chronological position of a compaction summary in Zone 4: the earliest seq of the turns
 * it replaced (or its own seq when none of them is recorded earlier).
 */
export function compactionAnchorSeq(
  state: CanonicalSessionState,
  compaction: CompactionRecord,
): number {
  let earliestSeq = compaction.createdSeq;
  for (const turnId of compaction.replacedTurnIds) {
    const recorded = state.turns.get(turnId);
    if (recorded !== undefined && recorded.seq < earliestSeq) {
      earliestSeq = recorded.seq;
    }
  }
  return earliestSeq;
}

/**
 * Where a Zone 4 entry (in-place pin, restored span, provisional proposal) of the active
 * task sorts: `position` is its own `createdSeq`, unless its first later-recorded turn
 * (non-withdrawn, compacted ones included) is a tool exchange that anchors it
 * (`RecordedTurn.zone4AnchorFromSeq` at or below its `createdSeq`): then right after that
 * exchange, at the exchange's seq + 0.5. Entries at one position keep their `createdSeq`
 * order, after a compaction summary anchored at the same turn (review 2026-12-24 R3-01).
 */
export function zone4EntryPositions(
  state: CanonicalSessionState,
  taskId: TaskId,
): (createdSeq: number) => number {
  const turns = (state.tasks.get(taskId)?.turnIds ?? [])
    .map((turnId) => state.turns.get(turnId))
    .filter(
      (recorded): recorded is NonNullable<typeof recorded> =>
        recorded !== undefined && recorded.withdrawn !== true,
    );
  return (createdSeq) => {
    // Turn ids are in recording order, so seqs ascend: the first turn after `createdSeq`.
    let low = 0;
    let high = turns.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if ((turns[mid] as (typeof turns)[number]).seq > createdSeq) {
        high = mid;
      } else {
        low = mid + 1;
      }
    }
    const next = turns[low];
    return next !== undefined &&
      next.turnGroup.kind === "tool_exchange" &&
      next.zone4AnchorFromSeq !== undefined &&
      next.zone4AnchorFromSeq <= createdSeq
      ? next.seq + 0.5
      : createdSeq;
  };
}

/** An active in-place (Zone 4) pin created in `taskId`. */
export function isActiveInPlacePin(pin: Pin, taskId: TaskId | null): boolean {
  return (
    pin.status === "active" &&
    pin.placement === "in-place" &&
    pin.createdTaskId === taskId
  );
}

// Zone 4 entries for one record each, shared by `compileProjection` and the token-count
// enumeration so both see the same entry (and so the same rendered text).

export function compactionSummaryEntry(
  compaction: CompactionRecord,
): WorkingMaterialEntry {
  return {
    kind: "compaction_summary",
    compactionId: compaction.compactionId,
    summaryText: compaction.summaryText,
    provenanceTurnIds: compaction.provenanceTurnIds,
    epistemicStatus: "derived",
  };
}

export function inPlacePinEntry(pin: Pin): WorkingMaterialEntry {
  return {
    kind: "in_place_pin",
    pinId: pin.pinId,
    pinKind: pin.kind,
    content: pin.content,
    ...(pin.authority !== undefined ? { authority: pin.authority } : {}),
    ...(pin.provenance.sourceTurnId !== undefined
      ? { sourceTurnId: pin.provenance.sourceTurnId }
      : {}),
  };
}

export function restoredSpanEntry(
  restored: RestoredSpan,
): WorkingMaterialEntry {
  return {
    kind: "restored_span",
    restoreId: restored.restoreId,
    archiveRef: restored.archiveRef,
    sourceTaskId: restored.sourceTaskId,
    content: restored.content,
  };
}

function formatProposalContent(payload: ProposalPayload): string {
  switch (payload.kind) {
    case "pin":
      return payload.content;
    case "lesson":
      return payload.content;
    case "plan":
      return `${payload.content} (reason: ${payload.reason})`;
  }
}

export function provisionalProposalEntry(
  proposal: Proposal,
): WorkingMaterialEntry {
  return {
    kind: "provisional_proposal",
    proposalId: proposal.proposalId,
    proposalKind: proposal.kind,
    marker: PROVISIONAL_MARKER,
    content: formatProposalContent(proposal.payload),
  };
}
