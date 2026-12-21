import { InvariantViolationError } from "../domain/errors.js";
import type {
  ConsolidatedPinSpec,
  ConsolidationCommittedEvent,
  RangeStubSpec,
} from "../domain/events.js";
import {
  type ArchiveRef,
  asConsolidationId,
  asPinId,
  asStubId,
  type PinId,
  type StubId,
} from "../domain/ids.js";
import type { CanonicalSessionState } from "../domain/state.js";
import type { ConsolidationDiff } from "../ports/governance.js";
import type { IdGenerator } from "../ports/runtime.js";
import type { ConsolidationDraft } from "../ports/summarization.js";
import { nextEventBase } from "./event-base.js";
import {
  CONSOLIDATION_SOURCE_TASK_ID,
  resolveSourceTaskId,
} from "./source-task.js";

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

  const fallbackTaskId = resolveSourceTaskId(
    state,
    CONSOLIDATION_SOURCE_TASK_ID,
  );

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
    ...nextEventBase(state, idGenerator, now),
    type: "ConsolidationCommitted",
    consolidationId: asConsolidationId(idGenerator.next("cons")),
    sourcePinIds: [...sourcePinSet],
    mergedPins,
    ...(rolledUpStubIds !== undefined ? { rolledUpStubIds } : {}),
    ...(rangeStub !== undefined ? { rangeStub } : {}),
  };
}
