import type {
  CompactSpanInput,
  CompactSpanResult,
  ConsolidationDraft,
  ConsolidationDraftInput,
  DistillPinInput,
  DistillPinResult,
  SummarizationPort,
} from "../../core/index.js";

/** DeterministicSummarizer.distillPin cap: longer text is cut to 157 chars plus "...". */
const DETERMINISTIC_DISTILL_MAX_CHARS = 160;

export interface DeterministicSummarizerOptions {
  readonly onCompactSpan?: (
    input: CompactSpanInput,
  ) => CompactSpanResult | Promise<CompactSpanResult>;
  readonly onDistillPin?: (
    input: DistillPinInput,
  ) => DistillPinResult | Promise<DistillPinResult>;
  readonly onDraftConsolidation?: (
    input: ConsolidationDraftInput,
  ) => ConsolidationDraft | Promise<ConsolidationDraft>;
}

export class DeterministicSummarizer implements SummarizationPort {
  /** Every call in order, discriminated by `op`. */
  readonly calls: (
    | { readonly op: "compactSpan"; readonly input: CompactSpanInput }
    | { readonly op: "distillPin"; readonly input: DistillPinInput }
    | {
        readonly op: "draftConsolidation";
        readonly input: ConsolidationDraftInput;
      }
  )[] = [];

  private readonly options: DeterministicSummarizerOptions;

  constructor(options: DeterministicSummarizerOptions = {}) {
    this.options = options;
  }

  async compactSpan(input: CompactSpanInput): Promise<CompactSpanResult> {
    this.calls.push({ op: "compactSpan", input });
    if (this.options.onCompactSpan !== undefined) {
      return await this.options.onCompactSpan(input);
    }
    return {
      summary: `Compacted ${input.turnIds.length} turn(s): ${input.turnIds.join(", ")}`,
    };
  }

  async distillPin(input: DistillPinInput): Promise<DistillPinResult> {
    this.calls.push({ op: "distillPin", input });
    if (this.options.onDistillPin !== undefined) {
      return await this.options.onDistillPin(input);
    }
    const trimmed = input.sourceText.trim();
    return {
      content:
        trimmed.length > DETERMINISTIC_DISTILL_MAX_CHARS
          ? `${trimmed.slice(0, DETERMINISTIC_DISTILL_MAX_CHARS - 3)}...`
          : trimmed,
    };
  }

  async draftConsolidation(
    input: ConsolidationDraftInput,
  ): Promise<ConsolidationDraft> {
    this.calls.push({ op: "draftConsolidation", input });
    if (this.options.onDraftConsolidation !== undefined) {
      return await this.options.onDraftConsolidation(input);
    }
    const mergedContent = input.activePins.map((p) => p.content).join(" | ");
    const mergedFrom = input.activePins.map((p) => p.pinId);
    const draft: ConsolidationDraft = {
      mergedPins: [{ content: mergedContent, mergedFrom }],
      ...(input.taskStubs !== undefined && input.taskStubs.length > 1
        ? {
            rangeStub: {
              summaryLine: `Rolled up ${input.taskStubs.length} tasks`,
              rolledUpStubIds: input.taskStubs.map((s) => s.stubId),
            },
          }
        : {}),
      rationale: `Consolidated ${input.activePins.length} pins`,
    };
    return draft;
  }
}
