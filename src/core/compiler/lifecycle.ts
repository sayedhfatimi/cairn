import type { Proposal } from "../domain/entities.js";
import { InvariantViolationError } from "../domain/errors.js";
import type {
  ConsolidatedPinSpec,
  ConsolidationCommittedEvent,
  RangeStubSpec,
  SpanRestoredEvent,
  TaskClosedEvent,
} from "../domain/events.js";
import {
  type ArchiveRef,
  asConsolidationId,
  asEventId,
  asPinId,
  asRestoreId,
  asStubId,
  asTaskId,
  makeArchiveRef,
  type PinId,
  parseArchiveRef,
  type StubId,
  type TaskId,
  type TurnId,
} from "../domain/ids.js";
import { FILTERED_ARCHIVE_LABEL } from "../domain/model-text.js";
import type { CanonicalSessionState } from "../domain/state.js";
import {
  type AtomicTurnGroup,
  CAIRN_SCHEMA_VERSION,
  type EpistemicAuthority,
} from "../domain/types.js";
import type { ConsolidationDiff } from "../ports/governance.js";
import type { IdGenerator } from "../ports/runtime.js";
import type { ConsolidationDraft } from "../ports/summarization.js";
import { formatTurnGroupForCounting } from "./compile.js";
import { canonicalStringify } from "./fingerprint.js";
import { isCairnRestoreToolName, isRestoredArchiveOutput } from "./masking.js";

export interface PlanCloseTaskInput {
  readonly state: CanonicalSessionState;
  readonly outcome: "completed" | "abandoned";
  readonly stubLine?: string;
  readonly actor?: EpistemicAuthority;
  readonly idGenerator: IdGenerator;
  readonly now: number;
}

export interface PlanCloseTaskResult {
  readonly event: TaskClosedEvent;
  readonly promotedPinIds: readonly PinId[];
  readonly pendingProposals: readonly Proposal[];
}

export function planCloseTask(input: PlanCloseTaskInput): PlanCloseTaskResult {
  const { state, outcome, idGenerator, now } = input;
  if (!state.opened || state.sessionId === null) {
    throw new InvariantViolationError("Cannot close task on unopened session.");
  }
  const activeTaskId = state.activeTaskId;
  if (activeTaskId === null) {
    throw new InvariantViolationError("No active task to close.");
  }
  const task = state.tasks.get(activeTaskId);
  if (task === undefined) {
    throw new InvariantViolationError(`Unknown active task "${activeTaskId}".`);
  }

  const promotedPinIds = [...state.pins.values()]
    .filter(
      (p) =>
        p.status === "active" &&
        p.placement === "in-place" &&
        p.createdTaskId === activeTaskId,
    )
    .sort((a, b) => a.createdSeq - b.createdSeq)
    .map((p) => p.pinId);

  const pendingProposals = [...state.proposals.values()]
    .filter((p) => p.status === "proposed")
    .sort((a, b) => a.createdSeq - b.createdSeq);

  const defaultLabel =
    task.title !== undefined && task.title.trim().length > 0
      ? `Task ${activeTaskId} (${task.title}) ${outcome}`
      : `Task ${activeTaskId} ${outcome}`;
  const stubLine =
    input.stubLine !== undefined && input.stubLine.trim().length > 0
      ? input.stubLine.trim()
      : defaultLabel;

  const event: TaskClosedEvent = {
    eventId: asEventId(idGenerator.next("ev")),
    seq: state.lastSeq + 1,
    timestamp: now,
    schemaVersion: CAIRN_SCHEMA_VERSION,
    type: "TaskClosed",
    taskId: activeTaskId,
    outcome,
    stubId: asStubId(idGenerator.next("stub")),
    stubLine,
    archiveRef: makeArchiveRef(state.sessionId, activeTaskId),
    ...(input.actor !== undefined ? { actor: input.actor } : {}),
  };

  return { event, promotedPinIds, pendingProposals };
}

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
    return formatTurnGroupForCounting(group);
  }
  if (options.includeToolOutputs && !options.excludeNestedRestores) {
    return formatTurnGroupForCounting(group);
  }

  const toolNameByCallId = new Map<string, string>();
  for (const use of group.toolUses) {
    toolNameByCallId.set(use.toolCallId, use.name);
  }

  const parts: string[] = [];
  if (group.assistantPreamble !== undefined) {
    for (const block of group.assistantPreamble) {
      parts.push(block.text);
    }
  }
  for (const use of group.toolUses) {
    parts.push(
      `tool_use:${use.name}:${use.toolCallId}:${canonicalStringify(use.input)}`,
    );
  }
  for (const result of group.toolResults) {
    const toolName = toolNameByCallId.get(result.toolCallId);
    if (!options.includeToolOutputs) {
      parts.push(
        `tool_result:${result.toolCallId}:[tool output omitted (${result.content.length} chars; pass includeToolOutputs: true or query to inspect)]`,
      );
    } else if (
      options.excludeNestedRestores &&
      ((toolName !== undefined && isCairnRestoreToolName(toolName)) ||
        isRestoredArchiveOutput(result.content))
    ) {
      parts.push(
        `tool_result:${result.toolCallId}:[nested ${toolName ?? "restore"} output omitted (${result.content.length} chars)]`,
      );
    } else {
      parts.push(`tool_result:${result.toolCallId}:${result.content}`);
    }
  }
  return parts.join("\n");
}

function safeUtf16Slice(text: string, start: number, end: number): string {
  let s = Math.max(0, Math.min(text.length, start));
  let e = Math.max(s, Math.min(text.length, end));
  if (s > 0 && s < text.length) {
    const prev = text.charCodeAt(s - 1);
    const curr = text.charCodeAt(s);
    if (prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff) {
      s += 1;
    }
  }
  if (e > s && e < text.length) {
    const last = text.charCodeAt(e - 1);
    const next = text.charCodeAt(e);
    if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      e -= 1;
    }
  }
  return text.slice(s, e);
}

const MAX_QUERY_LINE_CHARS = 2_000;
const LONG_LINE_WINDOW_RADIUS = 500;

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
  const start = Math.max(0, bestIdx - LONG_LINE_WINDOW_RADIUS);
  const end = Math.min(
    line.length,
    bestIdx + bestLen + LONG_LINE_WINDOW_RADIUS,
  );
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
    ? Math.max(0, Math.min(20, Math.floor(contextLines)))
    : 2;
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
  if (cap <= maxNotice.length + 16) {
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
  const contextLines = options?.contextLines ?? 2;

  let turnIds: TurnId[];
  const sections: ArchiveSection[] = [];

  if (parsed.turnId !== undefined) {
    const recorded = state.turns.get(parsed.turnId);
    if (recorded === undefined || recorded.taskId !== parsed.taskId) {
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
    for (const tid of sourceTask.turnIds) {
      const rec = state.turns.get(tid);
      if (rec !== undefined) {
        sections.push({
          label: `${tid} (${rec.turnGroup.kind})`,
          text: formatTurnGroupForRestore(rec.turnGroup, {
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

  let content =
    query !== undefined && query.length > 0
      ? filterArchiveSectionsByQuery(sections, query, contextLines, archiveRef)
      : sections.map((s) => s.text).join("\n---\n");

  content = applyMaxCharsCap(content, options?.maxChars, archiveRef);

  return {
    archiveRef,
    sourceTaskId: parsed.taskId,
    turnIds,
    content,
  };
}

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

  const resolved = resolveArchiveContent(state, archiveRef, options);

  return {
    eventId: asEventId(idGenerator.next("ev")),
    seq: state.lastSeq + 1,
    timestamp: now,
    schemaVersion: CAIRN_SCHEMA_VERSION,
    type: "SpanRestored",
    restoreId: asRestoreId(idGenerator.next("restore")),
    taskId: state.activeTaskId,
    archiveRef,
    sourceTaskId: resolved.sourceTaskId,
    turnIds: resolved.turnIds,
    content: resolved.content,
  };
}

export function buildConsolidationDiff(
  state: CanonicalSessionState,
  draft: ConsolidationDraft,
): ConsolidationDiff {
  const sourcePinSet = new Set<PinId>();
  for (const merged of draft.mergedPins) {
    for (const id of merged.mergedFrom) {
      sourcePinSet.add(id);
    }
  }

  const beforePins = [...state.pins.values()]
    .filter(
      (p) =>
        p.status === "active" &&
        p.placement === "consolidated" &&
        sourcePinSet.has(p.pinId),
    )
    .sort((a, b) => a.createdSeq - b.createdSeq);

  const rolledUpSet = new Set<StubId>(draft.rangeStub?.rolledUpStubIds ?? []);
  const beforeStubs = [...state.stubs.values()]
    .filter((s) => s.status === "active" && rolledUpSet.has(s.stubId))
    .sort((a, b) => a.createdSeq - b.createdSeq);

  return { beforePins, beforeStubs, draft };
}

export interface PlanConsolidationCommitInput {
  readonly state: CanonicalSessionState;
  readonly draft: ConsolidationDraft;
  readonly idGenerator: IdGenerator;
  readonly now: number;
}

export function planConsolidationCommit(
  input: PlanConsolidationCommitInput,
): ConsolidationCommittedEvent {
  const { state, draft, idGenerator, now } = input;
  if (!state.opened || state.sessionId === null) {
    throw new InvariantViolationError(
      "Cannot commit consolidation on unopened session.",
    );
  }
  if (draft.mergedPins.length === 0) {
    throw new InvariantViolationError(
      "ConsolidationDraft must produce at least one merged pin.",
    );
  }

  const sourcePinSet = new Set<PinId>();
  for (const merged of draft.mergedPins) {
    if (merged.mergedFrom.length === 0) {
      throw new InvariantViolationError(
        "Each merged pin must specify at least one mergedFrom PinId.",
      );
    }
    for (const srcId of merged.mergedFrom) {
      const existing = state.pins.get(srcId);
      if (
        existing === undefined ||
        existing.status !== "active" ||
        existing.placement !== "consolidated"
      ) {
        throw new InvariantViolationError(
          `Cannot consolidate pin "${srcId}": must be an active consolidated Zone 3 pin.`,
        );
      }
      sourcePinSet.add(srcId);
    }
  }

  const fallbackTaskId =
    state.activeTaskId ??
    state.taskOrder[state.taskOrder.length - 1] ??
    asTaskId("consolidation");

  const mergedPins: ConsolidatedPinSpec[] = draft.mergedPins.map(
    (draftPin) => ({
      pinId: asPinId(idGenerator.next("pin")),
      kind: "distilled",
      content: draftPin.content,
      provenance: { sourceTaskId: fallbackTaskId },
      createdTaskId: fallbackTaskId,
      mergedFrom: [...draftPin.mergedFrom],
    }),
  );

  let rolledUpStubIds: StubId[] | undefined;
  let rangeStub: RangeStubSpec | undefined;

  if (
    draft.rangeStub !== undefined &&
    draft.rangeStub.rolledUpStubIds.length > 0
  ) {
    const uniqueStubIds = [...new Set(draft.rangeStub.rolledUpStubIds)];
    const preservedRefs: ArchiveRef[] = [];
    const seenRefs = new Set<ArchiveRef>();
    for (const stubId of uniqueStubIds) {
      const existingStub = state.stubs.get(stubId);
      if (existingStub === undefined || existingStub.status !== "active") {
        throw new InvariantViolationError(
          `Cannot roll up stub "${stubId}": missing or already rolled up.`,
        );
      }
      for (const ref of existingStub.archiveRefs) {
        if (!seenRefs.has(ref)) {
          seenRefs.add(ref);
          preservedRefs.push(ref);
        }
      }
    }
    rolledUpStubIds = uniqueStubIds;
    rangeStub = {
      stubId: asStubId(idGenerator.next("stub")),
      summaryLine: draft.rangeStub.summaryLine,
      archiveRefs: preservedRefs,
    };
  }

  return {
    eventId: asEventId(idGenerator.next("ev")),
    seq: state.lastSeq + 1,
    timestamp: now,
    schemaVersion: CAIRN_SCHEMA_VERSION,
    type: "ConsolidationCommitted",
    consolidationId: asConsolidationId(idGenerator.next("cons")),
    sourcePinIds: [...sourcePinSet],
    mergedPins,
    ...(rolledUpStubIds !== undefined ? { rolledUpStubIds } : {}),
    ...(rangeStub !== undefined ? { rangeStub } : {}),
  };
}
