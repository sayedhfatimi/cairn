import { InvariantViolationError } from "../domain/errors.js";
import type { SpanRestoredEvent } from "../domain/events.js";
import {
  type ArchiveRef,
  asRestoreId,
  parseArchiveRef,
  type TaskId,
  type ToolCallId,
  type TurnId,
} from "../domain/ids.js";
import { FILTERED_ARCHIVE_LABEL } from "../domain/model-text.js";
import type { CanonicalSessionState } from "../domain/state.js";
import type { AtomicTurnGroup } from "../domain/types.js";
import type { IdGenerator } from "../ports/runtime.js";
import { nextEventBase } from "./event-base.js";
import { isCairnRestoreToolName, isRestoredArchiveOutput } from "./masking.js";
import { renderTurnGroupText } from "./render.js";
import { splitsSurrogatePair } from "./utf16.js";

export interface RestoreOptions {
  /**
   * Optional case-insensitive filter (substring or `|`-separated OR terms).
   * When provided, only matching lines plus surrounding `contextLines` are returned.
   */
  readonly query?: string;
  /** Number of surrounding context lines before/after each match when `query` is set (default: 2). */
  readonly contextLines?: number;
  /**
   * Include raw tool_result bodies when restoring a task or turn (default: true).
   * Set to `false` to inspect only prompts, assistant replies, and tool call names/arguments.
   */
  readonly includeToolOutputs?: boolean;
  /**
   * Exclude nested `cairn_restore` tool outputs when restoring a whole task to prevent
   * recursive archive amplification (default: true).
   */
  readonly excludeNestedRestores?: boolean;
  /** Optional maximum character cap on restored text; appends a narrowing hint if truncated. */
  readonly maxChars?: number;
}

export interface PlanRestoreInput {
  readonly state: CanonicalSessionState;
  readonly archiveRef: ArchiveRef;
  readonly idGenerator: IdGenerator;
  readonly now: number;
  readonly options?: RestoreOptions;
}

interface ArchiveSection {
  readonly label: string;
  readonly text: string;
}

function formatTurnGroupForRestore(
  group: AtomicTurnGroup,
  options: {
    readonly includeToolOutputs: boolean;
    readonly excludeNestedRestores: boolean;
  },
): string {
  if (group.kind !== "tool_exchange") {
    return renderTurnGroupText(group);
  }
  if (options.includeToolOutputs && !options.excludeNestedRestores) {
    return renderTurnGroupText(group);
  }

  const toolNameByCallId = new Map<ToolCallId, string>();
  for (const use of group.toolUses) {
    toolNameByCallId.set(use.toolCallId, use.name);
  }

  // Same text as renderTurnGroupText, with omitted tool outputs replaced by a note.
  return renderTurnGroupText({
    ...group,
    toolResults: group.toolResults.map((result) => {
      const toolName = toolNameByCallId.get(result.toolCallId);
      if (!options.includeToolOutputs) {
        return {
          ...result,
          content: `[tool output omitted (${result.content.length} chars; pass includeToolOutputs: true or query to inspect)]`,
        };
      }
      if (
        options.excludeNestedRestores &&
        ((toolName !== undefined && isCairnRestoreToolName(toolName)) ||
          isRestoredArchiveOutput(result.content))
      ) {
        return {
          ...result,
          content: `[nested ${toolName ?? "restore"} output omitted (${result.content.length} chars)]`,
        };
      }
      return result;
    }),
  });
}

function safeUtf16Slice(text: string, start: number, end: number): string {
  let sliceStart = Math.max(0, Math.min(text.length, start));
  let sliceEnd = Math.max(sliceStart, Math.min(text.length, end));
  if (
    sliceStart > 0 &&
    sliceStart < text.length &&
    splitsSurrogatePair(text, sliceStart)
  ) {
    sliceStart += 1;
  }
  if (
    sliceEnd > sliceStart &&
    sliceEnd < text.length &&
    splitsSurrogatePair(text, sliceEnd)
  ) {
    sliceEnd -= 1;
  }
  return text.slice(sliceStart, sliceEnd);
}

/** Default `RestoreOptions.contextLines`. */
const DEFAULT_CONTEXT_LINES = 2;
/** Upper bound on `RestoreOptions.contextLines`. */
const MAX_CONTEXT_LINES = 20;
/**
 * A `maxChars` cap needs more than the truncation notice plus this many characters to keep
 * a body and the notice; at or below it the content is cut to the cap with no notice.
 */
const MIN_BODY_CHARS_WITH_NOTICE = 16;
const MAX_QUERY_LINE_CHARS = 2_000;
const LONG_LINE_WINDOW_RADIUS = 500;

/**
 * For each UTF-16 offset of `line.toLowerCase()` (and its end), the offset in `line` of the
 * code point it came from: lower-casing can lengthen a string (U+0130 `İ` becomes two code
 * units), so an offset found in the lower-cased line is not an offset in `line`. `null`
 * when the per-code-point lengths don't add up to the whole string's (not expected).
 */
function originalOffsets(line: string, lower: string): number[] | null {
  const offsets: number[] = [];
  let original = 0;
  for (const char of line) {
    const lowered = char.toLowerCase().length;
    for (let k = 0; k < lowered; k += 1) offsets.push(original);
    original += char.length;
  }
  offsets.push(line.length);
  return offsets.length === lower.length + 1 ? offsets : null;
}

function formatMatchedLine(line: string, terms: readonly string[]): string {
  if (line.length <= MAX_QUERY_LINE_CHARS) {
    return line;
  }
  const lower = line.toLowerCase();
  let bestIdx = -1;
  let bestLen = 0;
  for (const term of terms) {
    const idx = lower.indexOf(term);
    if (idx !== -1 && (bestIdx === -1 || idx < bestIdx)) {
      bestIdx = idx;
      bestLen = term.length;
    }
  }
  if (bestIdx === -1) {
    return `${safeUtf16Slice(line, 0, MAX_QUERY_LINE_CHARS)}… [line truncated from ${line.length} chars]`;
  }
  // The match found in the lower-cased line, as offsets in the original (review
  // 2026-12-24 R2-02).
  const offsets =
    lower.length === line.length ? null : originalOffsets(line, lower);
  const matchStart = offsets?.[bestIdx] ?? bestIdx;
  const matchEnd = offsets?.[bestIdx + bestLen] ?? bestIdx + bestLen;
  const start = Math.max(0, matchStart - LONG_LINE_WINDOW_RADIUS);
  const end = Math.min(line.length, matchEnd + LONG_LINE_WINDOW_RADIUS);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < line.length ? "…" : "";
  return `${prefix}${safeUtf16Slice(line, start, end)}${suffix}`;
}

function filterArchiveSectionsByQuery(
  sections: readonly ArchiveSection[],
  query: string,
  contextLines: number,
  archiveRef: ArchiveRef,
): string {
  const terms = query
    .split("|")
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t.length > 0);
  if (terms.length === 0) {
    return `[No valid search terms in query "${query}" for ${archiveRef}. Pass non-empty terms separated by "|", or omit query.]`;
  }

  const safeContext = Number.isFinite(contextLines)
    ? Math.max(0, Math.min(MAX_CONTEXT_LINES, Math.floor(contextLines)))
    : DEFAULT_CONTEXT_LINES;
  const matchedBlocks: string[] = [];
  let totalChars = 0;

  for (const section of sections) {
    totalChars += section.text.length;
    const lines = section.text.split(/\r?\n/);
    const hitIndices: number[] = [];
    for (let i = 0; i < lines.length; i += 1) {
      const lower = (lines[i] ?? "").toLowerCase();
      if (terms.some((term) => lower.includes(term))) {
        hitIndices.push(i);
      }
    }
    if (hitIndices.length === 0) continue;

    // Merge overlapping [start, end] line windows
    const ranges: [number, number][] = [];
    for (const idx of hitIndices) {
      const start = Math.max(0, idx - safeContext);
      const end = Math.min(lines.length - 1, idx + safeContext);
      const prev = ranges[ranges.length - 1];
      if (prev !== undefined && start <= prev[1] + 1) {
        prev[1] = Math.max(prev[1], end);
      } else {
        ranges.push([start, end]);
      }
    }

    const snippetLines: string[] = [`[${section.label}]`];
    for (let r = 0; r < ranges.length; r += 1) {
      const range = ranges[r];
      if (range === undefined) continue;
      if (r > 0) snippetLines.push("...");
      for (let lineIdx = range[0]; lineIdx <= range[1]; lineIdx += 1) {
        snippetLines.push(
          `L${lineIdx + 1}: ${formatMatchedLine(lines[lineIdx] ?? "", terms)}`,
        );
      }
    }
    matchedBlocks.push(snippetLines.join("\n"));
  }

  if (matchedBlocks.length === 0) {
    return `[No lines matched query "${query}" in ${archiveRef} (${sections.length} section(s), ${totalChars} chars total). Try broader terms separated by "|" or pass includeToolOutputs: false.]`;
  }

  return `${FILTERED_ARCHIVE_LABEL} ${archiveRef} by query="${query}" — ${matchedBlocks.length}/${sections.length} matching section(s)]\n${matchedBlocks.join("\n---\n")}`;
}

function applyMaxCharsCap(
  content: string,
  maxChars: number | undefined,
  archiveRef: ArchiveRef,
): string {
  if (maxChars === undefined || !Number.isFinite(maxChars) || maxChars <= 0) {
    return content;
  }
  const cap = Math.floor(maxChars);
  if (cap <= 0 || content.length <= cap) {
    return content;
  }
  const buildNotice = (omitted: number): string =>
    `\n\n[Truncated ${omitted} of ${content.length} chars from ${archiveRef}. Narrow with query="term1|term2", includeToolOutputs: false, or a turn-level ArchiveRef.]`;

  const maxNotice = buildNotice(content.length);
  if (cap <= maxNotice.length + MIN_BODY_CHARS_WITH_NOTICE) {
    return safeUtf16Slice(content, 0, cap);
  }
  const bodyBudget = cap - maxNotice.length;
  const body = safeUtf16Slice(content, 0, bodyBudget);
  const omitted = content.length - body.length;
  return `${body}${buildNotice(omitted)}`;
}

export interface ResolvedArchiveContent {
  readonly archiveRef: ArchiveRef;
  readonly sourceTaskId: TaskId;
  readonly turnIds: readonly TurnId[];
  readonly content: string;
}

/**
 * Pure read-only archive lookup against canonical session state.
 * Ideal for model-callable restore tools whose tool-result message already delivers
 * the restored text at the immutable turn position without injecting a moving Zone 4 span.
 */
export function resolveArchiveContent(
  state: CanonicalSessionState,
  archiveRef: ArchiveRef,
  options?: RestoreOptions,
): ResolvedArchiveContent {
  const resolved = resolveUncappedArchiveContent(state, archiveRef, options);
  return {
    ...resolved,
    content: applyMaxCharsCap(resolved.content, options?.maxChars, archiveRef),
  };
}

/** `resolveArchiveContent` before the `maxChars` cap. */
function resolveUncappedArchiveContent(
  state: CanonicalSessionState,
  archiveRef: ArchiveRef,
  options: RestoreOptions | undefined,
): ResolvedArchiveContent {
  if (!state.opened || state.sessionId === null) {
    throw new InvariantViolationError(
      "Cannot read archive from an unopened session.",
    );
  }

  const parsed = parseArchiveRef(archiveRef);
  if (parsed.sessionId !== state.sessionId) {
    throw new InvariantViolationError(
      `ArchiveRef session "${parsed.sessionId}" does not match current session "${state.sessionId}".`,
    );
  }

  const sourceTask = state.tasks.get(parsed.taskId);
  if (sourceTask === undefined) {
    throw new InvariantViolationError(
      `ArchiveRef references unknown task "${parsed.taskId}".`,
    );
  }

  const includeToolOutputs = options?.includeToolOutputs ?? true;
  const excludeNestedRestores = options?.excludeNestedRestores ?? true;
  const query = options?.query?.trim();
  const contextLines = options?.contextLines ?? DEFAULT_CONTEXT_LINES;

  let turnIds: TurnId[];
  const sections: ArchiveSection[] = [];

  if (parsed.turnId !== undefined) {
    const recorded = state.turns.get(parsed.turnId);
    // A withdrawn turn is refused exactly like an unknown one.
    if (
      recorded === undefined ||
      recorded.taskId !== parsed.taskId ||
      recorded.withdrawn === true
    ) {
      throw new InvariantViolationError(
        `ArchiveRef references unknown turn "${parsed.turnId}" in task "${parsed.taskId}".`,
      );
    }
    turnIds = [parsed.turnId];

    if (parsed.toolCallId !== undefined) {
      if (recorded.turnGroup.kind !== "tool_exchange") {
        throw new InvariantViolationError(
          `Turn "${parsed.turnId}" is not a tool_exchange (cannot restore toolCallId "${parsed.toolCallId}").`,
        );
      }
      const match = recorded.turnGroup.toolResults.find(
        (r) => r.toolCallId === parsed.toolCallId,
      );
      if (match === undefined) {
        throw new InvariantViolationError(
          `Tool output "${parsed.toolCallId}" not found in turn "${parsed.turnId}".`,
        );
      }
      sections.push({
        label: `${parsed.turnId}/${parsed.toolCallId}`,
        text: match.content,
      });
    } else {
      sections.push({
        label: `${parsed.turnId}`,
        text: formatTurnGroupForRestore(recorded.turnGroup, {
          includeToolOutputs,
          excludeNestedRestores: options?.excludeNestedRestores ?? false,
        }),
      });
    }
  } else {
    turnIds = [...sourceTask.turnIds];
    for (const turnId of sourceTask.turnIds) {
      const recorded = state.turns.get(turnId);
      if (recorded !== undefined) {
        sections.push({
          label: `${turnId} (${recorded.turnGroup.kind})`,
          text: formatTurnGroupForRestore(recorded.turnGroup, {
            includeToolOutputs,
            excludeNestedRestores,
          }),
        });
      }
    }
    if (sections.length === 0) {
      throw new InvariantViolationError(
        `Archived task "${parsed.taskId}" has no recorded turns to restore.`,
      );
    }
  }

  const content =
    query !== undefined && query.length > 0
      ? filterArchiveSectionsByQuery(sections, query, contextLines, archiveRef)
      : sections.map((s) => s.text).join("\n---\n");

  return {
    archiveRef,
    sourceTaskId: parsed.taskId,
    turnIds,
    content,
  };
}

/** Restored text for an archive span with no content (see `formatRestoreToolResult`). */
const EMPTY_RESTORED_CONTENT = "(empty)";

export function planRestore(input: PlanRestoreInput): SpanRestoredEvent {
  const { state, archiveRef, idGenerator, now, options } = input;
  if (!state.opened || state.sessionId === null) {
    throw new InvariantViolationError(
      "Cannot restore archive into an unopened session.",
    );
  }
  if (state.activeTaskId === null) {
    throw new InvariantViolationError(
      "Cannot restore archive without an active task.",
    );
  }

  const resolved = resolveUncappedArchiveContent(state, archiveRef, options);
  // The reducer requires non-empty (trimmed) restored content; an empty archive span
  // restores as the same `(empty)` text `formatRestoreToolResult` shows for it. Checked
  // before the `maxChars` cap, so truncated output is never reported as empty.
  const content =
    resolved.content.trim().length > 0
      ? applyMaxCharsCap(resolved.content, options?.maxChars, archiveRef)
      : EMPTY_RESTORED_CONTENT;

  return {
    ...nextEventBase(state, idGenerator, now),
    type: "SpanRestored",
    restoreId: asRestoreId(idGenerator.next("restore")),
    taskId: state.activeTaskId,
    archiveRef,
    sourceTaskId: resolved.sourceTaskId,
    turnIds: resolved.turnIds,
    content,
  };
}
