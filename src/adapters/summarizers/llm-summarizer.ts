import type {
  AtomicTurnGroup,
  CompactSpanInput,
  CompactSpanResult,
  ConsolidationDraft,
  ConsolidationDraftInput,
  DistillPinInput,
  DistillPinResult,
  SummarizationPort,
} from "../../core/index.js";
import {
  extractJsonObject,
  sanitizeConsolidationDraft,
  stripOuterCodeFences,
} from "./consolidation-draft.js";

export interface LlmCompletionRequest {
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly maxTokens: number;
}

export type LlmCompleteFn = (request: LlmCompletionRequest) => Promise<string>;

/** Output-token and input-size budgets shared by every LLM-backed summarizer. */
export interface SummarizerBudgetOptions {
  readonly maxCompactOutputTokens?: number;
  readonly maxDistillOutputTokens?: number;
  readonly maxConsolidateOutputTokens?: number;
  readonly maxTurnChars?: number;
}

export interface LlmSummarizerOptions extends SummarizerBudgetOptions {
  readonly complete: LlmCompleteFn;
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]`;
}

function formatTurnForSummary(turn: AtomicTurnGroup, maxChars: number): string {
  if (turn.kind === "user_turn") {
    const body = turn.content.map((b) => b.text).join("\n");
    return `[user ${turn.turnId}]: ${truncateText(body, maxChars)}`;
  }
  if (turn.kind === "assistant_turn") {
    const body = turn.content.map((b) => b.text).join("\n");
    return `[assistant ${turn.turnId}]: ${truncateText(body, maxChars)}`;
  }
  const lines: string[] = [];
  if (
    turn.assistantPreamble !== undefined &&
    turn.assistantPreamble.length > 0
  ) {
    lines.push(
      `preamble: ${truncateText(turn.assistantPreamble.map((b) => b.text).join("\n"), Math.floor(maxChars / 2))}`,
    );
  }
  for (const use of turn.toolUses) {
    lines.push(
      `tool_use ${use.name}(${truncateText(JSON.stringify(use.input) ?? "{}", 400)})`,
    );
  }
  for (const res of turn.toolResults) {
    lines.push(
      `tool_result[${res.toolCallId}]${res.isError ? " ERROR" : ""}: ${truncateText(res.content, Math.floor(maxChars / 2))}`,
    );
  }
  return `[tool_exchange ${turn.turnId}]\n${lines.join("\n")}`;
}

/**
 * Generic LLM-backed SummarizationPort implementation delegating transport to a caller-supplied
 * `complete` callback. Safely sanitizes consolidation drafts against input PinId/StubId sets.
 */
export class LlmSummarizer implements SummarizationPort {
  private readonly complete: LlmCompleteFn;
  private readonly maxCompactOutputTokens: number;
  private readonly maxDistillOutputTokens: number;
  private readonly maxConsolidateOutputTokens: number;
  private readonly maxTurnChars: number;

  constructor(options: LlmSummarizerOptions) {
    this.complete = options.complete;
    this.maxCompactOutputTokens = options.maxCompactOutputTokens ?? 512;
    this.maxDistillOutputTokens = options.maxDistillOutputTokens ?? 256;
    this.maxConsolidateOutputTokens =
      options.maxConsolidateOutputTokens ?? 1024;
    this.maxTurnChars = options.maxTurnChars ?? 4_000;
  }

  async compactSpan(input: CompactSpanInput): Promise<CompactSpanResult> {
    const formatted = input.turns
      .map((t) => formatTurnForSummary(t, this.maxTurnChars))
      .join("\n\n");
    const targetTokens =
      input.targetMaxTokens !== undefined
        ? Math.max(
            64,
            Math.min(input.targetMaxTokens, this.maxCompactOutputTokens),
          )
        : this.maxCompactOutputTokens;

    const raw = await this.complete({
      systemPrompt:
        "You summarize contiguous spans of a software engineering conversation for mid-task context compaction. Return only a concise, factual summary preserving exact file paths, function signatures, test outcomes, invariants, and unresolved errors. Do not invent facts or omit concrete identifiers.",
      userPrompt: [
        `Summarize the following ${input.turns.length} turns (${input.turnIds.join(", ")}) in <= ${targetTokens} tokens:`,
        "",
        formatted,
      ].join("\n"),
      maxTokens: targetTokens,
    });

    const summary = stripOuterCodeFences(raw);
    return {
      summary:
        summary.length > 0
          ? summary
          : `[Compacted ${input.turnIds.length} turns (${input.turnIds.join(", ")})]`,
    };
  }

  async distillPin(input: DistillPinInput): Promise<DistillPinResult> {
    const raw = await this.complete({
      systemPrompt:
        "You distill engineering context into a single authoritative Pin for long-lived session memory. Preserve exact identifiers, signatures, error codes, numeric thresholds, and invariants. Reply with only the concise Pin text (no preamble or markdown fences).",
      userPrompt: [
        ...(input.guidance !== undefined && input.guidance.trim().length > 0
          ? [`Guidance: ${input.guidance.trim()}`, ""]
          : []),
        "Source material:",
        input.sourceText,
      ].join("\n"),
      maxTokens: this.maxDistillOutputTokens,
    });

    const content = stripOuterCodeFences(raw);
    return {
      content: content.length > 0 ? content : input.sourceText.trim(),
    };
  }

  async draftConsolidation(
    input: ConsolidationDraftInput,
  ): Promise<ConsolidationDraft> {
    if (input.activePins.length < 2 && (input.taskStubs?.length ?? 0) < 2) {
      return {
        mergedPins: [],
        rationale: "Insufficient pins or task stubs to consolidate.",
      };
    }

    const pinLines = input.activePins.map(
      (p) => `- ${p.pinId} (${p.kind}): ${p.content}`,
    );
    const stubLines = (input.taskStubs ?? []).map(
      (s) => `- ${s.stubId} (${s.outcome}): ${s.summaryLine}`,
    );

    const raw = await this.complete({
      systemPrompt: [
        "You consolidate overlapping Active Pins and older Task Stubs into a compact, lossless JSON merge draft.",
        "Preserve every concrete contract, signature, invariant, and file path from merged items.",
        "Return ONLY valid JSON matching this schema:",
        '{"mergedPins":[{"content":"...","mergedFrom":["pin-id-1","pin-id-2"]}],"rangeStub":{"summaryLine":"...","rolledUpStubIds":["stub-id-1","stub-id-2"]},"rationale":"..."}',
        "Rules: only use exact PinIds and StubIds from the input; each mergedPins entry must combine at least 2 distinct PinIds; never reuse the same PinId in two groups; omit rangeStub if fewer than 2 stubs should be rolled up.",
      ].join("\n"),
      userPrompt: [
        "Active Pins:",
        ...(pinLines.length > 0 ? pinLines : ["(none)"]),
        "",
        "Task Stubs:",
        ...(stubLines.length > 0 ? stubLines : ["(none)"]),
      ].join("\n"),
      maxTokens: this.maxConsolidateOutputTokens,
    });

    const parsed = extractJsonObject(raw);
    return sanitizeConsolidationDraft(parsed, input);
  }
}
