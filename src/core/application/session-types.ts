import type {
  MaskableTurnClassifier,
  Stage1CacheEconomics,
  Stage1MaskSkipReason,
} from "../compiler/masking.js";
import type {
  PrefixTelemetry,
  PrepareBlockReason,
  RequestAdvisory,
} from "../domain/advisories.js";
import type { BudgetConfig } from "../domain/budget.js";
import type {
  LessonProvenance,
  PinKind,
  PinProvenance,
  Proposal,
  TaskCloseOutcome,
} from "../domain/entities.js";
import type {
  LessonId,
  PinId,
  ProposalId,
  SessionId,
  StubId,
} from "../domain/ids.js";
import type { RequestProjection } from "../domain/projection.js";
import type {
  ApprovalMode,
  ColdCacheMode,
  ControllerMode,
  EpistemicAuthority,
} from "../domain/types.js";
import type { ConsolidationDiff, GovernancePort } from "../ports/governance.js";
import type { PlanMirror } from "../ports/plan-mirror.js";
import type { ProviderAdapter } from "../ports/provider-adapter.js";
import type { Clock, IdGenerator } from "../ports/runtime.js";
import type { SessionStore } from "../ports/session-store.js";
import type { SummarizationPort } from "../ports/summarization.js";
import type { TokenCache } from "./token-cache.js";

// Public option and result types of `ContextSession` (re-exported by context-session.ts).

/** Ports and runtime dependencies shared by `ContextSession.open()` and `ContextSession.resume()`. */
export interface SessionDependencies<TWireRequest> {
  readonly sessionId: SessionId;
  readonly store: SessionStore;
  readonly provider: ProviderAdapter<TWireRequest>;
  readonly summarizer: SummarizationPort;
  readonly governance?: GovernancePort;
  readonly planMirror?: PlanMirror;
  readonly clock?: Clock;
  readonly idGenerator?: IdGenerator;
  readonly tokenCache?: TokenCache;
  readonly maskableTurnClassifier?: MaskableTurnClassifier;
  /**
   * Optional automatic snapshot cadence (in committed events). When set to a positive integer
   * and the underlying `SessionStore` implements `saveSnapshot()`, `ContextSession` persists
   * a folded state checkpoint every N events without mutating the canonical event log.
   */
  readonly snapshotIntervalEvents?: number;
}

export interface OpenSessionOptions<TWireRequest>
  extends SessionDependencies<TWireRequest> {
  readonly approvalMode?: ApprovalMode;
  readonly coldCacheMode?: ColdCacheMode;
  readonly controllerMode?: ControllerMode;
  readonly budget?: Partial<BudgetConfig>;
  readonly initialPlan?: { readonly content: string; readonly reason: string };
  readonly startInitialTask?: boolean;
  readonly initialTaskTitle?: string;
}

export interface ResumeSessionOptions<TWireRequest>
  extends SessionDependencies<TWireRequest> {}

export interface PrepareRequestOptions {
  readonly acknowledgeColdCache?: boolean;
  readonly autoCompact?: boolean;
  readonly maskableTurnClassifier?: MaskableTurnClassifier;
}

export type PrepareRequestResult<TWireRequest> =
  | {
      readonly status: "ready";
      readonly projection: RequestProjection;
      readonly serialized: TWireRequest;
      readonly telemetry: PrefixTelemetry;
      readonly advisories: readonly RequestAdvisory[];
    }
  | {
      readonly status: "blocked";
      readonly reason: PrepareBlockReason;
      readonly telemetry: PrefixTelemetry;
      readonly advisories: readonly RequestAdvisory[];
    };

export interface CloseTaskResult {
  readonly stubId: StubId;
  readonly promotedPinIds: readonly PinId[];
  readonly pendingProposals: readonly Proposal[];
}

export interface CompactWorkingMaterialResult {
  readonly stage1MaskedCount: number;
  readonly stage1ReclaimedTokens: number;
  readonly stage1SkipReason?: Stage1MaskSkipReason;
  readonly stage2SpansCompacted: number;
}

export interface ConsolidatePinsResult {
  readonly committed: boolean;
  readonly diff: ConsolidationDiff;
  readonly mergedPinIds?: readonly PinId[];
}

export interface PinParams {
  readonly kind: PinKind;
  readonly content: string;
  readonly provenance?: Partial<PinProvenance>;
  readonly actor?: EpistemicAuthority;
}

export interface ProposePinParams {
  readonly kind: PinKind;
  readonly content: string;
  readonly provenance?: Partial<PinProvenance>;
}

export interface ProposeDistilledPinParams {
  readonly sourceText: string;
  readonly guidance?: string;
  readonly provenance?: Partial<PinProvenance>;
}

export interface ProposeLessonOptions {
  readonly replacesLessonIds?: readonly LessonId[];
  readonly provenance?: Partial<PinProvenance>;
}

export interface ApproveProposalEdits {
  readonly editedContent?: string;
  readonly editedReason?: string;
  readonly editedPinKind?: PinKind;
  readonly replacesLessonIds?: readonly LessonId[];
}

export interface UnpinOptions {
  readonly actor?: EpistemicAuthority;
}

export interface SupersedePinReplacement {
  readonly kind: PinKind;
  readonly content: string;
  readonly provenance?: Partial<PinProvenance>;
  readonly reason?: string;
  readonly actor?: EpistemicAuthority;
}

export interface AddLessonOptions {
  readonly replacesLessonIds?: readonly LessonId[];
  readonly provenance?: LessonProvenance;
}

export interface CompactWorkingMaterialOptions {
  readonly runStage1?: boolean;
  readonly runStage2?: boolean;
  readonly exemptToolNames?: readonly string[];
  readonly allowMaskingRestoreOutputs?: boolean;
  readonly cacheEconomics?: Stage1CacheEconomics;
  readonly maskableTurnClassifier?: MaskableTurnClassifier;
}

export interface CloseTaskOptions {
  readonly outcome: TaskCloseOutcome;
  readonly stubLine?: string;
  readonly actor?: EpistemicAuthority;
}

export interface ConsolidatePinsOptions {
  readonly includeStubs?: boolean;
  readonly approved?: boolean;
}

/** Options for `ContextSession.ingestHandoff()` (distinct from the compiler's `IngestHandoffOptions`). */
export interface IngestHandoffSessionOptions {
  readonly includePlanProposal?: boolean;
}

export interface IngestHandoffResult {
  readonly stubId: StubId;
  readonly proposalIds: readonly ProposalId[];
}
