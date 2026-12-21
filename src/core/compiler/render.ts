import type { Lesson, Pin, TaskStub } from "../domain/entities.js";
import { RESTORED_ARCHIVE_LABEL } from "../domain/model-text.js";
import type { AtomicTurnGroup, HarnessHeader } from "../domain/types.js";
import { canonicalStringify } from "./fingerprint.js";
import type { WorkingMaterialEntry, Zone2LivingPlan } from "./projection.js";

export function formatZone1ForCounting(header: HarnessHeader): string {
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

export function formatZone2ForCounting(plan: Zone2LivingPlan): string {
  return `[Living Plan rev ${plan.revision}]\n${plan.content}`;
}

export function formatPinForCounting(pin: Pin): string {
  const authorityTag = pin.authority === "model_autonomous" ? ", MODEL" : "";
  return `[Pin ${pin.pinId} (${pin.kind}${authorityTag})]: ${pin.content}`;
}

export function formatLessonForCounting(lesson: Lesson): string {
  return `[Lesson ${lesson.lessonId}]: ${lesson.content}`;
}

export function formatStubForCounting(stub: TaskStub): string {
  const refs = stub.archiveRefs.join(", ");
  const authorityTag = stub.authority === "model_autonomous" ? ", MODEL" : "";
  return `[Task Stub ${stub.stubId} (${stub.outcome}${authorityTag})]: ${stub.summaryLine} (archive: ${refs})`;
}

export function formatTurnGroupForCounting(group: AtomicTurnGroup): string {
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

export function formatWorkingEntryForCounting(
  entry: WorkingMaterialEntry,
): string {
  switch (entry.kind) {
    case "turn_group":
      return formatTurnGroupForCounting(entry.turnGroup);
    case "compaction_summary":
      return `[Mid-Task Summary (derived, unpinned) ${entry.compactionId}]: ${entry.summaryText}`;
    case "restored_span":
      return `${RESTORED_ARCHIVE_LABEL} ${entry.archiveRef}]: ${entry.content}`;
    case "in_place_pin": {
      const authorityTag =
        entry.authority === "model_autonomous" ? ", MODEL" : "";
      return `[Pinned (${entry.pinKind}${authorityTag}) ${entry.pinId}]: ${entry.content}`;
    }
    case "provisional_proposal":
      return `${entry.marker} [${entry.proposalKind} ${entry.proposalId}]: ${entry.content}`;
    case "pending_input":
      return entry.content.map((b) => b.text).join("\n");
  }
}
