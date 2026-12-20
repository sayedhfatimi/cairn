import type { RequestProjection } from "../compiler/projection.js";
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

export interface ProviderCapabilities {
  readonly maxContextWindow: number;
  readonly cacheTTLMs: number;
  readonly supportsExplicitCacheBreakpoints: boolean;
  /**
   * Optional ratio of cache-write token cost to cache-read token cost
   * (e.g. 25 for Anthropic Claude 5.x, 12.5 for Anthropic Claude 4.x, 1 when cache writes are free).
   * Used by Stage-1 masking to avoid mid-task prefix cache busts that cannot amortize.
   */
  readonly cacheWriteToReadRatio?: number;
}

export interface ParseResponseOptions {
  readonly turnId: TurnId;
  readonly timestamp?: number;
}

export interface ParsedProviderResponse {
  /** Visible assistant text blocks extracted from the provider reply. */
  readonly textBlocks: readonly TextBlock[];
  /** Extracted tool calls with opaque providerMetadata preserved verbatim (e.g. Gemini thoughtSignature). */
  readonly toolUses: readonly ToolUseBlock[];
  /**
   * Ready-to-record AssistantTurnGroup when the reply contains text and no pending tool calls;
   * null when the reply requested tools (use `toToolExchange(toolResults)` after executing them)
   * or returned no text content.
   */
  readonly assistantTurn: AssistantTurnGroup | null;
  /** Pairs `toolUses` (and optional `textBlocks` preamble) with `toolResults` into a validated ToolExchangeGroup. */
  readonly toToolExchange: (
    toolResults: readonly ToolResultBlock[],
  ) => ToolExchangeGroup;
  /** Normalized token/cache usage telemetry when reported by the provider. */
  readonly usage: UsageTelemetry | null;
  /** Optional provider stop/finish reason (e.g. "end_turn", "tool_use", "stop", "STOP"). */
  readonly stopReason?: string;
}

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

export interface ProviderAdapter<
  TWireRequest = unknown,
  TWireResponse = unknown,
> {
  readonly id: string;
  readonly modelId: string;
  readonly capabilities: ProviderCapabilities;
  countTokens(text: string): number | Promise<number>;
  serialize(projection: RequestProjection): TWireRequest;
  validateWireRequest?(request: TWireRequest): readonly string[];
  parseResponse?(
    response: TWireResponse,
    options: ParseResponseOptions,
  ): ParsedProviderResponse;
}
