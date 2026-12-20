import type {
  ArchiveRef,
  BatchId,
  CompactionId,
  LessonId,
  PinId,
  ProposalId,
  RestoreId,
  SessionId,
  StubId,
  TaskId,
  ToolCallId,
  TurnId,
} from "./ids.js";
import type { EpistemicAuthority } from "./types.js";

export interface LivingPlan {
  readonly revision: number;
  readonly content: string;
  readonly reason: string;
  readonly sourceTaskId: TaskId;
  readonly sourceTurnId?: TurnId;
  readonly epistemicStatus: "authoritative";
  readonly updatedAt: number;
  readonly updatedSeq: number;
}

export type PinKind = "verbatim" | "distilled";

export type PinStatus = "active" | "superseded" | "consolidated" | "unpinned";

export type PinPlacement = "in-place" | "consolidated";

export interface ExcerptRange {
  readonly start: number;
  readonly end: number;
}

export interface PinProvenance {
  readonly sourceTaskId: TaskId;
  readonly sourceTurnId?: TurnId;
  readonly toolCallId?: ToolCallId;
  readonly excerptRange?: ExcerptRange;
  readonly proposalId?: ProposalId;
}

export interface Pin {
  readonly pinId: PinId;
  readonly kind: PinKind;
  readonly status: PinStatus;
  readonly placement: PinPlacement;
  readonly content: string;
  readonly epistemicStatus: "authoritative";
  /** Epistemic origin; omitted or `"human"` for human-approved pins, `"model_autonomous"` for autonomous model pins. */
  readonly authority?: EpistemicAuthority;
  readonly provenance: PinProvenance;
  readonly createdTaskId: TaskId;
  readonly createdAt: number;
  readonly createdSeq: number;
  readonly supersedes?: PinId;
  readonly supersededBy?: PinId;
  readonly mergedFrom?: readonly PinId[];
  readonly mergedInto?: PinId;
}

export interface LessonProvenance {
  readonly proposalId?: ProposalId;
  readonly sourceTurnId?: TurnId;
}

export interface Lesson {
  readonly lessonId: LessonId;
  readonly content: string;
  readonly tokenCount: number;
  readonly status: "active" | "replaced";
  readonly epistemicStatus: "authoritative";
  /** Epistemic origin; omitted or `"human"` for human-approved lessons. */
  readonly authority?: EpistemicAuthority;
  readonly sourceTaskId: TaskId;
  readonly provenance?: LessonProvenance;
  readonly replacedBy?: LessonId;
  readonly createdAt: number;
  readonly createdSeq: number;
}

export type TaskStatus = "active" | "completed" | "abandoned";

export interface Task {
  readonly taskId: TaskId;
  readonly title?: string;
  readonly status: TaskStatus;
  readonly startedAt: number;
  readonly startedSeq: number;
  readonly closedAt?: number;
  readonly closedSeq?: number;
  readonly stubId?: StubId;
  readonly turnIds: readonly TurnId[];
}

export type TaskStubOutcome = "completed" | "abandoned" | "handoff" | "rollup";

export interface TaskStub {
  readonly stubId: StubId;
  readonly taskId?: TaskId;
  readonly outcome: TaskStubOutcome;
  readonly summaryLine: string;
  readonly archiveRefs: readonly ArchiveRef[];
  readonly status: "active" | "rolled_up";
  /** Epistemic origin; omitted or `"human"` for human-closed tasks, `"model_autonomous"` for model-closed tasks. */
  readonly authority?: EpistemicAuthority;
  readonly rolledUpInto?: StubId;
  readonly createdAt: number;
  readonly createdSeq: number;
}

export type ProposalKind = "pin" | "lesson" | "plan";

export type ProposalStatus = "proposed" | "approved" | "rejected";

export interface PinProposalPayload {
  readonly kind: "pin";
  readonly pinKind: PinKind;
  readonly content: string;
}

export interface LessonProposalPayload {
  readonly kind: "lesson";
  readonly content: string;
  readonly replacesLessonIds?: readonly LessonId[];
}

export interface PlanProposalPayload {
  readonly kind: "plan";
  readonly content: string;
  readonly reason: string;
}

export type ProposalPayload =
  PinProposalPayload | LessonProposalPayload | PlanProposalPayload;

export interface Proposal {
  readonly proposalId: ProposalId;
  readonly kind: ProposalKind;
  readonly status: ProposalStatus;
  readonly epistemicStatus: "derived";
  readonly payload: ProposalPayload;
  readonly provenance: PinProvenance;
  readonly createdTaskId: TaskId;
  readonly createdAt: number;
  readonly createdSeq: number;
  readonly resolvedAt?: number;
  readonly resolvedSeq?: number;
}

export type MaskTargetKind = "tool_result" | "user_turn";

export interface MaskTarget {
  readonly turnId: TurnId;
  /** Target kind; omitted on legacy v0.1–v0.6 records and treated as `"tool_result"`. */
  readonly targetKind?: MaskTargetKind;
  /** Required for `"tool_result"` targets (or omitted `targetKind`); omitted for `"user_turn"` targets. */
  readonly toolCallId?: ToolCallId;
  readonly archiveRef: ArchiveRef;
  readonly placeholder: string;
  readonly originalTokens: number;
  readonly reclaimedTokens: number;
}

export interface MaskBatch {
  readonly batchId: BatchId;
  readonly taskId: TaskId;
  readonly targets: readonly MaskTarget[];
  readonly createdAt: number;
  readonly createdSeq: number;
}

export interface CompactionRecord {
  readonly compactionId: CompactionId;
  readonly taskId: TaskId;
  readonly replacedTurnIds: readonly TurnId[];
  readonly summaryText: string;
  readonly epistemicStatus: "derived";
  readonly provenanceTurnIds: readonly TurnId[];
  readonly createdAt: number;
  readonly createdSeq: number;
}

export interface RestoredSpan {
  readonly restoreId: RestoreId;
  readonly taskId: TaskId;
  readonly archiveRef: ArchiveRef;
  readonly sourceTaskId: TaskId;
  readonly turnIds: readonly TurnId[];
  readonly content: string;
  readonly createdAt: number;
  readonly createdSeq: number;
}

export interface HandoffBundle {
  readonly schemaVersion: 1;
  readonly sourceSessionId: SessionId;
  readonly exportedAt: number;
  readonly summaryLine: string;
  readonly livingPlan: Pick<
    LivingPlan,
    "revision" | "content" | "reason"
  > | null;
  readonly activePins: readonly Pick<
    Pin,
    "pinId" | "kind" | "content" | "provenance"
  >[];
  readonly activeLessons: readonly Pick<Lesson, "lessonId" | "content">[];
  readonly taskStubs: readonly Pick<
    TaskStub,
    "stubId" | "outcome" | "summaryLine" | "archiveRefs"
  >[];
}
