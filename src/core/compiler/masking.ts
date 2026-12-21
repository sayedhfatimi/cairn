import type { MaskTarget } from "../domain/entities.js";
import { InvariantViolationError } from "../domain/errors.js";
import type { MaskBatchAppliedEvent } from "../domain/events.js";
import {
  type ArchiveRef,
  asBatchId,
  makeArchiveRef,
  type SessionId,
  type TaskId,
  type ToolCallId,
  type TurnId,
} from "../domain/ids.js";
import type { CanonicalSessionState } from "../domain/state.js";
import type { AtomicTurnGroup, UserTurnGroup } from "../domain/types.js";
import type { IdGenerator } from "../ports/runtime.js";
import { nextEventBase } from "./event-base.js";
import { renderTurnGroupText } from "./render.js";
import type { SyncTokenCounter } from "./token-counter.js";
import {
  applyStage1Masks,
  collectCompactedTurnIds,
  collectStage1Masks,
  hasToolMask,
  isActiveInPlacePin,
  renderMaskedTurnText,
  type Stage1Masks,
  uncompactedTurnIds,
} from "./working-view.js";

export interface Stage1CacheEconomics {
  /** Ratio of cache-write cost to cache-read cost (e.g. 25 for Claude 5.x, 12.5 for Claude 4.x). */
  readonly cacheWriteToReadRatio: number;
  /** Expected remaining turns in the active task over which reclaimed tokens amortize (default: 4). */
  readonly expectedRemainingTurns?: number;
  /** Set true on hard context overflow (`working_material_overflow`) to bypass cost amortization. */
  readonly forceForOverflow?: boolean;
}

/**
 * Host-supplied classifier identifying synthetic non-human `user_turn` blocks
 * (such as harness-injected subagent return envelopes) eligible for Stage-1 masking.
 * Return `true` or `{ label?: string }` to mark the turn maskable; return `false`/`null`/`undefined`
 * to leave it untouched (never mask normal human prompts).
 */
export type MaskableTurnClassifier = (
  turn: UserTurnGroup,
) => boolean | { readonly label?: string } | null | undefined;

export interface PlanStage1MaskInput {
  readonly state: CanonicalSessionState;
  readonly countTokens: (text: string) => number;
  readonly idGenerator: IdGenerator;
  readonly now: number;
  /** Additional tool names whose outputs should never be Stage-1 masked. */
  readonly exemptToolNames?: readonly string[];
  /**
   * By default, `cairn_restore` tool outputs are exempt from Stage-1 auto-masking so an
   * explicitly restored archive is never retroactively replaced by a placeholder mid-task.
   * Set to `true` only if you explicitly want Stage-1 to re-mask restore outputs.
   */
  readonly allowMaskingRestoreOutputs?: boolean;
  /**
   * Optional provider cache economics guard. When provided (and not `forceForOverflow`),
   * voluntary Stage-1 masking is skipped if the cache-write cost of rewriting all turns
   * after the earliest masked turn outweighs expected cache-read savings.
   */
  readonly cacheEconomics?: Stage1CacheEconomics;
  /**
   * Optional host-supplied classifier marking oversized synthetic `user_turn` blocks as
   * Stage-1 maskable candidates (restorable verbatim via `cairn://<session>/<task>/<turnId>`).
   */
  readonly maskableTurnClassifier?: MaskableTurnClassifier;
}

export type Stage1MaskSkipReason =
  | "no_active_task"
  | "no_eligible_candidates"
  | "below_min_reclaim"
  | "cache_write_unamortized";

export type Stage1MaskPlan =
  | {
      readonly shouldMask: true;
      readonly event: MaskBatchAppliedEvent;
      readonly totalReclaimableTokens: number;
      readonly rewrittenSuffixTokens: number;
      readonly candidates: readonly MaskTarget[];
    }
  | {
      readonly shouldMask: false;
      readonly reason: Stage1MaskSkipReason;
      readonly totalReclaimableTokens: number;
      readonly rewrittenSuffixTokens: number;
      readonly candidates: readonly MaskTarget[];
    };

/**
 * Recognises the four restore-output formats documented next to their label constants in
 * `domain/model-text.ts` (`RESTORE_TOOL_RESULT_LABEL` + `RESTORE_TOOL_RESULT_READ_ONLY_TAG`
 * or `LEGACY_RESTORE_ID_TAG`, `RESTORED_ARCHIVE_LABEL`, `FILTERED_ARCHIVE_LABEL`), anchored
 * to the start of a line or a quoted string. Change a label and this regex together.
 */
const RESTORED_OUTPUT_RE =
  /(?:^|[\r\n"'])(?:Restored cairn:\/\/[^\s"'\\,})\]]+ \((?:restoreId=|read-only\))|\[(?:Filtered|Restored Archive) cairn:\/\/[^\s"'\\,})\]]+)/;

const RESTORED_OUTPUT_SCAN_LIMIT = 512;

export function isRestoredArchiveOutput(content: string): boolean {
  const head =
    content.length > RESTORED_OUTPUT_SCAN_LIMIT
      ? content.slice(0, RESTORED_OUTPUT_SCAN_LIMIT)
      : content;
  return RESTORED_OUTPUT_RE.test(head);
}

/** True for `CAIRN_TOOL_NAMES.restore`, also when namespaced (`mcp/cairn_restore`) or upper-case. */
export function isCairnRestoreToolName(name: string): boolean {
  return /(?:^|[._:/-])cairn_restore$/i.test(name);
}

export function formatMaskPlaceholder(
  originalTokens: number,
  archiveRef: ArchiveRef,
): string {
  return `[Masked tool output (${originalTokens} tok) — restore via ${archiveRef}]`;
}

export function formatUserTurnMaskPlaceholder(
  originalTokens: number,
  archiveRef: ArchiveRef,
  label?: string,
): string {
  const cleanLabel =
    typeof label === "string" && label.trim().length > 0
      ? label.trim()
      : "synthetic block";
  return `[Masked ${cleanLabel} (${originalTokens} tok) — restore via ${archiveRef}]`;
}

function addToolPair(
  pairs: Map<TurnId, Set<ToolCallId>>,
  turnId: TurnId,
  toolCallId: ToolCallId,
): void {
  let set = pairs.get(turnId);
  if (set === undefined) {
    set = new Set();
    pairs.set(turnId, set);
  }
  set.add(toolCallId);
}

function hasToolPair(
  pairs: ReadonlyMap<TurnId, ReadonlySet<ToolCallId>>,
  turnId: TurnId,
  toolCallId: ToolCallId,
): boolean {
  return pairs.get(turnId)?.has(toolCallId) ?? false;
}

export function formatEffectiveTurnForCounting(
  turnGroup: AtomicTurnGroup,
  overlays: ReadonlyMap<ToolCallId, string> | undefined,
  userTurnPlaceholder?: string,
): string {
  return renderTurnGroupText(
    applyStage1Masks(turnGroup, overlays, userTurnPlaceholder),
  );
}

/** Default `Stage1CacheEconomics.expectedRemainingTurns`. */
const DEFAULT_EXPECTED_REMAINING_TURNS = 4;

function skipStage1(
  reason: Stage1MaskSkipReason,
  totalReclaimableTokens = 0,
  rewrittenSuffixTokens = 0,
  candidates: readonly MaskTarget[] = [],
): Stage1MaskPlan {
  return {
    shouldMask: false,
    reason,
    totalReclaimableTokens,
    rewrittenSuffixTokens,
    candidates,
  };
}

interface PinProtection {
  /** Turns an active in-place pin anchors as a whole. */
  readonly wholeTurns: ReadonlySet<TurnId>;
  /** Single tool outputs an active in-place pin anchors. */
  readonly toolOutputs: ReadonlyMap<TurnId, ReadonlySet<ToolCallId>>;
}

/** Turns and tool outputs the active task's in-place pins protect from masking. */
function collectPinProtection(
  state: CanonicalSessionState,
  activeTaskId: TaskId,
): PinProtection {
  const wholeTurns = new Set<TurnId>();
  const toolOutputs = new Map<TurnId, Set<ToolCallId>>();
  for (const pin of state.pins.values()) {
    if (!isActiveInPlacePin(pin, activeTaskId)) {
      continue;
    }
    const { sourceTurnId, toolCallId } = pin.provenance;
    if (sourceTurnId !== undefined) {
      if (toolCallId !== undefined) {
        addToolPair(toolOutputs, sourceTurnId, toolCallId);
      } else {
        wholeTurns.add(sourceTurnId);
      }
    }
  }
  return { wholeTurns, toolOutputs };
}

interface Stage1Candidates {
  readonly candidates: MaskTarget[];
  readonly reclaimedByTurn: Map<TurnId, number>;
  readonly candidateToolIdsByTurn: Map<TurnId, Set<ToolCallId>>;
  totalReclaimableTokens: number;
  /** Index (into the stale turns) of the earliest turn with a candidate, or -1. */
  earliestCandidateTurnIndex: number;
  /** Index of that turn's first candidate tool result, or -1 (none, or a user turn). */
  earliestCandidateFirstResultIndex: number;
}

function recordCandidate(
  found: Stage1Candidates,
  target: MaskTarget,
  turnIdx: number,
  resultIdx: number,
): void {
  if (found.earliestCandidateTurnIndex === -1) {
    found.earliestCandidateTurnIndex = turnIdx;
    found.earliestCandidateFirstResultIndex = resultIdx;
  }
  found.candidates.push(target);
  found.reclaimedByTurn.set(
    target.turnId,
    (found.reclaimedByTurn.get(target.turnId) ?? 0) + target.reclaimedTokens,
  );
  if (target.toolCallId !== undefined) {
    addToolPair(found.candidateToolIdsByTurn, target.turnId, target.toolCallId);
  }
  found.totalReclaimableTokens += target.reclaimedTokens;
}

/** The stale turns' maskable tool outputs and classifier-marked user turns, in order. */
function collectStage1Candidates(
  input: PlanStage1MaskInput,
  sessionId: SessionId,
  activeTaskId: TaskId,
  staleTurnIds: readonly TurnId[],
  existingMasks: Stage1Masks,
): Stage1Candidates {
  const { state, countTokens } = input;
  const pinned = collectPinProtection(state, activeTaskId);
  const exemptSet = new Set<string>(input.exemptToolNames ?? []);
  const exemptRestoreOutputs = input.allowMaskingRestoreOutputs !== true;

  const found: Stage1Candidates = {
    candidates: [],
    reclaimedByTurn: new Map(),
    candidateToolIdsByTurn: new Map(),
    totalReclaimableTokens: 0,
    earliestCandidateTurnIndex: -1,
    earliestCandidateFirstResultIndex: -1,
  };

  for (let turnIdx = 0; turnIdx < staleTurnIds.length; turnIdx += 1) {
    const turnId = staleTurnIds[turnIdx];
    if (turnId === undefined || pinned.wholeTurns.has(turnId)) continue;
    const recorded = state.turns.get(turnId);
    if (recorded === undefined) continue;

    if (recorded.turnGroup.kind === "user_turn") {
      if (
        input.maskableTurnClassifier === undefined ||
        existingMasks.userTurnMasks.has(turnId)
      ) {
        continue;
      }
      const classified = input.maskableTurnClassifier(recorded.turnGroup);
      if (!classified) {
        continue;
      }
      const rawText = renderTurnGroupText(recorded.turnGroup);
      const originalTokens = countTokens(rawText);
      if (originalTokens < state.budget.minMaskTargetTokens) {
        continue;
      }
      const archiveRef = makeArchiveRef(sessionId, activeTaskId, turnId);
      const label =
        typeof classified === "object" ? classified.label : undefined;
      const placeholder = formatUserTurnMaskPlaceholder(
        originalTokens,
        archiveRef,
        label,
      );
      const placeholderTokens = countTokens(placeholder);
      const reclaimedTokens = Math.max(0, originalTokens - placeholderTokens);
      if (reclaimedTokens <= 0) {
        continue;
      }
      recordCandidate(
        found,
        {
          turnId,
          targetKind: "user_turn",
          archiveRef,
          placeholder,
          originalTokens,
          reclaimedTokens,
        },
        turnIdx,
        -1,
      );
      continue;
    }

    if (recorded.turnGroup.kind !== "tool_exchange") {
      continue;
    }

    const toolNameByCallId = new Map<ToolCallId, string>();
    for (const use of recorded.turnGroup.toolUses) {
      toolNameByCallId.set(use.toolCallId, use.name);
    }

    for (
      let resultIdx = 0;
      resultIdx < recorded.turnGroup.toolResults.length;
      resultIdx += 1
    ) {
      const result = recorded.turnGroup.toolResults[resultIdx];
      if (result === undefined) continue;
      if (
        hasToolMask(existingMasks, turnId, result.toolCallId) ||
        hasToolPair(pinned.toolOutputs, turnId, result.toolCallId)
      ) {
        continue;
      }

      const toolName = toolNameByCallId.get(result.toolCallId);
      if (toolName !== undefined) {
        if (exemptSet.has(toolName)) {
          continue;
        }
        if (exemptRestoreOutputs && isCairnRestoreToolName(toolName)) {
          continue;
        }
      }
      if (exemptRestoreOutputs && isRestoredArchiveOutput(result.content)) {
        continue;
      }

      const originalTokens = countTokens(result.content);
      if (originalTokens < state.budget.minMaskTargetTokens) {
        continue;
      }

      const archiveRef = makeArchiveRef(
        sessionId,
        activeTaskId,
        turnId,
        result.toolCallId,
      );
      const placeholder = formatMaskPlaceholder(originalTokens, archiveRef);
      const placeholderTokens = countTokens(placeholder);
      const reclaimedTokens = Math.max(0, originalTokens - placeholderTokens);
      if (reclaimedTokens <= 0) {
        continue;
      }
      recordCandidate(
        found,
        {
          turnId,
          toolCallId: result.toolCallId,
          archiveRef,
          placeholder,
          originalTokens,
          reclaimedTokens,
        },
        turnIdx,
        resultIdx,
      );
    }
  }

  return found;
}

/**
 * Tokens whose KV cache masking rewrites: unmasked, non-candidate siblings after the first
 * masked result in the earliest candidate turn, plus every later visible turn (post-mask).
 */
function measureRewrittenSuffixTokens(
  state: CanonicalSessionState,
  countTokens: SyncTokenCounter,
  visibleTurnIds: readonly TurnId[],
  existingMasks: Stage1Masks,
  found: Stage1Candidates,
): number {
  let rewrittenSuffixTokens = 0;
  if (found.earliestCandidateTurnIndex < 0) {
    return rewrittenSuffixTokens;
  }
  const earliestTurnId = visibleTurnIds[found.earliestCandidateTurnIndex];
  if (
    earliestTurnId !== undefined &&
    found.earliestCandidateFirstResultIndex >= 0
  ) {
    const earliestRec = state.turns.get(earliestTurnId);
    if (earliestRec?.turnGroup.kind === "tool_exchange") {
      for (
        let rIdx = found.earliestCandidateFirstResultIndex + 1;
        rIdx < earliestRec.turnGroup.toolResults.length;
        rIdx += 1
      ) {
        const sibling = earliestRec.turnGroup.toolResults[rIdx];
        if (sibling === undefined) continue;
        if (
          hasToolMask(existingMasks, earliestTurnId, sibling.toolCallId) ||
          hasToolPair(
            found.candidateToolIdsByTurn,
            earliestTurnId,
            sibling.toolCallId,
          )
        ) {
          continue;
        }
        rewrittenSuffixTokens += countTokens(sibling.content);
      }
    }
  }

  for (
    let idx = found.earliestCandidateTurnIndex + 1;
    idx < visibleTurnIds.length;
    idx += 1
  ) {
    const turnId = visibleTurnIds[idx];
    if (turnId === undefined) continue;
    const recorded = state.turns.get(turnId);
    if (recorded === undefined) continue;
    const preMaskTurnTokens = countTokens(
      renderMaskedTurnText(recorded.turnGroup, existingMasks, turnId),
    );
    rewrittenSuffixTokens += Math.max(
      0,
      preMaskTurnTokens - (found.reclaimedByTurn.get(turnId) ?? 0),
    );
  }
  return rewrittenSuffixTokens;
}

/**
 * Cache-economics guard: true when voluntary mid-task masking should be skipped because
 * the net cache-write surcharge ((ratio - 1) * rewrittenSuffixTokens) outweighs expected
 * cache-read savings over the remaining turns (totalReclaimableTokens * expectedRemainingTurns).
 */
function isCacheWriteUnamortized(
  economics: Stage1CacheEconomics | undefined,
  totalReclaimableTokens: number,
  rewrittenSuffixTokens: number,
): boolean {
  if (economics === undefined || economics.forceForOverflow === true) {
    return false;
  }
  const ratio = economics.cacheWriteToReadRatio;
  if (Number.isNaN(ratio) || ratio < 0) {
    throw new InvariantViolationError(
      `Invalid cacheWriteToReadRatio: ${String(ratio)} (expected a non-negative number).`,
    );
  }
  const rawTurns =
    economics.expectedRemainingTurns ?? DEFAULT_EXPECTED_REMAINING_TURNS;
  if (!Number.isFinite(rawTurns) || rawTurns < 0) {
    throw new InvariantViolationError(
      `Invalid expectedRemainingTurns: ${String(rawTurns)} (expected a finite non-negative number).`,
    );
  }
  if (!(ratio > 1)) {
    return false;
  }
  if (!Number.isFinite(ratio)) {
    return rewrittenSuffixTokens > 0 || rawTurns === 0;
  }
  const netWriteSurcharge = ratio - 1;
  const amortizedReadSavings = totalReclaimableTokens * rawTurns;
  const cacheWritePenalty = rewrittenSuffixTokens * netWriteSurcharge;
  return amortizedReadSavings <= cacheWritePenalty;
}

export function planStage1MaskBatch(
  input: PlanStage1MaskInput,
): Stage1MaskPlan {
  const { state, countTokens, idGenerator, now } = input;
  const activeTaskId = state.activeTaskId;
  if (!state.opened || state.sessionId === null || activeTaskId === null) {
    return skipStage1("no_active_task");
  }

  const activeTask = state.tasks.get(activeTaskId);
  if (activeTask === undefined) {
    return skipStage1("no_active_task");
  }

  // Exclude turns already replaced by Stage-2 compaction in this task
  const visibleTurnIds = uncompactedTurnIds(
    activeTask.turnIds,
    collectCompactedTurnIds(state, activeTaskId),
  );
  const staleCount = Math.max(
    0,
    visibleTurnIds.length - state.budget.maskRecencyTurns,
  );
  const staleTurnIds = visibleTurnIds.slice(0, staleCount);

  // Already-masked tool outputs and synthetic user turns in this task (and their placeholders for suffix sizing)
  const existingMasks = collectStage1Masks(state, activeTaskId);

  const found = collectStage1Candidates(
    input,
    state.sessionId,
    activeTaskId,
    staleTurnIds,
    existingMasks,
  );
  const { candidates, totalReclaimableTokens } = found;

  if (candidates.length === 0) {
    return skipStage1("no_eligible_candidates");
  }

  const rewrittenSuffixTokens = measureRewrittenSuffixTokens(
    state,
    countTokens,
    visibleTurnIds,
    existingMasks,
    found,
  );

  if (totalReclaimableTokens < state.budget.minReclaimTokens) {
    return skipStage1(
      "below_min_reclaim",
      totalReclaimableTokens,
      rewrittenSuffixTokens,
      candidates,
    );
  }

  if (
    isCacheWriteUnamortized(
      input.cacheEconomics,
      totalReclaimableTokens,
      rewrittenSuffixTokens,
    )
  ) {
    return skipStage1(
      "cache_write_unamortized",
      totalReclaimableTokens,
      rewrittenSuffixTokens,
      candidates,
    );
  }

  const event: MaskBatchAppliedEvent = {
    ...nextEventBase(state, idGenerator, now),
    type: "MaskBatchApplied",
    batchId: asBatchId(idGenerator.next("batch")),
    taskId: activeTaskId,
    targets: candidates,
  };

  return {
    shouldMask: true,
    event,
    totalReclaimableTokens,
    rewrittenSuffixTokens,
    candidates,
  };
}
