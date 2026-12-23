import type {
  BudgetConflict,
  ColdCacheAdvisory,
  ColdCacheConfirmation,
} from "../domain/advisories.js";
import type {
  Pin,
  Proposal,
  ProposalResolution,
  TaskStub,
} from "../domain/entities.js";
import type { LessonId, ProposalId } from "../domain/ids.js";
import type { ConsolidationDraft } from "./summarization.js";

export type ProposalDecision =
  | {
      readonly proposalId: ProposalId;
      readonly decision: Extract<ProposalResolution, "approved">;
      readonly editedContent?: string;
      readonly editedReason?: string;
      readonly replacesLessonIds?: readonly LessonId[];
    }
  | {
      readonly proposalId: ProposalId;
      readonly decision: Extract<ProposalResolution, "rejected">;
    };

export interface ConsolidationDiff {
  readonly beforePins: readonly Pin[];
  readonly beforeStubs: readonly TaskStub[];
  readonly draft: ConsolidationDraft;
}

/**
 * @deprecated Not used by core: `presentColdCacheAdvisory` is never called. Kept for
 * compatibility.
 */
export type ColdCacheAction = "proceed" | "prune_task" | "compact" | "cancel";

/**
 * Optional host callbacks for decisions a person makes. Core calls only
 * `presentConsolidationDiff` (from `consolidatePins` without `approved`) and
 * `presentBudgetConflict` (when `prepareRequest` is blocked by a BudgetConflict).
 *
 * Both run outside the session's operation queue, so a callback may call back into the
 * session (for example `updateBudget` or `unpin`). `presentBudgetConflict` runs after the
 * blocked result is final and its outcome is not read; re-run `prepareRequest` after
 * fixing the budget. After `presentConsolidationDiff` approves, the merge is committed in
 * a new step that first checks its source pins and stubs: if they changed meanwhile,
 * `consolidatePins` rejects with `StaleConsolidationError` and commits nothing.
 * `consolidatePins` calls run one at a time, so this callback must not await
 * `consolidatePins` itself.
 */
export interface GovernancePort {
  /**
   * @deprecated Not called by core. Pending proposals come back from `closeTask`
   * (`pendingProposals`); resolve them with `approveProposal` / `rejectProposal`.
   */
  presentProposals?(
    proposals: readonly Proposal[],
  ): Promise<readonly ProposalDecision[]>;
  presentConsolidationDiff?(diff: ConsolidationDiff): Promise<boolean>;
  presentBudgetConflict?(conflict: BudgetConflict): Promise<void>;
  /**
   * @deprecated Not called by core. A cold cache shows up in `prepareRequest`: a
   * `ColdCacheAdvisory` in `advisories`, or (in `"confirm"` mode) a `blocked` result with
   * a `ColdCacheConfirmation`; re-run with `acknowledgeColdCache: true` to proceed.
   */
  presentColdCacheAdvisory?(
    advisory: ColdCacheAdvisory | ColdCacheConfirmation,
  ): Promise<ColdCacheAction>;
}
