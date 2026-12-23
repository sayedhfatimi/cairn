import type { BudgetConfig } from "./budget.js";
import type {
  LessonProvenance,
  MaskTarget,
  PinKind,
  PinPlacement,
  PinProvenance,
  ProposalPayload,
  ProposalResolution,
  TaskCloseOutcome,
} from "./entities.js";
import type {
  ArchiveRef,
  BatchId,
  CompactionId,
  ConsolidationId,
  EventId,
  IngestId,
  LessonId,
  PinId,
  ProposalId,
  RequestId,
  RestoreId,
  SessionId,
  StubId,
  TaskId,
  TurnId,
} from "./ids.js";
import type {
  ApprovalMode,
  AtomicTurnGroup,
  CAIRN_SCHEMA_VERSION,
  ColdCacheMode,
  ControllerMode,
  EpistemicAuthority,
  UsageTelemetry,
} from "./types.js";

export interface BaseCanonicalEvent {
  readonly eventId: EventId;
  readonly seq: number;
  readonly timestamp: number;
  readonly schemaVersion: typeof CAIRN_SCHEMA_VERSION;
}

/** The Living Plan a session opens with (`SessionOpenedEvent.initialPlan`). */
export interface InitialPlanSpec {
  readonly content: string;
  readonly reason: string;
  readonly sourceTaskId: TaskId;
}

export interface SessionOpenedEvent extends BaseCanonicalEvent {
  readonly type: "SessionOpened";
  readonly sessionId: SessionId;
  readonly approvalMode: ApprovalMode;
  readonly coldCacheMode: ColdCacheMode;
  /** Optional controller authority mode (defaults to `"human"` when omitted). */
  readonly controllerMode?: ControllerMode;
  readonly budget: BudgetConfig;
  readonly initialPlan?: InitialPlanSpec;
}

export interface TaskStartedEvent extends BaseCanonicalEvent {
  readonly type: "TaskStarted";
  readonly taskId: TaskId;
  readonly title?: string;
}

export interface TurnRecordedEvent extends BaseCanonicalEvent {
  readonly type: "TurnRecorded";
  readonly taskId: TaskId;
  readonly turnGroup: AtomicTurnGroup;
  readonly usageTelemetry?: UsageTelemetry;
}

export interface PlanUpdatedEvent extends BaseCanonicalEvent {
  readonly type: "PlanUpdated";
  readonly content: string;
  readonly reason: string;
  readonly sourceTaskId: TaskId;
  readonly sourceTurnId?: TurnId;
  /**
   * Written as `true` by cairn <= 0.9 whenever a PlanMirror was configured, before the
   * mirror write ran (so it never proved the write happened). No longer written; kept so
   * older logs still type-check.
   */
  readonly mirrorSynced?: boolean;
}

export interface PinCreatedEvent extends BaseCanonicalEvent {
  readonly type: "PinCreated";
  readonly pinId: PinId;
  readonly kind: PinKind;
  readonly content: string;
  readonly placement: PinPlacement;
  readonly provenance: PinProvenance;
  readonly createdTaskId: TaskId;
  /** Actor that created this pin (defaults to `"human"` when omitted). */
  readonly actor?: EpistemicAuthority;
}

export interface PinSupersededEvent extends BaseCanonicalEvent {
  readonly type: "PinSuperseded";
  readonly oldPinId: PinId;
  readonly newPinId: PinId;
  readonly newPinKind: PinKind;
  readonly newContent: string;
  readonly provenance: PinProvenance;
  readonly createdTaskId: TaskId;
  readonly reason?: string;
  /** Actor that superseded this pin (defaults to `"human"` when omitted). */
  readonly actor?: EpistemicAuthority;
}

export interface PinUnpinnedEvent extends BaseCanonicalEvent {
  readonly type: "PinUnpinned";
  readonly pinId: PinId;
  readonly reason?: string;
  /** Actor that unpinned this pin (defaults to `"human"` when omitted). */
  readonly actor?: EpistemicAuthority;
}

export interface LessonAddedEvent extends BaseCanonicalEvent {
  readonly type: "LessonAdded";
  readonly lessonId: LessonId;
  readonly content: string;
  readonly tokenCount: number;
  readonly sourceTaskId: TaskId;
  readonly provenance?: LessonProvenance;
  readonly replacesLessonIds?: readonly LessonId[];
}

export interface ProposalCreatedEvent extends BaseCanonicalEvent {
  readonly type: "ProposalCreated";
  readonly proposalId: ProposalId;
  readonly payload: ProposalPayload;
  readonly provenance: PinProvenance;
  readonly createdTaskId: TaskId;
}

export type AppliedProposalArtifact =
  | {
      readonly kind: "pin";
      readonly pinId: PinId;
      readonly placement: PinPlacement;
      readonly editedContent?: string;
      readonly editedPinKind?: PinKind;
    }
  | {
      readonly kind: "lesson";
      readonly lessonId: LessonId;
      readonly tokenCount: number;
      readonly editedContent?: string;
      readonly replacesLessonIds?: readonly LessonId[];
    }
  | {
      readonly kind: "plan";
      readonly editedContent?: string;
      readonly editedReason?: string;
    };

export interface ProposalResolvedEvent extends BaseCanonicalEvent {
  readonly type: "ProposalResolved";
  readonly proposalId: ProposalId;
  readonly decision: ProposalResolution;
  readonly appliedArtifact?: AppliedProposalArtifact;
}

export interface MaskBatchAppliedEvent extends BaseCanonicalEvent {
  readonly type: "MaskBatchApplied";
  readonly batchId: BatchId;
  readonly taskId: TaskId;
  readonly targets: readonly MaskTarget[];
}

export interface CompactionRecordedEvent extends BaseCanonicalEvent {
  readonly type: "CompactionRecorded";
  readonly compactionId: CompactionId;
  readonly taskId: TaskId;
  readonly replacedTurnIds: readonly TurnId[];
  readonly summaryText: string;
  readonly provenanceTurnIds: readonly TurnId[];
}

export interface SpanRestoredEvent extends BaseCanonicalEvent {
  readonly type: "SpanRestored";
  readonly restoreId: RestoreId;
  readonly taskId: TaskId;
  readonly archiveRef: ArchiveRef;
  readonly sourceTaskId: TaskId;
  readonly turnIds: readonly TurnId[];
  readonly content: string;
}

/**
 * Takes recorded turns of the active task back out of it (a host revert retracted them).
 * Each turn stays in `state.turns` marked `withdrawn: true`, so its id is never recorded
 * again, and leaves its task's `turnIds`, so compile, masking, archive and restore no
 * longer see it. The fold refuses the event when `taskId` is not the active task, when
 * `turnIds` is empty or repeats an id, or when a turn is unknown, belongs to another
 * task, is already withdrawn, or was replaced by a `CompactionRecorded` summary.
 */
export interface TurnsWithdrawnEvent extends BaseCanonicalEvent {
  readonly type: "TurnsWithdrawn";
  readonly taskId: TaskId;
  readonly turnIds: readonly TurnId[];
}

export interface TaskClosedEvent extends BaseCanonicalEvent {
  readonly type: "TaskClosed";
  readonly taskId: TaskId;
  readonly outcome: TaskCloseOutcome;
  readonly stubId: StubId;
  readonly stubLine: string;
  readonly archiveRef: ArchiveRef;
  /** Actor that closed this task (defaults to `"human"` when omitted). */
  readonly actor?: EpistemicAuthority;
}

export interface ConsolidatedPinSpec {
  readonly pinId: PinId;
  readonly kind: PinKind;
  readonly content: string;
  readonly provenance: PinProvenance;
  readonly createdTaskId: TaskId;
  readonly mergedFrom: readonly PinId[];
}

export interface RangeStubSpec {
  readonly stubId: StubId;
  readonly summaryLine: string;
  readonly archiveRefs: readonly ArchiveRef[];
}

export interface ConsolidationCommittedEvent extends BaseCanonicalEvent {
  readonly type: "ConsolidationCommitted";
  readonly consolidationId: ConsolidationId;
  readonly sourcePinIds: readonly PinId[];
  readonly mergedPins: readonly ConsolidatedPinSpec[];
  readonly rolledUpStubIds?: readonly StubId[];
  readonly rangeStub?: RangeStubSpec;
}

/** A proposal created by a handoff ingest (`HandoffIngestedEvent.proposals`). */
export interface IngestedProposalSpec {
  readonly proposalId: ProposalId;
  readonly payload: ProposalPayload;
  readonly provenance: PinProvenance;
}

export interface HandoffIngestedEvent extends BaseCanonicalEvent {
  readonly type: "HandoffIngested";
  readonly ingestId: IngestId;
  readonly sourceSessionId: SessionId;
  readonly stub: RangeStubSpec;
  readonly proposals: readonly IngestedProposalSpec[];
}

export interface RequestPreparedTelemetryEvent extends BaseCanonicalEvent {
  readonly type: "RequestPreparedTelemetry";
  readonly requestId: RequestId;
  readonly modelId: string;
  readonly prefixFingerprint: string;
}

export interface BudgetUpdatedEvent extends BaseCanonicalEvent {
  readonly type: "BudgetUpdated";
  readonly budget: BudgetConfig;
}

export interface PolicyUpdatedEvent extends BaseCanonicalEvent {
  readonly type: "PolicyUpdated";
  readonly approvalMode?: ApprovalMode;
  readonly coldCacheMode?: ColdCacheMode;
  readonly controllerMode?: ControllerMode;
}

export type CanonicalEvent =
  | SessionOpenedEvent
  | TaskStartedEvent
  | TurnRecordedEvent
  | PlanUpdatedEvent
  | PinCreatedEvent
  | PinSupersededEvent
  | PinUnpinnedEvent
  | LessonAddedEvent
  | ProposalCreatedEvent
  | ProposalResolvedEvent
  | MaskBatchAppliedEvent
  | CompactionRecordedEvent
  | SpanRestoredEvent
  | TaskClosedEvent
  | ConsolidationCommittedEvent
  | HandoffIngestedEvent
  | RequestPreparedTelemetryEvent
  | BudgetUpdatedEvent
  | PolicyUpdatedEvent
  | TurnsWithdrawnEvent;
