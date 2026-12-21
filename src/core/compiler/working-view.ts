import type { ToolCallId } from "../domain/ids.js";
import type { AtomicTurnGroup } from "../domain/types.js";

// Internal: the active task's working view (what Zone 4 shows of it after Stage-1 masks and
// Stage-2 compactions). Not re-exported from the compiler barrel.

/** A Stage-1 mask as a bare placeholder or any record carrying one (`MaskTarget`, overlays). */
export type Stage1MaskPlaceholder = string | { readonly placeholder: string };

function placeholderText(mask: Stage1MaskPlaceholder): string {
  return typeof mask === "string" ? mask : mask.placeholder;
}

/**
 * Applies Stage-1 masks to one recorded turn group: a masked `user_turn` becomes a single
 * text block holding its placeholder; a `tool_exchange` gets each masked `tool_result`'s
 * content replaced by its placeholder. Returns `group` itself when no mask applies.
 */
export function applyStage1Masks(
  group: AtomicTurnGroup,
  toolMasks: ReadonlyMap<ToolCallId, Stage1MaskPlaceholder> | undefined,
  userTurnMask: Stage1MaskPlaceholder | undefined,
): AtomicTurnGroup {
  if (group.kind === "user_turn" && userTurnMask !== undefined) {
    return {
      ...group,
      content: [{ kind: "text", text: placeholderText(userTurnMask) }],
    };
  }
  if (
    group.kind !== "tool_exchange" ||
    toolMasks === undefined ||
    toolMasks.size === 0
  ) {
    return group;
  }
  let applied = false;
  const toolResults = group.toolResults.map((result) => {
    const mask = toolMasks.get(result.toolCallId);
    if (mask === undefined) {
      return result;
    }
    applied = true;
    return { ...result, content: placeholderText(mask) };
  });
  return applied ? { ...group, toolResults } : group;
}
