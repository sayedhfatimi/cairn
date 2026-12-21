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

export type ColdCacheAction = "proceed" | "prune_task" | "compact" | "cancel";

export interface GovernancePort {
  presentProposals?(
    proposals: readonly Proposal[],
  ): Promise<readonly ProposalDecision[]>;
  presentConsolidationDiff?(diff: ConsolidationDiff): Promise<boolean>;
  presentBudgetConflict?(conflict: BudgetConflict): Promise<void>;
  presentColdCacheAdvisory?(
    advisory: ColdCacheAdvisory | ColdCacheConfirmation,
  ): Promise<ColdCacheAction>;
}
