import type {
  LessonProposalPayload,
  Pin,
  PinKind,
  Proposal,
  TaskStub,
} from "../domain/entities.js";
import { InvariantViolationError } from "../domain/errors.js";
import type { AppliedProposalArtifact } from "../domain/events.js";
import {
  asLessonId,
  asPinId,
  type LessonId,
  type ProposalId,
} from "../domain/ids.js";
import type { CanonicalSessionState } from "../domain/state.js";
import type { IdGenerator } from "../ports/runtime.js";
import type { ConsolidationDraft } from "../ports/summarization.js";

// Internal (not on the compiler barrel): pure planning steps of ContextSession's
// governance operations (proposal approval, pin consolidation). The session keeps the
// awaits (token counting, summarizer, governance port) and the commits.

/** Edits a caller may apply when approving a proposal (`ApproveProposalEdits`). */
export interface ProposalApprovalEdits {
  readonly editedContent?: string;
  readonly editedReason?: string;
  readonly editedPinKind?: PinKind;
  readonly replacesLessonIds?: readonly LessonId[];
}

/** The proposal `proposalId` names, if it is still pending; throws otherwise. */
export function requirePendingProposal(
  state: CanonicalSessionState,
  proposalId: ProposalId,
): Proposal {
  const proposal = state.proposals.get(proposalId);
  if (proposal === undefined) {
    throw new InvariantViolationError(`Unknown proposal "${proposalId}".`);
  }
  if (proposal.status !== "proposed") {
    throw new InvariantViolationError(
      `Proposal "${proposalId}" is already resolved (${proposal.status}).`,
    );
  }
  return proposal;
}

/** The lesson text an approval commits (whose tokens the session counts first). */
export function approvedLessonContent(
  payload: LessonProposalPayload,
  edits: ProposalApprovalEdits | undefined,
): string {
  return edits?.editedContent ?? payload.content;
}

export interface PlanApprovedArtifactInput {
  readonly state: CanonicalSessionState;
  readonly proposal: Proposal;
  readonly edits: ProposalApprovalEdits | undefined;
  readonly idGenerator: IdGenerator;
  /** Token count of `approvedLessonContent(...)`; required for a lesson proposal. */
  readonly lessonTokenCount?: number;
}

/**
 * The artifact an approval applies. Draws a `pin` id for a pin proposal or a `lesson` id
 * for a lesson proposal (call it where the session drew that id before: after counting a
 * lesson's tokens, before the event envelope).
 */
export function planApprovedArtifact(
  input: PlanApprovedArtifactInput,
): AppliedProposalArtifact {
  const { state, proposal, edits, idGenerator } = input;
  if (proposal.payload.kind === "pin") {
    const placement =
      state.activeTaskId !== null &&
      proposal.createdTaskId === state.activeTaskId
        ? "in-place"
        : "consolidated";
    return {
      kind: "pin",
      pinId: asPinId(idGenerator.next("pin")),
      placement,
      ...(edits?.editedContent !== undefined
        ? { editedContent: edits.editedContent }
        : {}),
      ...(edits?.editedPinKind !== undefined
        ? { editedPinKind: edits.editedPinKind }
        : {}),
    };
  }
  if (proposal.payload.kind === "lesson") {
    const tokenCount = input.lessonTokenCount;
    if (tokenCount === undefined) {
      throw new InvariantViolationError(
        "planApprovedArtifact() needs lessonTokenCount for a lesson proposal.",
      );
    }
    const replacesLessonIds =
      edits?.replacesLessonIds ?? proposal.payload.replacesLessonIds;
    return {
      kind: "lesson",
      lessonId: asLessonId(idGenerator.next("lesson")),
      tokenCount,
      ...(edits?.editedContent !== undefined
        ? { editedContent: edits.editedContent }
        : {}),
      ...(replacesLessonIds !== undefined ? { replacesLessonIds } : {}),
    };
  }
  return {
    kind: "plan",
    ...(edits?.editedContent !== undefined
      ? { editedContent: edits.editedContent }
      : {}),
    ...(edits?.editedReason !== undefined
      ? { editedReason: edits.editedReason }
      : {}),
  };
}

export interface ConsolidationSources {
  readonly activePins: readonly Pin[];
  /** Present only when stubs are included. */
  readonly activeStubs?: readonly TaskStub[];
}

/** What `consolidatePins` hands the summarizer; throws when there is no Zone 3 pin. */
export function selectConsolidationSources(
  state: CanonicalSessionState,
  includeStubs: boolean,
): ConsolidationSources {
  const activePins = [...state.pins.values()]
    .filter((p) => p.status === "active" && p.placement === "consolidated")
    .sort((a, b) => a.createdSeq - b.createdSeq);

  if (activePins.length === 0) {
    throw new InvariantViolationError(
      "No active consolidated Zone 3 pins available to consolidate.",
    );
  }

  if (!includeStubs) {
    return { activePins };
  }
  const activeStubs = [...state.stubs.values()]
    .filter((s) => s.status === "active")
    .sort((a, b) => a.createdSeq - b.createdSeq);
  return { activePins, activeStubs };
}

/** The draft to diff and commit: without stubs, any `rangeStub` the summarizer returned is dropped. */
export function normalizeConsolidationDraft(
  rawDraft: ConsolidationDraft,
  includeStubs: boolean,
): ConsolidationDraft {
  return includeStubs ? rawDraft : { mergedPins: rawDraft.mergedPins };
}
