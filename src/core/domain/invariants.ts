import type { Lesson } from "./entities.js";
import { InvariantViolationError, LessonCapExceededError } from "./errors.js";
import type { LessonId, ToolCallId } from "./ids.js";
import type { AtomicTurnGroup } from "./types.js";

export function assertNonEmptyString(value: string, label: string): void {
  if (value.trim().length === 0) {
    throw new InvariantViolationError(`${label} must be non-empty.`);
  }
}

export function validateAtomicTurnGroup(group: AtomicTurnGroup): void {
  if (group.kind === "user_turn" || group.kind === "assistant_turn") {
    if (group.content.length === 0) {
      throw new InvariantViolationError(
        `${group.kind} (${group.turnId}) must contain at least one content block.`,
      );
    }
    return;
  }

  if (group.toolUses.length === 0) {
    throw new InvariantViolationError(
      `tool_exchange (${group.turnId}) must contain at least one tool_use block.`,
    );
  }
  if (group.toolResults.length === 0) {
    throw new InvariantViolationError(
      `tool_exchange (${group.turnId}) must contain at least one tool_result block.`,
    );
  }

  const useIds = new Set<ToolCallId>();
  for (const use of group.toolUses) {
    assertNonEmptyString(use.name, `tool_use.name (${use.toolCallId})`);
    if (useIds.has(use.toolCallId)) {
      throw new InvariantViolationError(
        `Duplicate tool_use toolCallId "${use.toolCallId}" in turn ${group.turnId}.`,
      );
    }
    useIds.add(use.toolCallId);
  }

  const resultIds = new Set<ToolCallId>();
  for (const result of group.toolResults) {
    if (resultIds.has(result.toolCallId)) {
      throw new InvariantViolationError(
        `Duplicate tool_result toolCallId "${result.toolCallId}" in turn ${group.turnId}.`,
      );
    }
    resultIds.add(result.toolCallId);
  }

  for (const useId of useIds) {
    if (!resultIds.has(useId)) {
      throw new InvariantViolationError(
        `Orphaned tool_use "${useId}" with no matching tool_result in turn ${group.turnId}.`,
      );
    }
  }

  for (const resultId of resultIds) {
    if (!useIds.has(resultId)) {
      throw new InvariantViolationError(
        `Orphaned tool_result "${resultId}" with no matching tool_use in turn ${group.turnId}.`,
      );
    }
  }
}

export function assertNoOrphanedToolBlocks(
  blocks: readonly {
    readonly kind: string;
    readonly toolCallId?: ToolCallId;
  }[],
): void {
  const pendingUses = new Set<ToolCallId>();

  for (const block of blocks) {
    if (block.kind === "tool_use") {
      if (block.toolCallId === undefined) {
        throw new InvariantViolationError("tool_use block missing toolCallId.");
      }
      if (pendingUses.has(block.toolCallId)) {
        throw new InvariantViolationError(
          `Duplicate unmatched tool_use "${block.toolCallId}".`,
        );
      }
      pendingUses.add(block.toolCallId);
    } else if (block.kind === "tool_result") {
      if (block.toolCallId === undefined) {
        throw new InvariantViolationError(
          "tool_result block missing toolCallId.",
        );
      }
      if (!pendingUses.has(block.toolCallId)) {
        throw new InvariantViolationError(
          `Orphaned tool_result "${block.toolCallId}" without preceding tool_use.`,
        );
      }
      pendingUses.delete(block.toolCallId);
    }
  }

  if (pendingUses.size > 0) {
    const remaining = [...pendingUses].join(", ");
    throw new InvariantViolationError(
      `Orphaned tool_use block(s) without matching tool_result: ${remaining}.`,
    );
  }
}

export function assertLessonCap(
  activeLessons: readonly Lesson[],
  incomingTokens: number,
  capTokens: number,
  replacesLessonIds?: readonly LessonId[],
): void {
  if (incomingTokens < 0 || !Number.isFinite(incomingTokens)) {
    throw new InvariantViolationError(
      `Incoming lesson token count must be a non-negative finite number, got ${incomingTokens}.`,
    );
  }

  const activeById = new Map<LessonId, Lesson>();
  for (const lesson of activeLessons) {
    if (lesson.status === "active") {
      activeById.set(lesson.lessonId, lesson);
    }
  }

  const replaceSet = new Set<LessonId>();
  if (replacesLessonIds !== undefined) {
    for (const replaceId of replacesLessonIds) {
      if (!activeById.has(replaceId)) {
        throw new InvariantViolationError(
          `Cannot replace lesson "${replaceId}": not an active lesson.`,
        );
      }
      replaceSet.add(replaceId);
    }
  }

  let currentTokens = 0;
  let remainingTokens = 0;
  for (const lesson of activeById.values()) {
    currentTokens += lesson.tokenCount;
    if (!replaceSet.has(lesson.lessonId)) {
      remainingTokens += lesson.tokenCount;
    }
  }

  const attemptedTokens = remainingTokens + incomingTokens;
  if (attemptedTokens > capTokens) {
    throw new LessonCapExceededError({
      currentTokens,
      attemptedTokens,
      capTokens,
      activeLessonIds: [...activeById.keys()],
    });
  }
}
