import { deepClone } from "../domain/clone.js";
import type { HandoffBundle } from "../domain/entities.js";
import {
  assertFallbackTaskId,
  assertPinKind,
  assertStubArchiveRef,
} from "../domain/entry-validation.js";
import { InvariantViolationError } from "../domain/errors.js";
import type {
  HandoffIngestedEvent,
  IngestedProposalSpec,
} from "../domain/events.js";
import {
  type ArchiveRef,
  asIngestId,
  asProposalId,
  asStubId,
  type PinId,
  type TaskId,
} from "../domain/ids.js";
import type { CanonicalSessionState } from "../domain/state.js";
import { CAIRN_SCHEMA_VERSION } from "../domain/types.js";
import type { IdGenerator } from "../ports/runtime.js";
import { nextEventBase } from "./event-base.js";
import {
  selectActiveLessons,
  selectActiveStubs,
  sortedByCreatedSeq,
} from "./selectors.js";
import { handoffSourceTaskId } from "./source-task.js";

export interface HandoffFilter {
  readonly includePlan?: boolean;
  readonly pinIds?: readonly PinId[];
  readonly includeLessons?: boolean;
  readonly includeStubs?: boolean;
  readonly summaryLine?: string;
}

export function exportHandoff(
  state: CanonicalSessionState,
  filter: HandoffFilter = {},
  now: number,
): HandoffBundle {
  if (!state.opened || state.sessionId === null) {
    throw new InvariantViolationError(
      "Cannot export handoff from an unopened session.",
    );
  }

  const includePlan = filter.includePlan ?? true;
  const includeLessons = filter.includeLessons ?? true;
  const includeStubs = filter.includeStubs ?? true;
  const pinIdSet =
    filter.pinIds !== undefined ? new Set<PinId>(filter.pinIds) : null;

  const activePins = sortedByCreatedSeq(
    state.pins.values(),
    (p) =>
      p.status === "active" && (pinIdSet === null || pinIdSet.has(p.pinId)),
  ).map((p) => ({
    pinId: p.pinId,
    kind: p.kind,
    content: p.content,
    provenance: deepClone(p.provenance),
  }));

  const activeLessons = includeLessons
    ? selectActiveLessons(state).map((l) => ({
        lessonId: l.lessonId,
        content: l.content,
      }))
    : [];

  const taskStubs = includeStubs
    ? selectActiveStubs(state).map((s) => ({
        stubId: s.stubId,
        outcome: s.outcome,
        summaryLine: s.summaryLine,
        archiveRefs: [...s.archiveRefs],
      }))
    : [];

  const livingPlan =
    includePlan && state.livingPlan !== null
      ? {
          revision: state.livingPlan.revision,
          content: state.livingPlan.content,
          reason: state.livingPlan.reason,
        }
      : null;

  const summaryLine =
    filter.summaryLine?.trim() ||
    `Handoff from session ${state.sessionId} (${activePins.length} pins, ${activeLessons.length} lessons, ${taskStubs.length} stubs)`;

  return {
    schemaVersion: CAIRN_SCHEMA_VERSION,
    sourceSessionId: state.sessionId,
    exportedAt: now,
    summaryLine,
    livingPlan,
    activePins,
    activeLessons,
    taskStubs,
  };
}

export interface IngestHandoffOptions {
  readonly idGenerator: IdGenerator;
  readonly now: number;
  readonly includePlanProposal?: boolean;
  readonly fallbackTaskId?: TaskId;
}

function assertValidHandoffBundle(bundle: HandoffBundle): void {
  if (bundle.schemaVersion !== CAIRN_SCHEMA_VERSION) {
    throw new InvariantViolationError(
      `Unsupported HandoffBundle schemaVersion: ${String(bundle.schemaVersion)}.`,
    );
  }
  if (
    typeof bundle.sourceSessionId !== "string" ||
    bundle.sourceSessionId.trim().length === 0
  ) {
    throw new InvariantViolationError(
      "HandoffBundle.sourceSessionId must be a non-empty string.",
    );
  }
  if (
    typeof bundle.summaryLine !== "string" ||
    bundle.summaryLine.trim().length === 0
  ) {
    throw new InvariantViolationError(
      "HandoffBundle.summaryLine must be a non-empty string.",
    );
  }
  if (
    !Array.isArray(bundle.activePins) ||
    !Array.isArray(bundle.activeLessons) ||
    !Array.isArray(bundle.taskStubs)
  ) {
    throw new InvariantViolationError(
      "HandoffBundle must contain activePins, activeLessons, and taskStubs arrays.",
    );
  }
  for (const pin of bundle.activePins) {
    assertPinKind(pin.kind, "HandoffBundle pin kind");
  }
  for (const stub of bundle.taskStubs) {
    if (!Array.isArray(stub.archiveRefs)) {
      throw new InvariantViolationError(
        "HandoffBundle taskStubs must each contain an archiveRefs array.",
      );
    }
    for (const ref of stub.archiveRefs) {
      assertStubArchiveRef(ref);
    }
  }
}

/** Every stub's archive refs, first occurrence order, without duplicates. */
function collectBundleArchiveRefs(bundle: HandoffBundle): ArchiveRef[] {
  const archiveRefs: ArchiveRef[] = [];
  const seenRefs = new Set<ArchiveRef>();
  for (const stub of bundle.taskStubs) {
    for (const ref of stub.archiveRefs) {
      if (!seenRefs.has(ref)) {
        seenRefs.add(ref);
        archiveRefs.push(ref);
      }
    }
  }
  return archiveRefs;
}

/** One proposal per pin, then per lesson, then (opt-in) the plan; draws a `prop` id each. */
function buildIngestedProposals(
  bundle: HandoffBundle,
  sourceTaskId: TaskId,
  idGenerator: IdGenerator,
  includePlanProposal: boolean,
): IngestedProposalSpec[] {
  const proposals: IngestedProposalSpec[] = [];

  for (const pin of bundle.activePins) {
    proposals.push({
      proposalId: asProposalId(idGenerator.next("prop")),
      payload: {
        kind: "pin",
        pinKind: pin.kind,
        content: pin.content,
      },
      provenance: { sourceTaskId },
    });
  }

  for (const lesson of bundle.activeLessons) {
    proposals.push({
      proposalId: asProposalId(idGenerator.next("prop")),
      payload: {
        kind: "lesson",
        content: lesson.content,
      },
      provenance: { sourceTaskId },
    });
  }

  if (
    includePlanProposal &&
    bundle.livingPlan !== null &&
    bundle.livingPlan !== undefined
  ) {
    proposals.push({
      proposalId: asProposalId(idGenerator.next("prop")),
      payload: {
        kind: "plan",
        content: bundle.livingPlan.content,
        reason: `Handoff from ${bundle.sourceSessionId}: ${bundle.livingPlan.reason}`,
      },
      provenance: { sourceTaskId },
    });
  }

  return proposals;
}

export function planHandoffIngest(
  parentState: CanonicalSessionState,
  bundle: HandoffBundle,
  options: IngestHandoffOptions,
): HandoffIngestedEvent {
  if (!parentState.opened || parentState.sessionId === null) {
    throw new InvariantViolationError(
      "Cannot ingest handoff into an unopened session.",
    );
  }
  assertValidHandoffBundle(bundle);
  assertFallbackTaskId(options.fallbackTaskId);

  const { idGenerator, now, includePlanProposal = false } = options;
  const sourceTaskId =
    parentState.activeTaskId ??
    options.fallbackTaskId ??
    handoffSourceTaskId(bundle.sourceSessionId);

  const archiveRefs = collectBundleArchiveRefs(bundle);
  const proposals = buildIngestedProposals(
    bundle,
    sourceTaskId,
    idGenerator,
    includePlanProposal,
  );

  return {
    ...nextEventBase(parentState, idGenerator, now),
    type: "HandoffIngested",
    ingestId: asIngestId(idGenerator.next("ingest")),
    sourceSessionId: bundle.sourceSessionId,
    stub: {
      stubId: asStubId(idGenerator.next("stub")),
      summaryLine: bundle.summaryLine,
      archiveRefs,
    },
    proposals,
  };
}
