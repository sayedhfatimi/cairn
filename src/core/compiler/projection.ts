import type {
  Lesson,
  Pin,
  PinKind,
  ProposalKind,
  TaskStub,
} from "../domain/entities.js";
import type {
  ArchiveRef,
  CompactionId,
  PinId,
  ProposalId,
  RestoreId,
  TaskId,
  ToolCallId,
  TurnId,
} from "../domain/ids.js";
import type { PROVISIONAL_MARKER } from "../domain/model-text.js";
import type {
  AtomicTurnGroup,
  CAIRN_SCHEMA_VERSION,
  EpistemicAuthority,
  EpistemicStatus,
  HarnessHeader,
  TextBlock,
} from "../domain/types.js";

export interface Zone2LivingPlan {
  readonly revision: number;
  readonly content: string;
}

export interface Zone3Survivors {
  readonly activePins: readonly Pin[];
  readonly activeLessons: readonly Lesson[];
  readonly taskStubs: readonly TaskStub[];
}

export interface MaskedToolOverlay {
  readonly toolCallId: ToolCallId;
  readonly placeholder: string;
  readonly archiveRef: ArchiveRef;
}

export interface MaskedTurnOverlay {
  readonly placeholder: string;
  readonly archiveRef: ArchiveRef;
}

export interface TurnGroupWorkingEntry {
  readonly kind: "turn_group";
  readonly turnId: TurnId;
  readonly turnGroup: AtomicTurnGroup;
  readonly maskedToolOutputs?: readonly MaskedToolOverlay[];
  readonly maskedUserTurn?: MaskedTurnOverlay;
}

export interface CompactionSummaryWorkingEntry {
  readonly kind: "compaction_summary";
  readonly compactionId: CompactionId;
  readonly summaryText: string;
  readonly provenanceTurnIds: readonly TurnId[];
  readonly epistemicStatus: Extract<EpistemicStatus, "derived">;
}

export interface RestoredSpanWorkingEntry {
  readonly kind: "restored_span";
  readonly restoreId: RestoreId;
  readonly archiveRef: ArchiveRef;
  readonly sourceTaskId: TaskId;
  readonly content: string;
}

export interface InPlacePinWorkingEntry {
  readonly kind: "in_place_pin";
  readonly pinId: PinId;
  readonly pinKind: PinKind;
  readonly content: string;
  readonly authority?: EpistemicAuthority;
  readonly sourceTurnId?: TurnId;
}

export interface ProvisionalProposalWorkingEntry {
  readonly kind: "provisional_proposal";
  readonly proposalId: ProposalId;
  readonly proposalKind: ProposalKind;
  readonly marker: typeof PROVISIONAL_MARKER;
  readonly content: string;
}

export interface PendingInputWorkingEntry {
  readonly kind: "pending_input";
  readonly content: readonly TextBlock[];
}

export type WorkingMaterialEntry =
  | TurnGroupWorkingEntry
  | CompactionSummaryWorkingEntry
  | RestoredSpanWorkingEntry
  | InPlacePinWorkingEntry
  | ProvisionalProposalWorkingEntry
  | PendingInputWorkingEntry;

export interface PrimaryCacheBreakpoint {
  readonly afterZone: 1 | 2 | 3;
}

export interface RequestProjection {
  readonly schemaVersion: typeof CAIRN_SCHEMA_VERSION;
  readonly zone1Header: HarnessHeader;
  readonly zone2LivingPlan: Zone2LivingPlan | null;
  readonly zone3Survivors: Zone3Survivors | null;
  readonly primaryCacheBreakpoint: PrimaryCacheBreakpoint;
  readonly zone4WorkingMaterial: readonly WorkingMaterialEntry[];
  readonly prefixFingerprint: string;
}
