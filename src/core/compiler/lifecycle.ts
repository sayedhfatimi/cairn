import type { Proposal } from "../domain/entities.js";
import { InvariantViolationError } from "../domain/errors.js";
import type {
  ConsolidatedPinSpec,
  ConsolidationCommittedEvent,
  RangeStubSpec,
  SpanRestoredEvent,
  TaskClosedEvent,
} from "../domain/events.js";
import {
  type ArchiveRef,
  asConsolidationId,
  asEventId,
  asPinId,
  asRestoreId,
  asStubId,
  asTaskId,
  makeArchiveRef,
  type PinId,
  parseArchiveRef,
  type StubId,
  type TurnId,
} from "../domain/ids.js";
import type { CanonicalSessionState } from "../domain/state.js";
import { CAIRN_SCHEMA_VERSION } from "../domain/types.js";
import type { ConsolidationDiff } from "../ports/governance.js";
import type { IdGenerator } from "../ports/runtime.js";
import type { ConsolidationDraft } from "../ports/summarization.js";
import { formatTurnGroupForCounting } from "./compile.js";

export interface PlanCloseTaskInput {
  readonly state: CanonicalSessionState;
  readonly outcome: "completed" | "abandoned";
  readonly stubLine?: string;
  readonly idGenerator: IdGenerator;
  readonly now: number;
}

export interface PlanCloseTaskResult {
  readonly event: TaskClosedEvent;
  readonly promotedPinIds: readonly PinId[];
  readonly pendingProposals: readonly Proposal[];
}

export function planCloseTask(input: PlanCloseTaskInput): PlanCloseTaskResult {
  const { state, outcome, idGenerator, now } = input;
  if (!state.opened || state.sessionId === null) {
    throw new InvariantViolationError("Cannot close task on unopened session.");
  }
  const activeTaskId = state.activeTaskId;
  if (activeTaskId === null) {
    throw new InvariantViolationError("No active task to close.");
  }
  const task = state.tasks.get(activeTaskId);
  if (task === undefined) {
    throw new InvariantViolationError(`Unknown active task "${activeTaskId}".`);
  }

  const promotedPinIds = [...state.pins.values()]
    .filter(
      (p) =>
        p.status === "active" &&
        p.placement === "in-place" &&
        p.createdTaskId === activeTaskId,
    )
    .sort((a, b) => a.createdSeq - b.createdSeq)
    .map((p) => p.pinId);

  const pendingProposals = [...state.proposals.values()]
    .filter((p) => p.status === "proposed")
    .sort((a, b) => a.createdSeq - b.createdSeq);

  const defaultLabel =
    task.title !== undefined && task.title.trim().length > 0
      ? `Task ${activeTaskId} (${task.title}) ${outcome}`
      : `Task ${activeTaskId} ${outcome}`;
  const stubLine =
    input.stubLine !== undefined && input.stubLine.trim().length > 0
      ? input.stubLine.trim()
      : defaultLabel;

  const event: TaskClosedEvent = {
    eventId: asEventId(idGenerator.next("ev")),
    seq: state.lastSeq + 1,
    timestamp: now,
    schemaVersion: CAIRN_SCHEMA_VERSION,
    type: "TaskClosed",
    taskId: activeTaskId,
    outcome,
    stubId: asStubId(idGenerator.next("stub")),
    stubLine,
    archiveRef: makeArchiveRef(state.sessionId, activeTaskId),
  };

  return { event, promotedPinIds, pendingProposals };
}

export interface PlanRestoreInput {
  readonly state: CanonicalSessionState;
  readonly archiveRef: ArchiveRef;
  readonly idGenerator: IdGenerator;
  readonly now: number;
}

export function planRestore(input: PlanRestoreInput): SpanRestoredEvent {
  const { state, archiveRef, idGenerator, now } = input;
  if (!state.opened || state.sessionId === null) {
    throw new InvariantViolationError(
      "Cannot restore archive into an unopened session.",
    );
  }
  if (state.activeTaskId === null) {
    throw new InvariantViolationError(
      "Cannot restore archive without an active task.",
    );
  }

  const parsed = parseArchiveRef(archiveRef);
  if (parsed.sessionId !== state.sessionId) {
    throw new InvariantViolationError(
      `ArchiveRef session "${parsed.sessionId}" does not match current session "${state.sessionId}".`,
    );
  }

  const sourceTask = state.tasks.get(parsed.taskId);
  if (sourceTask === undefined) {
    throw new InvariantViolationError(
      `ArchiveRef references unknown task "${parsed.taskId}".`,
    );
  }

  let turnIds: TurnId[];
  let content: string;

  if (parsed.turnId !== undefined) {
    const recorded = state.turns.get(parsed.turnId);
    if (recorded === undefined || recorded.taskId !== parsed.taskId) {
      throw new InvariantViolationError(
        `ArchiveRef references unknown turn "${parsed.turnId}" in task "${parsed.taskId}".`,
      );
    }
    turnIds = [parsed.turnId];

    if (parsed.toolCallId !== undefined) {
      if (recorded.turnGroup.kind !== "tool_exchange") {
        throw new InvariantViolationError(
          `Turn "${parsed.turnId}" is not a tool_exchange (cannot restore toolCallId "${parsed.toolCallId}").`,
        );
      }
      const match = recorded.turnGroup.toolResults.find(
        (r) => r.toolCallId === parsed.toolCallId,
      );
      if (match === undefined) {
        throw new InvariantViolationError(
          `Tool output "${parsed.toolCallId}" not found in turn "${parsed.turnId}".`,
        );
      }
      content = match.content;
    } else {
      content = formatTurnGroupForCounting(recorded.turnGroup);
    }
  } else {
    turnIds = [...sourceTask.turnIds];
    const chunks: string[] = [];
    for (const tid of sourceTask.turnIds) {
      const rec = state.turns.get(tid);
      if (rec !== undefined) {
        chunks.push(formatTurnGroupForCounting(rec.turnGroup));
      }
    }
    if (chunks.length === 0) {
      throw new InvariantViolationError(
        `Archived task "${parsed.taskId}" has no recorded turns to restore.`,
      );
    }
    content = chunks.join("\n---\n");
  }

  return {
    eventId: asEventId(idGenerator.next("ev")),
    seq: state.lastSeq + 1,
    timestamp: now,
    schemaVersion: CAIRN_SCHEMA_VERSION,
    type: "SpanRestored",
    restoreId: asRestoreId(idGenerator.next("restore")),
    taskId: state.activeTaskId,
    archiveRef,
    sourceTaskId: parsed.taskId,
    turnIds,
    content,
  };
}

export function buildConsolidationDiff(
  state: CanonicalSessionState,
  draft: ConsolidationDraft,
): ConsolidationDiff {
  const sourcePinSet = new Set<PinId>();
  for (const merged of draft.mergedPins) {
    for (const id of merged.mergedFrom) {
      sourcePinSet.add(id);
    }
  }

  const beforePins = [...state.pins.values()]
    .filter(
      (p) =>
        p.status === "active" &&
        p.placement === "consolidated" &&
        sourcePinSet.has(p.pinId),
    )
    .sort((a, b) => a.createdSeq - b.createdSeq);

  const rolledUpSet = new Set<StubId>(draft.rangeStub?.rolledUpStubIds ?? []);
  const beforeStubs = [...state.stubs.values()]
    .filter((s) => s.status === "active" && rolledUpSet.has(s.stubId))
    .sort((a, b) => a.createdSeq - b.createdSeq);

  return { beforePins, beforeStubs, draft };
}

export interface PlanConsolidationCommitInput {
  readonly state: CanonicalSessionState;
  readonly draft: ConsolidationDraft;
  readonly idGenerator: IdGenerator;
  readonly now: number;
}

export function planConsolidationCommit(
  input: PlanConsolidationCommitInput,
): ConsolidationCommittedEvent {
  const { state, draft, idGenerator, now } = input;
  if (!state.opened || state.sessionId === null) {
    throw new InvariantViolationError(
      "Cannot commit consolidation on unopened session.",
    );
  }
  if (draft.mergedPins.length === 0) {
    throw new InvariantViolationError(
      "ConsolidationDraft must produce at least one merged pin.",
    );
  }

  const sourcePinSet = new Set<PinId>();
  for (const merged of draft.mergedPins) {
    if (merged.mergedFrom.length === 0) {
      throw new InvariantViolationError(
        "Each merged pin must specify at least one mergedFrom PinId.",
      );
    }
    for (const srcId of merged.mergedFrom) {
      const existing = state.pins.get(srcId);
      if (
        existing === undefined ||
        existing.status !== "active" ||
        existing.placement !== "consolidated"
      ) {
        throw new InvariantViolationError(
          `Cannot consolidate pin "${srcId}": must be an active consolidated Zone 3 pin.`,
        );
      }
      sourcePinSet.add(srcId);
    }
  }

  const fallbackTaskId =
    state.activeTaskId ??
    state.taskOrder[state.taskOrder.length - 1] ??
    asTaskId("consolidation");

  const mergedPins: ConsolidatedPinSpec[] = draft.mergedPins.map(
    (draftPin) => ({
      pinId: asPinId(idGenerator.next("pin")),
      kind: "distilled",
      content: draftPin.content,
      provenance: { sourceTaskId: fallbackTaskId },
      createdTaskId: fallbackTaskId,
      mergedFrom: [...draftPin.mergedFrom],
    }),
  );

  let rolledUpStubIds: StubId[] | undefined;
  let rangeStub: RangeStubSpec | undefined;

  if (
    draft.rangeStub !== undefined &&
    draft.rangeStub.rolledUpStubIds.length > 0
  ) {
    const uniqueStubIds = [...new Set(draft.rangeStub.rolledUpStubIds)];
    const preservedRefs: ArchiveRef[] = [];
    const seenRefs = new Set<ArchiveRef>();
    for (const stubId of uniqueStubIds) {
      const existingStub = state.stubs.get(stubId);
      if (existingStub === undefined || existingStub.status !== "active") {
        throw new InvariantViolationError(
          `Cannot roll up stub "${stubId}": missing or already rolled up.`,
        );
      }
      for (const ref of existingStub.archiveRefs) {
        if (!seenRefs.has(ref)) {
          seenRefs.add(ref);
          preservedRefs.push(ref);
        }
      }
    }
    rolledUpStubIds = uniqueStubIds;
    rangeStub = {
      stubId: asStubId(idGenerator.next("stub")),
      summaryLine: draft.rangeStub.summaryLine,
      archiveRefs: preservedRefs,
    };
  }

  return {
    eventId: asEventId(idGenerator.next("ev")),
    seq: state.lastSeq + 1,
    timestamp: now,
    schemaVersion: CAIRN_SCHEMA_VERSION,
    type: "ConsolidationCommitted",
    consolidationId: asConsolidationId(idGenerator.next("cons")),
    sourcePinIds: [...sourcePinSet],
    mergedPins,
    ...(rolledUpStubIds !== undefined ? { rolledUpStubIds } : {}),
    ...(rangeStub !== undefined ? { rangeStub } : {}),
  };
}
