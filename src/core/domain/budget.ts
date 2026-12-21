import { InvariantViolationError } from "./errors.js";
import type { PinId, TaskId } from "./ids.js";
import type { ControllerMode } from "./types.js";

export interface BudgetConfig {
  readonly outputReserve: number;
  readonly lessonsCap: number;
  readonly pinsSoftCap: number;
  readonly minWorkingHeadroom: number;
  readonly compactionThreshold: number;
  /**
   * Optional working-token threshold at which `Zone4PressureAdvisory` is emitted
   * in `"reversible"` or `"autonomous"` controller modes.
   * - Omitted (`undefined`): defaults to `Math.round(compactionThreshold * 0.75)`
   *   (36,000 tokens at the default 48,000 `compactionThreshold`).
   * - `0`: disables in-loop Zone 4 pressure nudges explicitly.
   */
  readonly zone4NudgeThreshold?: number;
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

/**
 * Resolves the effective Zone 4 pressure-nudge threshold from a `BudgetConfig`.
 * Defaults to 75% of `compactionThreshold` when `zone4NudgeThreshold` is omitted,
 * or `0` when explicitly disabled.
 */
export function resolveZone4NudgeThreshold(
  config: Pick<BudgetConfig, "compactionThreshold" | "zone4NudgeThreshold">,
): number {
  if (config.zone4NudgeThreshold !== undefined) {
    return config.zone4NudgeThreshold;
  }
  return Math.round(config.compactionThreshold * 0.75);
}

interface BudgetKeyRule {
  /** Value must be a non-negative integer (otherwise: non-negative finite number). */
  readonly integer: boolean;
  /** Key may be omitted from a `BudgetConfig` (not part of `DEFAULT_BUDGET_CONFIG`). */
  readonly optional: boolean;
}

/**
 * One rule per `BudgetConfig` key, in `validateBudgetConfig` check order (the first
 * failing key decides the thrown error). The mapped type makes a new `BudgetConfig`
 * key a compile error until it is listed here, so validation and `sanitizeBudgetPatch`
 * cannot drift apart.
 */
const BUDGET_KEY_RULES: {
  readonly [K in keyof Required<BudgetConfig>]: BudgetKeyRule;
} = {
  outputReserve: { integer: false, optional: false },
  lessonsCap: { integer: false, optional: false },
  pinsSoftCap: { integer: false, optional: false },
  minWorkingHeadroom: { integer: false, optional: false },
  compactionThreshold: { integer: false, optional: false },
  zone4NudgeThreshold: { integer: false, optional: true },
  minReclaimTokens: { integer: false, optional: false },
  maskRecencyTurns: { integer: true, optional: false },
  minMaskTargetTokens: { integer: false, optional: false },
  compactionKeepRecentTurns: { integer: true, optional: false },
  coldCacheThresholdTokens: { integer: false, optional: false },
};

const BUDGET_KEYS_IN_CHECK_ORDER = Object.keys(
  BUDGET_KEY_RULES,
) as readonly (keyof BudgetConfig)[];

/** Required keys first (in `DEFAULT_BUDGET_CONFIG` order), then optional keys. */
const BUDGET_KEYS_IN_PATCH_ORDER: readonly (keyof BudgetConfig)[] = [
  ...BUDGET_KEYS_IN_CHECK_ORDER.filter((k) => !BUDGET_KEY_RULES[k].optional),
  ...BUDGET_KEYS_IN_CHECK_ORDER.filter((k) => BUDGET_KEY_RULES[k].optional),
];

export function validateBudgetConfig(config: BudgetConfig): void {
  for (const key of BUDGET_KEYS_IN_CHECK_ORDER) {
    const rule = BUDGET_KEY_RULES[key];
    const value = config[key];
    if (rule.optional && value === undefined) {
      continue;
    }
    if (rule.integer) {
      assertNonNegativeInteger(value as number, key);
    } else {
      assertNonNegativeFinite(value as number, key);
    }
  }
}

/**
 * Sanitizes an untrusted budget patch (e.g. host plugin configuration): keeps only known
 * `BudgetConfig` keys whose values are finite numbers `>= 0` (non-negative integers for
 * `maskRecencyTurns` / `compactionKeepRecentTurns`) and silently drops everything else.
 * Returns `{}` for non-objects, arrays and `null`. Values are read with `raw[key]`
 * (prototype-inclusive). Output keys follow `DEFAULT_BUDGET_CONFIG` order, then optional keys.
 */
export function sanitizeBudgetPatch(raw: unknown): Partial<BudgetConfig> {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const obj = raw as Record<string, unknown>;
  const clean: Record<string, number> = {};
  for (const key of BUDGET_KEYS_IN_PATCH_ORDER) {
    const value = obj[key];
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      continue;
    }
    if (BUDGET_KEY_RULES[key].integer && !Number.isInteger(value)) {
      continue;
    }
    clean[key] = value;
  }
  return clean as Partial<BudgetConfig>;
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

/** Fields shared by the cold-cache advisory and the blocking cold-cache confirmation. */
export interface ColdCacheNotice {
  readonly idleTimeMs: number;
  readonly cacheTTLMs: number;
  readonly staleWorkingTokens: number;
  readonly message: string;
}

export interface ColdCacheAdvisory extends ColdCacheNotice {
  readonly kind: "ColdCacheAdvisory";
}

export interface ColdCacheConfirmation extends ColdCacheNotice {
  readonly kind: "ColdCacheConfirmation";
}

export interface ConsolidationSuggestedAdvisory {
  readonly kind: "ConsolidationSuggestedAdvisory";
  readonly activePinCount: number;
  readonly activePinTokens: number;
  readonly pinsSoftCap: number;
  readonly message: string;
}

/**
 * Non-blocking advisory emitted when active Zone 4 working context reaches the
 * configured nudge threshold in `"reversible"` or `"autonomous"` controller modes.
 *
 * The `message` is intentionally deterministic (referencing `nudgeThreshold` rather
 * than live `workingTokens`) so harnesses can anchor it once per task without
 * invalidating provider KV-cache prefixes across subsequent turns.
 */
export interface Zone4PressureAdvisory {
  readonly kind: "Zone4PressureAdvisory";
  readonly taskId: TaskId;
  readonly workingTokens: number;
  readonly nudgeThreshold: number;
  readonly compactionThreshold: number;
  readonly controllerMode: ControllerMode;
  /** Active model-authored PinIds at compile time (useful for rolling-status pin hygiene). */
  readonly activeModelPinIds?: readonly PinId[];
  readonly message: string;
}

export type RequestAdvisory =
  ColdCacheAdvisory | ConsolidationSuggestedAdvisory | Zone4PressureAdvisory;

export type PrepareBlockReason = BudgetConflict | ColdCacheConfirmation;

export interface PrefixTelemetry {
  readonly prefixFingerprint: string;
  readonly modelId: string;
  readonly zoneTokens: ZoneTokenBreakdown;
  readonly lastRequestAt: number | null;
  readonly coldCacheDetected: boolean;
}
