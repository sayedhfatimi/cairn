import { InvariantViolationError } from "../domain/errors.js";
import type { CompactionRecordedEvent } from "../domain/events.js";
import {
  asCompactionId,
  asEventId,
  type ToolCallId,
  type TurnId,
} from "../domain/ids.js";
import type { CanonicalSessionState } from "../domain/state.js";
import { type AtomicTurnGroup, CAIRN_SCHEMA_VERSION } from "../domain/types.js";
import type { IdGenerator } from "../ports/runtime.js";

export interface CompactionSpan {
  readonly turnIds: readonly TurnId[];
  readonly turns: readonly AtomicTurnGroup[];
}

function applyMasksForCompaction(
  group: AtomicTurnGroup,
  maskByTool: ReadonlyMap<ToolCallId, string> | undefined,
): AtomicTurnGroup {
  if (
    group.kind !== "tool_exchange" ||
    maskByTool === undefined ||
    maskByTool.size === 0
  ) {
    return group;
  }
  return {
    ...group,
    toolResults: group.toolResults.map((res) => {
      const placeholder = maskByTool.get(res.toolCallId);
      return placeholder !== undefined ? { ...res, content: placeholder } : res;
    }),
  };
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

  const replacedTurnIds = new Set<TurnId>();
  for (const comp of state.compactions) {
    if (comp.taskId !== activeTaskId) continue;
    for (const tid of comp.replacedTurnIds) {
      replacedTurnIds.add(tid);
    }
  }

  // Build Stage-1 mask map so summarizer receives already-masked payloads
  const masksByTurn = new Map<TurnId, Map<ToolCallId, string>>();
  for (const batch of state.maskBatches) {
    if (batch.taskId !== activeTaskId) continue;
    for (const target of batch.targets) {
      let map = masksByTurn.get(target.turnId);
      if (map === undefined) {
        map = new Map();
        masksByTurn.set(target.turnId, map);
      }
      map.set(target.toolCallId, target.placeholder);
    }
  }

  // Gather active in-place pins: both turn-anchored barriers and standalone seq barriers
  const pinnedTurnIds = new Set<TurnId>();
  const standalonePinSeqs: number[] = [];
  for (const pin of state.pins.values()) {
    if (
      pin.status !== "active" ||
      pin.placement !== "in-place" ||
      pin.createdTaskId !== activeTaskId
    ) {
      continue;
    }
    if (pin.provenance.sourceTurnId !== undefined) {
      pinnedTurnIds.add(pin.provenance.sourceTurnId);
    } else {
      standalonePinSeqs.push(pin.createdSeq);
    }
  }
  standalonePinSeqs.sort((a, b) => a - b);

  const visibleTurns = activeTask.turnIds
    .filter((tid) => !replacedTurnIds.has(tid))
    .map((tid) => state.turns.get(tid))
    .filter((rec): rec is NonNullable<typeof rec> => rec !== undefined)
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
    // Flush if a standalone in-place pin sits chronologically between prevSeq and recorded.seq
    if (prevSeq !== null) {
      const lastSeq = prevSeq;
      const hasBarrierBetween = standalonePinSeqs.some(
        (pinSeq) => pinSeq > lastSeq && pinSeq < recorded.seq,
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
      applyMasksForCompaction(
        recorded.turnGroup,
        masksByTurn.get(recorded.turnGroup.turnId),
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
    eventId: asEventId(idGenerator.next("ev")),
    seq: state.lastSeq + 1,
    timestamp: now,
    schemaVersion: CAIRN_SCHEMA_VERSION,
    type: "CompactionRecorded",
    compactionId: asCompactionId(idGenerator.next("comp")),
    taskId: state.activeTaskId,
    replacedTurnIds: [...span.turnIds],
    summaryText,
    provenanceTurnIds: [...span.turnIds],
  };
}
