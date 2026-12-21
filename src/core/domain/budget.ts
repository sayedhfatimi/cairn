import { InvariantViolationError } from "./errors.js";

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

/** Share of `compactionThreshold` used when `zone4NudgeThreshold` is omitted. */
const DEFAULT_ZONE4_NUDGE_RATIO = 0.75;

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
  return Math.round(config.compactionThreshold * DEFAULT_ZONE4_NUDGE_RATIO);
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
