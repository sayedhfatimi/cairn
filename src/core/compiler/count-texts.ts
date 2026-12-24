import {
  makeArchiveRef,
  type SessionId,
  type TaskId,
  type ToolCallId,
  type TurnId,
} from "../domain/ids.js";
import type { CanonicalSessionState } from "../domain/state.js";
import type {
  AtomicTurnGroup,
  HarnessHeader,
  TextBlock,
} from "../domain/types.js";
import {
  formatMaskPlaceholder,
  formatUserTurnMaskPlaceholder,
  type MaskableTurnClassifier,
} from "./masking.js";
import {
  renderLessonLine,
  renderPinLine,
  renderStubLine,
  renderTurnGroupText,
  renderWorkingEntryText,
  renderZone1Text,
  renderZone2Text,
} from "./render.js";
import type { SyncTokenCounter } from "./token-counter.js";
import {
  applyStage1MasksForTurn,
  collectCompactedTurnIds,
  collectStage1Masks,
  compactionSummaryEntry,
  hasToolMask,
  inPlacePinEntry,
  liveRestoredSpans,
  provisionalProposalEntry,
  renderMaskedTurnText,
  restoredSpanEntry,
  uncompactedTurnIds,
} from "./working-view.js";

// Internal (not on the compiler barrel): the texts `ContextSession` primes into its
// `TokenCache` before the synchronous compiler and Stage-1 planner run, so their token
// lookups never miss. Each list is a superset of what the matching pass counts (for
// example it includes turns Stage 2 already compacted); keep each list's contents and
// order as they are, since they decide the provider's `countTokens` calls.

/**
 * Every text `compileProjection` may count for `state`, in priming order. With
 * `replayTexts` (the adapter's `ProviderAdapter.replayTexts`), each turn's replay texts
 * follow its rendered text.
 */
export function collectCompilationCountTexts(
  state: CanonicalSessionState,
  harnessHeader: HarnessHeader,
  pendingInput?: readonly TextBlock[],
  replayTexts?: (turn: AtomicTurnGroup) => readonly string[],
): string[] {
  const texts: string[] = [renderZone1Text(harnessHeader)];

  if (state.livingPlan !== null) {
    texts.push(
      renderZone2Text({
        revision: state.livingPlan.revision,
        content: state.livingPlan.content,
      }),
    );
  }

  for (const pin of state.pins.values()) {
    if (pin.status !== "active") continue;
    if (pin.placement === "consolidated") {
      texts.push(renderPinLine(pin));
    } else if (pin.createdTaskId === state.activeTaskId) {
      texts.push(renderWorkingEntryText(inPlacePinEntry(pin)));
    }
  }

  for (const lesson of state.lessons.values()) {
    if (lesson.status === "active") {
      texts.push(renderLessonLine(lesson));
    }
  }

  for (const stub of state.stubs.values()) {
    if (stub.status === "active") {
      texts.push(renderStubLine(stub));
    }
  }

  if (state.activeTaskId !== null) {
    const activeTaskId = state.activeTaskId;
    const masks = collectStage1Masks(state, activeTaskId);

    const activeTask = state.tasks.get(activeTaskId);
    if (activeTask !== undefined) {
      // All recorded turns, compacted ones included.
      for (const turnId of activeTask.turnIds) {
        const recorded = state.turns.get(turnId);
        if (recorded === undefined) continue;
        if (replayTexts === undefined) {
          texts.push(renderMaskedTurnText(recorded.turnGroup, masks, turnId));
          continue;
        }
        // The group as Zone 4 shows it, so the texts are the ones the compile pass counts.
        const shown = applyStage1MasksForTurn(
          recorded.turnGroup,
          masks,
          turnId,
        );
        texts.push(renderTurnGroupText(shown), ...replayTexts(shown));
      }
    }

    for (const compaction of state.compactions) {
      if (compaction.taskId !== activeTaskId) continue;
      texts.push(renderWorkingEntryText(compactionSummaryEntry(compaction)));
    }

    for (const restored of liveRestoredSpans(state, activeTaskId)) {
      texts.push(renderWorkingEntryText(restoredSpanEntry(restored)));
    }

    if (state.approvalMode === "provisional") {
      for (const proposal of state.proposals.values()) {
        if (
          proposal.status === "proposed" &&
          proposal.createdTaskId === activeTaskId
        ) {
          texts.push(
            renderWorkingEntryText(provisionalProposalEntry(proposal)),
          );
        }
      }
    }
  }

  if (pendingInput !== undefined && pendingInput.length > 0) {
    texts.push(
      renderWorkingEntryText({
        kind: "pending_input",
        content: pendingInput,
      }),
    );
  }

  return texts;
}

type Stage1PlaceholderSource =
  | {
      readonly kind: "tool_result";
      readonly turnId: TurnId;
      readonly toolCallId: ToolCallId;
      readonly content: string;
    }
  | {
      readonly kind: "user_turn";
      readonly turnId: TurnId;
      readonly content: string;
      readonly label?: string;
    };

/** The texts `planStage1MaskBatch` may count, in two priming rounds. */
export interface Stage1CountTexts {
  /** Round 1: every visible turn's effective text plus each unmasked candidate's raw text. */
  readonly rawTexts: readonly string[];
  /** Number of texts `placeholderTexts` returns (0: skip round 2). */
  readonly placeholderCount: number;
  /**
   * Round 2: each candidate's mask placeholder, which embeds the candidate's token count,
   * so `countTokens` must already answer for every round-1 text.
   */
  placeholderTexts(countTokens: SyncTokenCounter): string[];
}

/**
 * The texts the Stage-1 planner may count for `state`'s active task, or `null` when there
 * is no active task. Calls `maskableTurnClassifier` once per stale, unmasked `user_turn`.
 */
export function collectStage1CountTexts(
  state: CanonicalSessionState,
  maskableTurnClassifier?: MaskableTurnClassifier,
): Stage1CountTexts | null {
  if (state.activeTaskId === null || state.sessionId === null) return null;
  const sessionId: SessionId = state.sessionId;
  const activeTaskId: TaskId = state.activeTaskId;
  const activeTask = state.tasks.get(activeTaskId);
  if (activeTask === undefined) return null;

  const visibleTurnIds = uncompactedTurnIds(
    activeTask.turnIds,
    collectCompactedTurnIds(state, activeTaskId),
  );
  const staleCount = Math.max(
    0,
    visibleTurnIds.length - state.budget.maskRecencyTurns,
  );
  const staleTurnSet = new Set<TurnId>(visibleTurnIds.slice(0, staleCount));

  const existingMasks = collectStage1Masks(state, activeTaskId);

  const rawTexts: string[] = [];
  const sources: Stage1PlaceholderSource[] = [];

  for (const turnId of visibleTurnIds) {
    const recorded = state.turns.get(turnId);
    if (recorded === undefined) continue;
    rawTexts.push(
      renderMaskedTurnText(recorded.turnGroup, existingMasks, turnId),
    );

    if (!staleTurnSet.has(turnId)) {
      continue;
    }

    if (recorded.turnGroup.kind === "user_turn") {
      if (
        maskableTurnClassifier !== undefined &&
        !existingMasks.userTurnMasks.has(turnId)
      ) {
        const classified = maskableTurnClassifier(recorded.turnGroup);
        if (classified) {
          const rawText = renderTurnGroupText(recorded.turnGroup);
          rawTexts.push(rawText);
          const label =
            typeof classified === "object" ? classified.label : undefined;
          sources.push({
            kind: "user_turn",
            turnId,
            content: rawText,
            ...(label !== undefined ? { label } : {}),
          });
        }
      }
      continue;
    }

    if (recorded.turnGroup.kind !== "tool_exchange") {
      continue;
    }
    for (const result of recorded.turnGroup.toolResults) {
      if (hasToolMask(existingMasks, turnId, result.toolCallId)) continue;
      rawTexts.push(result.content);
      sources.push({
        kind: "tool_result",
        turnId,
        toolCallId: result.toolCallId,
        content: result.content,
      });
    }
  }

  return {
    rawTexts,
    placeholderCount: sources.length,
    placeholderTexts(countTokens: SyncTokenCounter): string[] {
      const placeholders: string[] = [];
      for (const source of sources) {
        const originalTokens = countTokens(source.content);
        if (source.kind === "user_turn") {
          const ref = makeArchiveRef(sessionId, activeTaskId, source.turnId);
          placeholders.push(
            formatUserTurnMaskPlaceholder(originalTokens, ref, source.label),
          );
        } else {
          const ref = makeArchiveRef(
            sessionId,
            activeTaskId,
            source.turnId,
            source.toolCallId,
          );
          placeholders.push(formatMaskPlaceholder(originalTokens, ref));
        }
      }
      return placeholders;
    },
  };
}
