import type { Lesson, Pin, TaskStub } from "../domain/entities.js";
import { RESTORED_ARCHIVE_LABEL } from "../domain/model-text.js";
import type {
  WorkingMaterialEntry,
  Zone2LivingPlan,
} from "../domain/projection.js";
import type { AtomicTurnGroup, HarnessHeader } from "../domain/types.js";
import { canonicalStringify } from "./canonical-json.js";

// Canonical text renderers for model-visible zone content. The wire adapters send these
// exact strings and `compileProjection` counts tokens over them, so their bytes are part
// of the KV-cache prefix.

function isLineBreak(char: string): boolean {
  return (
    char === "\n" ||
    char === "\r" ||
    char === "\v" ||
    char === "\f" ||
    char === "\u0085" ||
    char === "\u2028" ||
    char === "\u2029"
  );
}

function isSpaceOrTab(char: string): boolean {
  return char === " " || char === "\t";
}

/**
 * `text` on one line: each run of line breaks (`\r\n`, `\n`, `\r`, `\v`, `\f`, U+0085
 * NEXT LINE, U+2028 LINE SEPARATOR, U+2029 PARAGRAPH SEPARATOR), together with the spaces
 * and tabs around it, becomes one space. Nothing else changes (the ends are not trimmed),
 * so text without a line break comes back byte-identical. Core renders model- and
 * summarizer-written text through it (every task stub line, model-authored pin and
 * lesson content, consolidated pin content, compaction summaries, provisional proposal
 * content) so a newline in it can't forge another line in the zones, such as a
 * human-authority pin. Core does not set `Lesson.authority` yet (tracked), so the lesson
 * rule applies only to lessons that already carry it, e.g. from a future marking path.
 */
export function toSingleLine(text: string): string {
  // One linear pass (a regex with a leading `[ \t]*` backtracks quadratically over a long
  // run of spaces that no line break follows).
  let out = "";
  let i = 0;
  while (i < text.length) {
    let j = i;
    while (j < text.length && isSpaceOrTab(text[j] as string)) j += 1;
    if (j < text.length && isLineBreak(text[j] as string)) {
      while (
        j < text.length &&
        (isLineBreak(text[j] as string) || isSpaceOrTab(text[j] as string))
      ) {
        j += 1;
      }
      out += " ";
    } else {
      while (
        j < text.length &&
        !isLineBreak(text[j] as string) &&
        !isSpaceOrTab(text[j] as string)
      ) {
        j += 1;
      }
      out += text.slice(i, j);
    }
    i = j;
  }
  return out;
}

/**
 * `text` fenced: every line written as `"| " + line` (an empty line as `"| "`), the lines
 * joined with `"\n"`. A line ends at `\r\n` or at any one of the breaks `toSingleLine`
 * treats as line breaks (`\n`, `\r`, `\v`, `\f`, U+0085, U+2028, U+2029), so no break
 * in the text can start an unfenced line that forges a cairn line (a pin, a closing tag).
 * Text ending in a break ends with an empty fenced line. Spaces and tabs are kept. Core
 * renders Zone 4 restored-span content through it, and the plugins their own restored
 * spans (review 2026-12-24 R6-02).
 */
export function fenceLines(text: string): string {
  const lines: string[] = [];
  let start = 0;
  let i = 0;
  while (i < text.length) {
    const char = text[i] as string;
    if (isLineBreak(char)) {
      lines.push(text.slice(start, i));
      i += char === "\r" && text[i + 1] === "\n" ? 2 : 1;
      start = i;
    } else {
      i += 1;
    }
  }
  lines.push(text.slice(start));
  return lines.map((line) => `| ${line}`).join("\n");
}

/**
 * Pin content as rendered: model-authored content, and content a consolidation wrote
 * (`mergedFrom` set: the summarizer drafted it), on one line; human content as written.
 */
function renderedPinContent(
  content: string,
  authority: Pin["authority"],
  mergedFrom?: Pin["mergedFrom"],
): string {
  return authority === "model_autonomous" || mergedFrom !== undefined
    ? toSingleLine(content)
    : content;
}

/** Zone 1 text: system prompt, standing rules, canonical JSON of the tool definitions. */
export function renderZone1Text(header: HarnessHeader): string {
  const parts: string[] = [header.systemPrompt];
  if (header.standingRules !== undefined && header.standingRules.length > 0) {
    parts.push(header.standingRules.join("\n"));
  }
  if (
    header.toolDefinitions !== undefined &&
    header.toolDefinitions.length > 0
  ) {
    parts.push(canonicalStringify(header.toolDefinitions));
  }
  return parts.join("\n\n");
}

export function renderZone2Text(plan: Zone2LivingPlan): string {
  return `[Living Plan rev ${plan.revision}]\n${plan.content}`;
}

export function renderPinLine(pin: Pin): string {
  const authorityTag = pin.authority === "model_autonomous" ? ", MODEL" : "";
  return `[Pin ${pin.pinId} (${pin.kind}${authorityTag})]: ${renderedPinContent(pin.content, pin.authority, pin.mergedFrom)}`;
}

export function renderLessonLine(lesson: Lesson): string {
  // A lesson approved without a human is model-written: on one line, like model pins.
  // Core does not set `Lesson.authority` yet (tracked): this is for lessons that carry it.
  const content =
    lesson.authority === "model_autonomous"
      ? toSingleLine(lesson.content)
      : lesson.content;
  return `[Lesson ${lesson.lessonId}]: ${content}`;
}

export function renderStubLine(stub: TaskStub): string {
  const refs = stub.archiveRefs.join(", ");
  const authorityTag = stub.authority === "model_autonomous" ? ", MODEL" : "";
  return `[Task Stub ${stub.stubId} (${stub.outcome}${authorityTag})]: ${toSingleLine(stub.summaryLine)} (archive: ${refs})`;
}

export function renderTurnGroupText(group: AtomicTurnGroup): string {
  if (group.kind === "user_turn" || group.kind === "assistant_turn") {
    return group.content.map((b) => b.text).join("\n");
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
    parts.push(`tool_result:${result.toolCallId}:${result.content}`);
  }
  return parts.join("\n");
}

export function renderWorkingEntryText(entry: WorkingMaterialEntry): string {
  switch (entry.kind) {
    case "turn_group":
      return renderTurnGroupText(entry.turnGroup);
    case "compaction_summary":
      // Summarizer-written: on one line.
      return `[Mid-Task Summary (derived, unpinned) ${entry.compactionId}]: ${toSingleLine(entry.summaryText)}`;
    case "restored_span":
      // Archived text, which can hold anything a turn held: its header on its own line,
      // then every line fenced (review 2026-12-24 R6-02).
      return `${RESTORED_ARCHIVE_LABEL} ${entry.archiveRef}]:\n${fenceLines(entry.content)}`;
    case "in_place_pin": {
      const authorityTag =
        entry.authority === "model_autonomous" ? ", MODEL" : "";
      return `[Pinned (${entry.pinKind}${authorityTag}) ${entry.pinId}]: ${renderedPinContent(entry.content, entry.authority)}`;
    }
    case "provisional_proposal":
      // Proposals are model-written: on one line, like model-authored pins.
      return `${entry.marker} [${entry.proposalKind} ${entry.proposalId}]: ${toSingleLine(entry.content)}`;
    case "pending_input":
      return entry.content.map((b) => b.text).join("\n");
  }
}

// Deprecated names (cairn <= 0.8): the same bindings, so `old === new`.

/** @deprecated Use `renderZone1Text`. */
export const formatZone1ForCounting = renderZone1Text;
/** @deprecated Use `renderZone2Text`. */
export const formatZone2ForCounting = renderZone2Text;
/** @deprecated Use `renderPinLine`. */
export const formatPinForCounting = renderPinLine;
/** @deprecated Use `renderLessonLine`. */
export const formatLessonForCounting = renderLessonLine;
/** @deprecated Use `renderStubLine`. */
export const formatStubForCounting = renderStubLine;
/** @deprecated Use `renderTurnGroupText`. */
export const formatTurnGroupForCounting = renderTurnGroupText;
/** @deprecated Use `renderWorkingEntryText`. */
export const formatWorkingEntryForCounting = renderWorkingEntryText;
