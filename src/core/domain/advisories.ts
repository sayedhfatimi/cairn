import type { PinId, TaskId } from "./ids.js";
import type { ControllerMode } from "./types.js";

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

/**
 * Non-blocking advisory from `prepareRequest` when automatic Stage-2 compaction failed
 * (the summarizer threw) for a request that needed compaction only because Zone 4 passed
 * `compactionThreshold`. The compiled request still fits the context window, so it is
 * returned uncompacted; a request that overflows the window still rejects with the error.
 * Only summarizer errors are reported this way (invariant and store errors reject).
 * After such a failure, automatic threshold-only Stage 2 pauses (60 s, doubling on each
 * consecutive failure up to 15 min, measured with the session clock; in memory only) and
 * each request needing it in the meantime carries this advisory for the last failure.
 * An overflowing request and an explicit `compactWorkingMaterial` call still run Stage 2,
 * and any Stage-2 run that compacts ends the pause.
 */
export interface CompactionFailedAdvisory {
  readonly kind: "CompactionFailedAdvisory";
  /** The summarizer error's message. */
  readonly error: string;
  /** Zone 4 working tokens (pending input included) of the returned request. */
  readonly workingTokens: number;
  readonly compactionThreshold: number;
  readonly message: string;
}

/**
 * A committed Living Plan revision the `PlanMirror` failed to write (open, `updatePlan`
 * or a plan approval). The operation itself succeeded; this is reported once per
 * revision, with the next `prepareRequest` result unless a retry has written it by then.
 * The write is retried before later operations (the next, then with doubling gaps).
 */
export interface PlanMirrorWriteFailedAdvisory {
  readonly kind: "PlanMirrorWriteFailedAdvisory";
  readonly revision: number;
  /** The mirror error's message. */
  readonly error: string;
  readonly message: string;
}

export type RequestAdvisory =
  | ColdCacheAdvisory
  | ConsolidationSuggestedAdvisory
  | Zone4PressureAdvisory
  | CompactionFailedAdvisory
  | PlanMirrorWriteFailedAdvisory;

export type PrepareBlockReason = BudgetConflict | ColdCacheConfirmation;

export interface PrefixTelemetry {
  readonly prefixFingerprint: string;
  readonly modelId: string;
  readonly zoneTokens: ZoneTokenBreakdown;
  readonly lastRequestAt: number | null;
  readonly coldCacheDetected: boolean;
}
