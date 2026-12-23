import type {
  LessonProposalPayload,
  Pin,
  PinKind,
  Proposal,
  TaskStub,
} from "../domain/entities.js";
import { assertPinKind } from "../domain/entry-validation.js";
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
import {
  selectActiveConsolidatedPins,
  selectActiveStubs,
} from "./selectors.js";

// Internal (not on the compiler barrel): pure planning steps of ContextSession's
// governance operations (proposal approval, pin consolidation). The session keeps the
// awaits (token counting, summarizer, governance port) and the commits.

// Public type, re-exported by application/session-types.ts. Declared here so the planning
// steps below share the public declaration instead of keeping a copy that could drift.
/** Edits a caller may apply when approving a proposal with `ContextSession.approveProposal`. */
export interface ApproveProposalEdits {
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
  edits: ApproveProposalEdits | undefined,
): string {
  return edits?.editedContent ?? payload.content;
}

export interface PlanApprovedArtifactInput {
  readonly state: CanonicalSessionState;
  readonly proposal: Proposal;
  readonly edits: ApproveProposalEdits | undefined;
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
    if (edits?.editedPinKind !== undefined) {
      assertPinKind(edits.editedPinKind, "editedPinKind");
    }
    // In place under the active task, also for an earlier task's proposal approved late,
    // so the Zone 1–3 prefix does not change mid-task; consolidated with no active task.
    const placement = state.activeTaskId !== null ? "in-place" : "consolidated";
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
      ...(replacesLessonIds !== undefined
        ? { replacesLessonIds: [...replacesLessonIds] }
        : {}),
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
  const activePins = selectActiveConsolidatedPins(state);

  if (activePins.length === 0) {
    throw new InvariantViolationError(
      "No active consolidated Zone 3 pins available to consolidate.",
    );
  }

  if (!includeStubs) {
    return { activePins };
  }
  return { activePins, activeStubs: selectActiveStubs(state) };
}

/**
 * The draft to diff and commit: without stubs, any `rangeStub` the summarizer returned is
 * dropped (everything else, such as its `rationale`, is kept for the person approving).
 */
export function normalizeConsolidationDraft(
  rawDraft: ConsolidationDraft,
  includeStubs: boolean,
): ConsolidationDraft {
  if (includeStubs) {
    return rawDraft;
  }
  const { rangeStub: _dropped, ...withoutStubs } = rawDraft;
  return withoutStubs;
}
