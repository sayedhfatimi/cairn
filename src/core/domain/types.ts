import type { ToolCallId, TurnId } from "./ids.js";

export const CAIRN_SCHEMA_VERSION = 1 as const;

export type EpistemicStatus = "source_evidence" | "derived" | "authoritative";

/**
 * True when `value` is one of `values` (a runtime guard for the `as const` union tuples
 * such as `CONTROLLER_MODES` or `PIN_KINDS`).
 */
export function isOneOf<T extends string>(
  values: readonly T[],
  value: unknown,
): value is T {
  return (values as readonly unknown[]).includes(value);
}

export const APPROVAL_MODES = ["strict", "provisional"] as const;

export type ApprovalMode = (typeof APPROVAL_MODES)[number];

export const COLD_CACHE_MODES = ["advisory", "confirm"] as const;

export type ColdCacheMode = (typeof COLD_CACHE_MODES)[number];

export const CONTROLLER_MODES = ["human", "reversible", "autonomous"] as const;

/**
 * Controls which context-management operations the model may execute directly:
 * - `"human"` (default): model may only inspect, restore, and propose; human/orchestrator closes tasks and mutates pins.
 * - `"reversible"`: adds model-callable `cairn_close_task` and `cairn_abandon_task` (archive-backed, reversible via `cairn_restore`).
 * - `"autonomous"`: adds `cairn_pin` (tagged `[MODEL]`), `cairn_unpin`, and `cairn_supersede_pin` scoped strictly to `[MODEL]` pins.
 */
export type ControllerMode = (typeof CONTROLLER_MODES)[number];

export const EPISTEMIC_AUTHORITIES = ["human", "model_autonomous"] as const;

/**
 * Epistemic authority origin for Pins, Lessons, and Task Stubs.
 * Omitted on legacy v0.1–v0.6 records and treated identically to `"human"`.
 */
export type EpistemicAuthority = (typeof EPISTEMIC_AUTHORITIES)[number];

export interface TextBlock {
  readonly kind: "text";
  readonly text: string;
}

export interface ToolUseBlock {
  readonly kind: "tool_use";
  readonly toolCallId: ToolCallId;
  readonly name: string;
  readonly input: unknown;
  /**
   * Optional opaque provider-specific metadata preserved verbatim across canonical replay
   * (e.g., cryptographic reasoning/thought signatures required by a downstream provider adapter).
   */
  readonly providerMetadata?: Readonly<Record<string, unknown>>;
}

export interface ToolResultBlock {
  readonly kind: "tool_result";
  readonly toolCallId: ToolCallId;
  readonly content: string;
  readonly isError?: boolean;
}

export type ToolBlock = ToolUseBlock | ToolResultBlock;

export interface UserTurnGroup {
  readonly kind: "user_turn";
  readonly turnId: TurnId;
  readonly content: readonly TextBlock[];
  readonly timestamp: number;
}

export interface AssistantTurnGroup {
  readonly kind: "assistant_turn";
  readonly turnId: TurnId;
  readonly content: readonly TextBlock[];
  readonly timestamp: number;
}

export interface ToolExchangeGroup {
  readonly kind: "tool_exchange";
  readonly turnId: TurnId;
  readonly assistantPreamble?: readonly TextBlock[];
  readonly toolUses: readonly ToolUseBlock[];
  readonly toolResults: readonly ToolResultBlock[];
  readonly timestamp: number;
}

export type AtomicTurnGroup =
  UserTurnGroup | AssistantTurnGroup | ToolExchangeGroup;

/**
 * Token usage a provider reported for one model response, recorded with its turn and
 * summed by `inspect().cumulativeUsage`. Every adapter reports the same meaning, so sums
 * stay comparable across providers and across `switchProvider`.
 */
export interface UsageTelemetry {
  /**
   * Every prompt token of the request, including the tokens read from and written to the
   * provider's prompt cache (`cacheReadTokens` and `cacheWriteTokens` are parts of it,
   * not additions to it).
   */
  readonly inputTokens: number;
  /** Every generated token, including thinking / reasoning tokens. */
  readonly outputTokens: number;
  /** The part of `inputTokens` read from the provider's prompt cache. */
  readonly cacheReadTokens?: number;
  /** The part of `inputTokens` written to the provider's prompt cache. */
  readonly cacheWriteTokens?: number;
  readonly modelId?: string;
}

export interface HarnessToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

export interface HarnessHeader {
  readonly systemPrompt: string;
  readonly toolDefinitions?: readonly HarnessToolDefinition[];
  readonly standingRules?: readonly string[];
}
