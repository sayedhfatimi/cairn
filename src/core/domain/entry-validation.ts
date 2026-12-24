import { PIN_KINDS, type PinKind, type TaskCloseOutcome } from "./entities.js";
import { InvariantViolationError } from "./errors.js";
import { asSessionId, asToolCallId, asTurnId } from "./ids.js";
import {
  APPROVAL_MODES,
  type ApprovalMode,
  type AtomicTurnGroup,
  COLD_CACHE_MODES,
  type ColdCacheMode,
  isOneOf,
} from "./types.js";

// Internal (not on the domain barrel): checks at the points where a value enters cairn
// (`recordTurn`, `pin`, `closeTask`, …), so every state the reducer reaches from them
// passes `isValidStateSnapshot`. `fold` does not run them: a log an earlier version wrote
// stays loadable, and the values those versions could write are mapped on replay instead
// (see `state.ts`).

/** The outcomes a task can be closed with (`TaskCloseOutcome`). */
export const TASK_CLOSE_OUTCOMES = [
  "completed",
  "abandoned",
] as const satisfies readonly TaskCloseOutcome[];

function describe(value: unknown): string {
  return typeof value === "string" ? `"${value}"` : String(value);
}

function assertOneOf<T extends string>(
  values: readonly T[],
  value: unknown,
  label: string,
): asserts value is T {
  if (!isOneOf(values, value)) {
    throw new InvariantViolationError(
      `Invalid ${label} ${describe(value)} (expected ${values.map((v) => `"${v}"`).join(" or ")}).`,
    );
  }
}

export function assertPinKind(
  kind: unknown,
  label = "pin kind",
): asserts kind is PinKind {
  assertOneOf(PIN_KINDS, kind, label);
}

export function assertApprovalMode(
  mode: unknown,
): asserts mode is ApprovalMode {
  assertOneOf(APPROVAL_MODES, mode, "approvalMode");
}

export function assertColdCacheMode(
  mode: unknown,
): asserts mode is ColdCacheMode {
  assertOneOf(COLD_CACHE_MODES, mode, "coldCacheMode");
}

export function assertCloseOutcome(
  outcome: unknown,
): asserts outcome is TaskCloseOutcome {
  assertOneOf(TASK_CLOSE_OUTCOMES, outcome, "task close outcome");
}

function assertNonBlankString(value: unknown, label: string): void {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new InvariantViolationError(
      `${label} must be a non-empty string (got ${describe(value)}).`,
    );
  }
}

/**
 * A task title, when given, must be a string (it may be empty: the close label then falls
 * back to the task id). Review 2026-12-24 R1-01: a non-string title made every close throw.
 */
export function assertTaskTitle(title: unknown, label = "task title"): void {
  if (title !== undefined && typeof title !== "string") {
    throw new InvariantViolationError(
      `${label} must be a string (got ${describe(title)}).`,
    );
  }
}

/** A caller-supplied provenance `sourceTaskId`, when given, must be a non-empty string. */
export function assertProvenanceInput(
  provenance: { readonly sourceTaskId?: unknown } | undefined,
): void {
  if (provenance?.sourceTaskId !== undefined) {
    assertNonBlankString(provenance.sourceTaskId, "provenance.sourceTaskId");
  }
}

/** Each id in a caller-supplied id list must be a non-empty string. */
export function assertIdList(ids: unknown, label: string): void {
  if (!Array.isArray(ids)) {
    throw new InvariantViolationError(`${label} must be an array.`);
  }
  for (const id of ids) {
    assertNonBlankString(id, `${label} entry`);
  }
}

/** A task id a planner falls back to, when given, must be a non-empty string. */
export function assertFallbackTaskId(taskId: unknown): void {
  if (taskId !== undefined) {
    assertNonBlankString(taskId, "fallbackTaskId");
  }
}

/** An ArchiveRef a stub will carry must be a non-empty string. */
export function assertStubArchiveRef(ref: unknown): void {
  assertNonBlankString(ref, "Stub archiveRef");
}

/**
 * A turn or tool-call id must already be a valid ArchiveRef segment: non-empty, no `/`,
 * and no surrounding whitespace (`makeArchiveRef` trims, so a padded id would name a
 * different turn or call in its own ArchiveRefs).
 */
function assertCanonicalSegment(
  value: unknown,
  parse: (value: string) => string,
  label: string,
): void {
  if (typeof value !== "string") {
    throw new InvariantViolationError(
      `${label} must be a string (got ${typeof value}).`,
    );
  }
  const parsed = parse(value);
  if (parsed !== value) {
    throw new InvariantViolationError(
      `${label} must not have leading or trailing whitespace: "${value}".`,
    );
  }
}

/** A new session's id must be a valid ArchiveRef segment (its ArchiveRefs start with it). */
export function assertSessionIdSegment(sessionId: unknown): void {
  assertCanonicalSegment(sessionId, asSessionId, "SessionId");
}

/** Checks the ids a turn group brings in: its turn id and every tool-call id. */
export function assertRecordableTurnIds(group: AtomicTurnGroup): void {
  assertCanonicalSegment(group.turnId, asTurnId, "TurnId");
  if (group.kind !== "tool_exchange") {
    return;
  }
  for (const block of [...group.toolUses, ...group.toolResults]) {
    assertCanonicalSegment(block.toolCallId, asToolCallId, "ToolCallId");
  }
}

function assertTextBlocks(blocks: unknown, label: string): void {
  if (
    !Array.isArray(blocks) ||
    !blocks.every(
      (b) =>
        typeof b === "object" &&
        b !== null &&
        (b as { kind?: unknown }).kind === "text" &&
        typeof (b as { text?: unknown }).text === "string",
    )
  ) {
    throw new InvariantViolationError(
      `${label} must be an array of { kind: "text", text: string } blocks.`,
    );
  }
}

/**
 * The shape the snapshot validator requires of a recorded turn (kind, finite timestamp,
 * text blocks, tool blocks with string content), plus `assertRecordableTurnIds`. Fold
 * still runs `validateAtomicTurnGroup` (pairing, duplicates, non-empty content).
 */
export function assertRecordableTurnGroup(group: AtomicTurnGroup): void {
  const kind: unknown = group.kind;
  if (
    kind !== "user_turn" &&
    kind !== "assistant_turn" &&
    kind !== "tool_exchange"
  ) {
    throw new InvariantViolationError(
      `Invalid turn group kind ${describe(kind)} (expected "user_turn", "assistant_turn" or "tool_exchange").`,
    );
  }
  if (
    typeof group.timestamp !== "number" ||
    !Number.isFinite(group.timestamp)
  ) {
    throw new InvariantViolationError(
      `Turn ${group.turnId} timestamp must be a finite number (got ${String(group.timestamp)}).`,
    );
  }
  if (group.kind !== "tool_exchange") {
    assertTextBlocks(group.content, `${group.kind} (${group.turnId}) content`);
    assertRecordableTurnIds(group);
    return;
  }
  if (group.assistantPreamble !== undefined) {
    assertTextBlocks(
      group.assistantPreamble,
      `tool_exchange (${group.turnId}) assistantPreamble`,
    );
  }
  if (!Array.isArray(group.toolUses) || !Array.isArray(group.toolResults)) {
    throw new InvariantViolationError(
      `tool_exchange (${group.turnId}) must have toolUses and toolResults arrays.`,
    );
  }
  for (const use of group.toolUses) {
    if (use.kind !== "tool_use" || typeof use.name !== "string") {
      throw new InvariantViolationError(
        `tool_exchange (${group.turnId}) toolUses must be tool_use blocks with a string name.`,
      );
    }
  }
  for (const result of group.toolResults) {
    if (result.kind !== "tool_result" || typeof result.content !== "string") {
      throw new InvariantViolationError(
        `tool_exchange (${group.turnId}) toolResults must be tool_result blocks with string content.`,
      );
    }
  }
  assertRecordableTurnIds(group);
}
