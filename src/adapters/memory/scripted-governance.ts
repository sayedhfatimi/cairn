import type {
  BudgetConflict,
  ColdCacheAction,
  ColdCacheAdvisory,
  ColdCacheConfirmation,
  ConsolidationDiff,
  GovernancePort,
  Proposal,
  ProposalDecision,
} from "../../core/index.js";

export interface ScriptedGovernanceOptions {
  readonly approveConsolidation?: boolean;
  readonly proposalDecisions?: (
    proposals: readonly Proposal[],
  ) => readonly ProposalDecision[];
  readonly coldCacheAction?: ColdCacheAction;
}

export class ScriptedGovernancePort implements GovernancePort {
  readonly presentedProposals: (readonly Proposal[])[] = [];
  readonly presentedDiffs: ConsolidationDiff[] = [];
  readonly presentedConflicts: BudgetConflict[] = [];
  readonly presentedColdCacheAdvisories: (
    | ColdCacheAdvisory
    | ColdCacheConfirmation
  )[] = [];

  private readonly options: ScriptedGovernanceOptions;

  constructor(options: ScriptedGovernanceOptions = {}) {
    this.options = options;
  }

  async presentProposals(
    proposals: readonly Proposal[],
  ): Promise<readonly ProposalDecision[]> {
    this.presentedProposals.push(proposals);
    if (this.options.proposalDecisions !== undefined) {
      return this.options.proposalDecisions(proposals);
    }
    return [];
  }

  async presentConsolidationDiff(diff: ConsolidationDiff): Promise<boolean> {
    this.presentedDiffs.push(diff);
    return this.options.approveConsolidation ?? false;
  }

  async presentBudgetConflict(conflict: BudgetConflict): Promise<void> {
    this.presentedConflicts.push(conflict);
  }

  async presentColdCacheAdvisory(
    advisory: ColdCacheAdvisory | ColdCacheConfirmation,
  ): Promise<ColdCacheAction> {
    this.presentedColdCacheAdvisories.push(advisory);
    return this.options.coldCacheAction ?? "proceed";
  }
}
