import { InvariantViolationError } from "../domain/errors.js";
import type { CompactionRecordedEvent } from "../domain/events.js";
import { asCompactionId, type TurnId } from "../domain/ids.js";
import type { CanonicalSessionState } from "../domain/state.js";
import type { AtomicTurnGroup } from "../domain/types.js";
import type { IdGenerator } from "../ports/runtime.js";
import { nextEventBase } from "./event-base.js";
import {
  applyStage1MasksForTurn,
  collectCompactedTurnIds,
  collectStage1Masks,
  compactionAnchorSeq,
  isActiveInPlacePin,
  liveRestoredSpans,
  uncompactedTurnIds,
  zone4EntryPositions,
} from "./working-view.js";

export interface CompactionSpan {
  readonly turnIds: readonly TurnId[];
  readonly turns: readonly AtomicTurnGroup[];
}

export function planStage2CompactionSpans(
  state: CanonicalSessionState,
): readonly CompactionSpan[] {
  const activeTaskId = state.activeTaskId;
  if (!state.opened || activeTaskId === null) {
    return [];
  }
  const activeTask = state.tasks.get(activeTaskId);
  if (activeTask === undefined) {
    return [];
  }

  const replacedTurnIds = collectCompactedTurnIds(state, activeTaskId);

  // Stage-1 masks, so the summarizer receives already-masked payloads
  const masks = collectStage1Masks(state, activeTaskId);

  // Gather active in-place pins, restored spans, and prior compactions as chronological
  // barriers so Stage-2 compaction never merges turns across an intermediate Zone 4 entry.
  // A pin or restored span sits where Zone 4 shows it: after the exchange that anchors it
  // (review 2026-12-24 R3-01), else at its own seq.
  const positionOf = zone4EntryPositions(state, activeTaskId);
  const pinnedTurnIds = new Set<TurnId>();
  const barrierSeqs: number[] = [];
  for (const pin of state.pins.values()) {
    if (!isActiveInPlacePin(pin, activeTaskId)) {
      continue;
    }
    barrierSeqs.push(positionOf(pin.createdSeq));
    if (pin.provenance.sourceTurnId !== undefined) {
      pinnedTurnIds.add(pin.provenance.sourceTurnId);
    }
  }
  for (const restored of liveRestoredSpans(state, activeTaskId)) {
    barrierSeqs.push(positionOf(restored.createdSeq));
  }
  for (const compaction of state.compactions) {
    if (compaction.taskId !== activeTaskId) continue;
    barrierSeqs.push(compactionAnchorSeq(state, compaction));
  }
  barrierSeqs.sort((a, b) => a - b);

  const visibleTurns = uncompactedTurnIds(activeTask.turnIds, replacedTurnIds)
    .map((turnId) => state.turns.get(turnId))
    .filter(
      (recorded): recorded is NonNullable<typeof recorded> =>
        recorded !== undefined,
    )
    .sort((a, b) => a.seq - b.seq);

  const eligibleCount = Math.max(
    0,
    visibleTurns.length - state.budget.compactionKeepRecentTurns,
  );
  const eligible = visibleTurns.slice(0, eligibleCount);

  const spans: CompactionSpan[] = [];
  let currentIds: TurnId[] = [];
  let currentTurns: AtomicTurnGroup[] = [];
  let prevSeq: number | null = null;

  const flush = (): void => {
    if (currentIds.length > 0) {
      spans.push({
        turnIds: currentIds,
        turns: currentTurns,
      });
      currentIds = [];
      currentTurns = [];
    }
  };

  for (const recorded of eligible) {
    // Flush if any chronological Zone 4 barrier sits strictly between prevSeq and recorded.seq
    if (prevSeq !== null) {
      const lastSeq = prevSeq;
      const hasBarrierBetween = barrierSeqs.some(
        (seq) => seq > lastSeq && seq < recorded.seq,
      );
      if (hasBarrierBetween) {
        flush();
      }
    }

    // Any turn anchored by an active in-place pin is a hard barrier (kept verbatim!)
    if (pinnedTurnIds.has(recorded.turnGroup.turnId)) {
      flush();
      prevSeq = recorded.seq;
      continue;
    }

    currentIds.push(recorded.turnGroup.turnId);
    currentTurns.push(
      applyStage1MasksForTurn(
        recorded.turnGroup,
        masks,
        recorded.turnGroup.turnId,
      ),
    );
    prevSeq = recorded.seq;
  }

  flush();
  return spans;
}

export interface BuildCompactionEventInput {
  readonly state: CanonicalSessionState;
  readonly span: CompactionSpan;
  readonly summaryText: string;
  readonly idGenerator: IdGenerator;
  readonly now: number;
}

export function buildCompactionEvent(
  input: BuildCompactionEventInput,
): CompactionRecordedEvent {
  const { state, span, summaryText, idGenerator, now } = input;
  if (!state.opened || state.activeTaskId === null) {
    throw new InvariantViolationError(
      "Cannot build CompactionRecordedEvent without an active task.",
    );
  }
  if (span.turnIds.length === 0) {
    throw new InvariantViolationError(
      "Cannot build CompactionRecordedEvent for an empty span.",
    );
  }

  return {
    ...nextEventBase(state, idGenerator, now),
    type: "CompactionRecorded",
    compactionId: asCompactionId(idGenerator.next("comp")),
    taskId: state.activeTaskId,
    replacedTurnIds: [...span.turnIds],
    summaryText,
    provenanceTurnIds: [...span.turnIds],
  };
}
