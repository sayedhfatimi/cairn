import { InvariantViolationError } from "./errors.js";

export interface BudgetConfig {
  readonly outputReserve: number;
  readonly lessonsCap: number;
  readonly pinsSoftCap: number;
  readonly minWorkingHeadroom: number;
  readonly compactionThreshold: number;
  readonly minReclaimTokens: number;
  readonly maskRecencyTurns: number;
  readonly minMaskTargetTokens: number;
  readonly compactionKeepRecentTurns: number;
  readonly coldCacheThresholdTokens: number;
}

export const DEFAULT_BUDGET_CONFIG: BudgetConfig = {
  outputReserve: 8_192,
  lessonsCap: 1_500,
  pinsSoftCap: 8_000,
  minWorkingHeadroom: 16_384,
  compactionThreshold: 48_000,
  minReclaimTokens: 2_000,
  maskRecencyTurns: 2,
  minMaskTargetTokens: 400,
  compactionKeepRecentTurns: 1,
  coldCacheThresholdTokens: 4_000,
};

function assertNonNegativeFinite(value: number, label: string): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new InvariantViolationError(
      `BudgetConfig.${label} must be a non-negative finite number, got ${value}.`,
    );
  }
}

function assertNonNegativeInteger(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new InvariantViolationError(
      `BudgetConfig.${label} must be a non-negative integer, got ${value}.`,
    );
  }
}

export function validateBudgetConfig(config: BudgetConfig): void {
  assertNonNegativeFinite(config.outputReserve, "outputReserve");
  assertNonNegativeFinite(config.lessonsCap, "lessonsCap");
  assertNonNegativeFinite(config.pinsSoftCap, "pinsSoftCap");
  assertNonNegativeFinite(config.minWorkingHeadroom, "minWorkingHeadroom");
  assertNonNegativeFinite(config.compactionThreshold, "compactionThreshold");
  assertNonNegativeFinite(config.minReclaimTokens, "minReclaimTokens");
  assertNonNegativeInteger(config.maskRecencyTurns, "maskRecencyTurns");
  assertNonNegativeFinite(config.minMaskTargetTokens, "minMaskTargetTokens");
  assertNonNegativeInteger(
    config.compactionKeepRecentTurns,
    "compactionKeepRecentTurns",
  );
  assertNonNegativeFinite(
    config.coldCacheThresholdTokens,
    "coldCacheThresholdTokens",
  );
}

export interface ZoneTokenBreakdown {
  readonly zone1Header: number;
  readonly zone2LivingPlan: number;
  readonly zone3Survivors: number;
  readonly zone3Pins: number;
  readonly zone3Lessons: number;
  readonly zone3Stubs: number;
  readonly zone4WorkingMaterial: number;
  readonly pendingInput: number;
  readonly totalInput: number;
  readonly outputReserve: number;
  readonly maxContextWindow: number;
  readonly availableWorkingHeadroom: number;
}

export type BudgetConflictCause =
  "protected_headroom_breached" | "working_material_overflow";

export interface BudgetConflict {
  readonly kind: "BudgetConflict";
  readonly cause: BudgetConflictCause;
  readonly breakdown: ZoneTokenBreakdown;
  readonly minWorkingHeadroom: number;
  readonly inPlacePinTokens: number;
  readonly message: string;
}

export interface ColdCacheAdvisory {
  readonly kind: "ColdCacheAdvisory";
  readonly idleTimeMs: number;
  readonly cacheTTLMs: number;
  readonly staleWorkingTokens: number;
  readonly message: string;
}

export interface ColdCacheConfirmation {
  readonly kind: "ColdCacheConfirmation";
  readonly idleTimeMs: number;
  readonly cacheTTLMs: number;
  readonly staleWorkingTokens: number;
  readonly message: string;
}

export interface ConsolidationSuggestedAdvisory {
  readonly kind: "ConsolidationSuggestedAdvisory";
  readonly activePinCount: number;
  readonly activePinTokens: number;
  readonly pinsSoftCap: number;
  readonly message: string;
}

export type RequestAdvisory =
  ColdCacheAdvisory | ConsolidationSuggestedAdvisory;

export type PrepareBlockReason = BudgetConflict | ColdCacheConfirmation;

export interface PrefixTelemetry {
  readonly prefixFingerprint: string;
  readonly modelId: string;
  readonly zoneTokens: ZoneTokenBreakdown;
  readonly lastRequestAt: number | null;
  readonly coldCacheDetected: boolean;
}
