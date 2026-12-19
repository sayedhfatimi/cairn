import type { Pin, TaskStub } from "../domain/entities.js";
import type { PinId, StubId, TurnId } from "../domain/ids.js";
import type { AtomicTurnGroup } from "../domain/types.js";

export interface CompactSpanInput {
  readonly turns: readonly AtomicTurnGroup[];
  readonly turnIds: readonly TurnId[];
  readonly targetMaxTokens?: number;
}

export interface CompactSpanResult {
  readonly summary: string;
}

export interface DistillPinInput {
  readonly sourceText: string;
  readonly guidance?: string;
}

export interface DistillPinResult {
  readonly content: string;
}

export interface ConsolidationDraftInput {
  readonly activePins: readonly Pin[];
  readonly taskStubs?: readonly TaskStub[];
}

export interface DraftMergedPin {
  readonly content: string;
  readonly mergedFrom: readonly PinId[];
}

export interface DraftRangeStub {
  readonly summaryLine: string;
  readonly rolledUpStubIds: readonly StubId[];
}

export interface ConsolidationDraft {
  readonly mergedPins: readonly DraftMergedPin[];
  readonly rangeStub?: DraftRangeStub;
  readonly rationale?: string;
}

export interface SummarizationPort {
  compactSpan(input: CompactSpanInput): Promise<CompactSpanResult>;
  distillPin(input: DistillPinInput): Promise<DistillPinResult>;
  draftConsolidation(
    input: ConsolidationDraftInput,
  ): Promise<ConsolidationDraft>;
}
