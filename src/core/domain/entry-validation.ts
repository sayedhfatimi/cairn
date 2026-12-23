import { InvariantViolationError } from "./errors.js";
import { asToolCallId, asTurnId } from "./ids.js";
import type { AtomicTurnGroup } from "./types.js";

// Internal (not on the domain barrel): checks at the points where a value enters cairn
// (`recordTurn`, `pin`, `closeTask`, …). `fold` does not run them, so a log an earlier
// version wrote stays loadable; values those versions could write are mapped on replay
// instead (see `state.ts`).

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
