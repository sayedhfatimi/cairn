import { deepClone } from "../domain/clone.js";
import type { HandoffBundle, ProposalPayload } from "../domain/entities.js";
import { InvariantViolationError } from "../domain/errors.js";
import type { HandoffIngestedEvent } from "../domain/events.js";
import {
  type ArchiveRef,
  asEventId,
  asIngestId,
  asProposalId,
  asStubId,
  asTaskId,
  type PinId,
  type ProposalId,
  type TaskId,
} from "../domain/ids.js";
import type { CanonicalSessionState } from "../domain/state.js";
import { CAIRN_SCHEMA_VERSION } from "../domain/types.js";
import type { IdGenerator } from "../ports/runtime.js";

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

  const activePins = [...state.pins.values()]
    .filter(
      (p) =>
        p.status === "active" && (pinIdSet === null || pinIdSet.has(p.pinId)),
    )
    .sort((a, b) => a.createdSeq - b.createdSeq)
    .map((p) => ({
      pinId: p.pinId,
      kind: p.kind,
      content: p.content,
      provenance: deepClone(p.provenance),
    }));

  const activeLessons = includeLessons
    ? [...state.lessons.values()]
        .filter((l) => l.status === "active")
        .sort((a, b) => a.createdSeq - b.createdSeq)
        .map((l) => ({
          lessonId: l.lessonId,
          content: l.content,
        }))
    : [];

  const taskStubs = includeStubs
    ? [...state.stubs.values()]
        .filter((s) => s.status === "active")
        .sort((a, b) => a.createdSeq - b.createdSeq)
        .map((s) => ({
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

  const { idGenerator, now, includePlanProposal = false } = options;
  const sourceTaskId =
    parentState.activeTaskId ??
    options.fallbackTaskId ??
    asTaskId(`handoff-${bundle.sourceSessionId}`);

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

  const proposals: {
    readonly proposalId: ProposalId;
    readonly payload: ProposalPayload;
    readonly provenance: { readonly sourceTaskId: TaskId };
  }[] = [];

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

  if (includePlanProposal && bundle.livingPlan != null) {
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

  return {
    eventId: asEventId(idGenerator.next("ev")),
    seq: parentState.lastSeq + 1,
    timestamp: now,
    schemaVersion: CAIRN_SCHEMA_VERSION,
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
