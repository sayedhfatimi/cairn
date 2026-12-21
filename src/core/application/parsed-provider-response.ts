import type { TurnId } from "../domain/ids.js";
import { validateAtomicTurnGroup } from "../domain/invariants.js";
import type {
  AssistantTurnGroup,
  TextBlock,
  ToolExchangeGroup,
  ToolResultBlock,
  ToolUseBlock,
  UsageTelemetry,
} from "../domain/types.js";
import type { ParsedProviderResponse } from "../ports/provider-adapter.js";

/**
 * Builds the `ParsedProviderResponse` a `ProviderAdapter.parseResponse` returns from the
 * text blocks, tool calls and usage the adapter extracted. Exported from `./core` through
 * `ports/provider-adapter.ts`.
 */
export function createParsedProviderResponse(params: {
  readonly turnId: TurnId;
  readonly timestamp: number;
  readonly textBlocks: readonly TextBlock[];
  readonly toolUses: readonly ToolUseBlock[];
  readonly usage: UsageTelemetry | null;
  readonly stopReason?: string;
}): ParsedProviderResponse {
  const { turnId, timestamp, textBlocks, toolUses, usage, stopReason } = params;
  const assistantTurn: AssistantTurnGroup | null =
    toolUses.length === 0 && textBlocks.length > 0
      ? {
          kind: "assistant_turn",
          turnId,
          content: textBlocks,
          timestamp,
        }
      : null;

  return {
    textBlocks,
    toolUses,
    assistantTurn,
    toToolExchange(toolResults: readonly ToolResultBlock[]): ToolExchangeGroup {
      const group: ToolExchangeGroup = {
        kind: "tool_exchange",
        turnId,
        ...(textBlocks.length > 0 ? { assistantPreamble: textBlocks } : {}),
        toolUses,
        toolResults,
        timestamp,
      };
      validateAtomicTurnGroup(group);
      return group;
    },
    usage,
    ...(stopReason !== undefined ? { stopReason } : {}),
  };
}
