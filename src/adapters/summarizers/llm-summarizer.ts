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
import { toSingleLine } from "../../core/index.js";
import {
  extractJsonObject,
  sanitizeConsolidationDraft,
  stripOuterCodeFences,
} from "./consolidation-draft.js";

/**
 * Default output-token budgets (`max_tokens`) and per-turn input cap
 * (`SummarizerBudgetOptions`). The budgets leave room for models that think before they
 * answer: a reply cut off at the budget is rejected (R3-03), so a budget the thinking alone
 * can use up fails the call. The compaction prompt still asks for at most 512 tokens.
 */
const DEFAULT_MAX_COMPACT_OUTPUT_TOKENS = 2_048;
const DEFAULT_MAX_DISTILL_OUTPUT_TOKENS = 1_024;
const DEFAULT_MAX_CONSOLIDATE_OUTPUT_TOKENS = 4_096;
const DEFAULT_MAX_TURN_CHARS = 4_000;

/** Floor for a caller-supplied compaction target (`CompactSpanInput.targetMaxTokens`). */
const MIN_COMPACT_TARGET_TOKENS = 64;

/**
 * Longest summary the compaction prompt asks for ("in <= N tokens"). The output budget
 * above it is room for thinking, not a longer answer.
 */
const MAX_COMPACT_TARGET_TOKENS = 512;

/** Cap on each tool call's JSON input when a tool exchange is formatted for summarising. */
const MAX_TOOL_INPUT_CHARS = 400;

const COMPACT_SYSTEM_PROMPT =
  "You summarize contiguous spans of a software engineering conversation for mid-task context compaction. Return only a concise, factual summary preserving exact file paths, function signatures, test outcomes, invariants, and unresolved errors. Do not invent facts or omit concrete identifiers.";

const DISTILL_SYSTEM_PROMPT =
  "You distill engineering context into a single authoritative Pin for long-lived session memory. Preserve exact identifiers, signatures, error codes, numeric thresholds, and invariants. Reply with only the concise Pin text (no preamble or markdown fences).";

const CONSOLIDATE_SYSTEM_PROMPT = [
  "You consolidate overlapping Active Pins and older Task Stubs into a compact, lossless JSON merge draft.",
  "Preserve every concrete contract, signature, invariant, and file path from merged items.",
  "Return ONLY valid JSON matching this schema:",
  '{"mergedPins":[{"content":"...","mergedFrom":["pin-id-1","pin-id-2"]}],"rangeStub":{"summaryLine":"...","rolledUpStubIds":["stub-id-1","stub-id-2"]},"rationale":"..."}',
  "Rules: only use exact PinIds and StubIds from the input; each mergedPins entry must combine at least 2 distinct PinIds; never reuse the same PinId in two groups; omit rangeStub if fewer than 2 stubs should be rolled up.",
].join("\n");

export interface LlmCompletionRequest {
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly maxTokens: number;
}

/**
 * Runs one completion. Return the reply text, or the text with the provider's stop reason
 * so a reply cut off at the output limit is rejected rather than accepted as complete
 * (recognised truncation reasons: `max_tokens`, `model_context_window_exceeded`, `length`,
 * `incomplete`, `MAX_TOKENS`), and a refused or filtered one is never used as a compaction
 * summary or a distilled pin (`refusal`, `content_filter`, `SAFETY`, `RECITATION`,
 * `PROHIBITED_CONTENT`, `BLOCKLIST`, `SPII`).
 */
export type LlmCompleteFn = (
  request: LlmCompletionRequest,
) => Promise<string | { readonly text: string; readonly stopReason?: string }>;

/**
 * Stop reasons meaning the reply hit an output or context limit: Anthropic (`max_tokens`,
 * `model_context_window_exceeded`), OpenAI Chat (`length`), OpenAI Responses (`incomplete`)
 * and Gemini (`MAX_TOKENS`).
 */
const TRUNCATED_STOP_REASONS: ReadonlySet<string> = new Set([
  "max_tokens",
  "model_context_window_exceeded",
  "length",
  "incomplete",
  "MAX_TOKENS",
]);

/**
 * Throws when `stopReason` says the reply was cut off. `label` prefixes the message
 * (e.g. "Anthropic summarizer"); the default is "Summarizer".
 */
export function assertReplyNotTruncated(
  stopReason: string | undefined,
  label = "Summarizer",
): void {
  if (stopReason !== undefined && TRUNCATED_STOP_REASONS.has(stopReason)) {
    throw new Error(
      `${label} reply was truncated (stop reason ${stopReason}); raise the output budget or use a model that spends fewer tokens thinking.`,
    );
  }
}

/**
 * Stop reasons meaning the provider refused or filtered the reply, whatever text came with
 * it: Anthropic (`refusal`), OpenAI Chat (`content_filter`) and Gemini (`SAFETY`,
 * `RECITATION`, `PROHIBITED_CONTENT`, `BLOCKLIST`, `SPII`). OpenAI Responses reports a
 * filtered reply as `incomplete`, already rejected as truncated.
 */
const REFUSED_STOP_REASONS: ReadonlySet<string> = new Set([
  "refusal",
  "content_filter",
  "SAFETY",
  "RECITATION",
  "PROHIBITED_CONTENT",
  "BLOCKLIST",
  "SPII",
]);

/**
 * Throws when `stopReason` says the reply was refused or filtered, so its text (often a
 * refusal, or partial output the provider says to discard) never becomes a compaction
 * summary or a pin (review 2026-12-24 R3-02).
 */
function assertReplyNotRefused(stopReason: string | undefined): void {
  if (stopReason !== undefined && REFUSED_STOP_REASONS.has(stopReason)) {
    throw new Error(
      `Summarizer reply was refused or filtered (stop reason ${stopReason}); its text is not used.`,
    );
  }
}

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
      `tool_use ${use.name}(${truncateText(JSON.stringify(use.input) ?? "{}", MAX_TOOL_INPUT_CHARS)})`,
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
    this.maxCompactOutputTokens =
      options.maxCompactOutputTokens ?? DEFAULT_MAX_COMPACT_OUTPUT_TOKENS;
    this.maxDistillOutputTokens =
      options.maxDistillOutputTokens ?? DEFAULT_MAX_DISTILL_OUTPUT_TOKENS;
    this.maxConsolidateOutputTokens =
      options.maxConsolidateOutputTokens ??
      DEFAULT_MAX_CONSOLIDATE_OUTPUT_TOKENS;
    this.maxTurnChars = options.maxTurnChars ?? DEFAULT_MAX_TURN_CHARS;
  }

  /**
   * Runs `complete` and returns the reply text, throwing when it was truncated, and with
   * `rejectRefusal` also when it was refused or filtered.
   */
  private async completeText(
    request: LlmCompletionRequest,
    options: { readonly rejectRefusal?: boolean } = {},
  ): Promise<string> {
    const reply = await this.complete(request);
    if (typeof reply === "string") {
      return reply;
    }
    assertReplyNotTruncated(reply.stopReason);
    if (options.rejectRefusal === true) {
      assertReplyNotRefused(reply.stopReason);
    }
    return reply.text;
  }

  async compactSpan(input: CompactSpanInput): Promise<CompactSpanResult> {
    const formatted = input.turns
      .map((t) => formatTurnForSummary(t, this.maxTurnChars))
      .join("\n\n");
    // The prompt's length target: the caller's, or 512, never above the output budget.
    const targetCap = Math.min(
      MAX_COMPACT_TARGET_TOKENS,
      this.maxCompactOutputTokens,
    );
    const targetTokens =
      input.targetMaxTokens !== undefined
        ? Math.max(
            MIN_COMPACT_TARGET_TOKENS,
            Math.min(input.targetMaxTokens, targetCap),
          )
        : targetCap;

    const raw = await this.completeText(
      {
        systemPrompt: COMPACT_SYSTEM_PROMPT,
        userPrompt: [
          `Summarize the following ${input.turns.length} turns (${input.turnIds.join(", ")}) in <= ${targetTokens} tokens:`,
          "",
          formatted,
        ].join("\n"),
        // The whole output budget: what the target leaves is room for thinking.
        maxTokens: Math.max(targetTokens, this.maxCompactOutputTokens),
      },
      { rejectRefusal: true },
    );

    const summary = stripOuterCodeFences(raw);
    if (summary.length === 0) {
      // An empty summary would replace working material with nothing: fail so the
      // compaction is skipped and the turns stay in place.
      throw new Error(
        `Summarizer returned an empty compaction summary for ${input.turnIds.length} turns (${input.turnIds.join(", ")}).`,
      );
    }
    return { summary };
  }

  async distillPin(input: DistillPinInput): Promise<DistillPinResult> {
    const raw = await this.completeText(
      {
        systemPrompt: DISTILL_SYSTEM_PROMPT,
        userPrompt: [
          ...(input.guidance !== undefined && input.guidance.trim().length > 0
            ? [`Guidance: ${input.guidance.trim()}`, ""]
            : []),
          "Source material:",
          input.sourceText,
        ].join("\n"),
        maxTokens: this.maxDistillOutputTokens,
      },
      { rejectRefusal: true },
    );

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

    // Model- and summarizer-written text (model-authored pins, consolidated pins, task stub
    // lines) on one line, so it can't forge prompt structure; human pin content goes in as
    // written.
    const pinLines = input.activePins.map(
      (p) =>
        `- ${p.pinId} (${p.kind}): ${p.authority === "model_autonomous" || p.mergedFrom !== undefined ? toSingleLine(p.content) : p.content}`,
    );
    const stubLines = (input.taskStubs ?? []).map(
      (s) => `- ${s.stubId} (${s.outcome}): ${toSingleLine(s.summaryLine)}`,
    );

    const raw = await this.completeText({
      systemPrompt: CONSOLIDATE_SYSTEM_PROMPT,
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
