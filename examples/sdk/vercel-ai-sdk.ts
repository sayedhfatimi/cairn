/**
 * Host integration example: `@sayedhfatimi/cairn` + Vercel AI SDK (`ai` `generateText` / `streamText`).
 *
 * Includes a thin zero-dependency `VercelAiProjectionAdapter` implementing `ProviderAdapter`
 * so `ContextSession.prepareRequest()` outputs a ready-to-pass `{ system, messages }` payload
 * for `generateText()` or `streamText()` with 4-zone prefix stability and atomic tool pairing.
 */

import {
  asToolCallId,
  asTurnId,
  type ContextSession,
  type HarnessHeader,
  type ProviderAdapter,
  type ProviderCapabilities,
  type RequestProjection,
  type ToolResultBlock,
  type ToolUseBlock,
  type UsageTelemetry,
} from "../../src/core/index.js";
import type { SdkTurnOutcome } from "./anthropic-sdk.js";

export type VercelAiMessage =
  | { readonly role: "user"; readonly content: string }
  | {
      readonly role: "assistant";
      readonly content:
        | string
        | readonly (
            | { readonly type: "text"; readonly text: string }
            | {
                readonly type: "tool-call";
                readonly toolCallId: string;
                readonly toolName: string;
                readonly args: Record<string, unknown>;
              }
          )[];
    }
  | {
      readonly role: "tool";
      readonly content: readonly {
        readonly type: "tool-result";
        readonly toolCallId: string;
        readonly toolName: string;
        readonly result: unknown;
        readonly isError?: boolean;
      }[];
    };

export interface VercelAiSdkWireRequest {
  readonly system: string;
  readonly messages: readonly VercelAiMessage[];
}

export class VercelAiProjectionAdapter
  implements ProviderAdapter<VercelAiSdkWireRequest>
{
  readonly id = "vercel-ai-sdk";
  readonly modelId: string;
  readonly capabilities: ProviderCapabilities;

  constructor(options: {
    readonly modelId: string;
    readonly maxContextWindow?: number;
    readonly cacheTTLMs?: number;
  }) {
    this.modelId = options.modelId;
    this.capabilities = {
      maxContextWindow: options.maxContextWindow ?? 200_000,
      cacheTTLMs: options.cacheTTLMs ?? 5 * 60 * 1_000,
      supportsExplicitCacheBreakpoints: true,
    };
  }

  countTokens(text: string): number {
    return Math.ceil(text.length / 4);
  }

  serialize(projection: RequestProjection): VercelAiSdkWireRequest {
    // Zones 1–3 form the stable system prompt prefix.
    const systemSections: string[] = [projection.zone1Header.systemPrompt];
    if (
      projection.zone1Header.standingRules !== undefined &&
      projection.zone1Header.standingRules.length > 0
    ) {
      systemSections.push(
        `Standing Rules:\n${projection.zone1Header.standingRules.map((r) => `- ${r}`).join("\n")}`,
      );
    }
    if (projection.zone2LivingPlan !== null) {
      systemSections.push(
        `<living_plan revision="${projection.zone2LivingPlan.revision}">\n${projection.zone2LivingPlan.content}\n</living_plan>`,
      );
    }
    if (projection.zone3Survivors !== null) {
      const z3Lines: string[] = [];
      for (const pin of projection.zone3Survivors.activePins) {
        z3Lines.push(`[Pin ${pin.pinId}] ${pin.content}`);
      }
      for (const lesson of projection.zone3Survivors.activeLessons) {
        z3Lines.push(`[Lesson ${lesson.lessonId}] ${lesson.content}`);
      }
      for (const stub of projection.zone3Survivors.taskStubs) {
        z3Lines.push(
          `[Stub ${stub.stubId} (${stub.outcome})] ${stub.summaryLine}`,
        );
      }
      if (z3Lines.length > 0) {
        systemSections.push(
          `<cairn_survivors>\n${z3Lines.join("\n")}\n</cairn_survivors>`,
        );
      }
    }

    // Zone 4 working material + pending user input become ordered AI SDK messages.
    const messages: VercelAiMessage[] = [];
    for (const entry of projection.zone4WorkingMaterial) {
      if (entry.kind === "turn_group") {
        const g = entry.turnGroup;
        if (g.kind === "user_turn") {
          messages.push({
            role: "user",
            content: g.content.map((b) => b.text).join("\n"),
          });
        } else if (g.kind === "assistant_turn") {
          messages.push({
            role: "assistant",
            content: g.content.map((b) => b.text).join("\n"),
          });
        } else {
          const maskedByCallId = new Map(
            (entry.maskedToolOutputs ?? []).map((m) => [
              m.toolCallId,
              m.placeholder,
            ]),
          );
          const toolNameById = new Map<string, string>();
          const parts: (
            | { readonly type: "text"; readonly text: string }
            | {
                readonly type: "tool-call";
                readonly toolCallId: string;
                readonly toolName: string;
                readonly args: Record<string, unknown>;
              }
          )[] = [];
          for (const pre of g.assistantPreamble ?? []) {
            parts.push({ type: "text", text: pre.text });
          }
          for (const use of g.toolUses) {
            toolNameById.set(use.toolCallId, use.name);
            const args =
              typeof use.input === "object" &&
              use.input !== null &&
              !Array.isArray(use.input)
                ? { ...(use.input as Record<string, unknown>) }
                : { value: use.input };
            parts.push({
              type: "tool-call",
              toolCallId: use.toolCallId,
              toolName: use.name,
              args,
            });
          }
          messages.push({ role: "assistant", content: parts });
          messages.push({
            role: "tool",
            content: g.toolResults.map((res) => ({
              type: "tool-result",
              toolCallId: res.toolCallId,
              toolName: toolNameById.get(res.toolCallId) ?? "tool",
              result: maskedByCallId.get(res.toolCallId) ?? res.content,
              ...(res.isError !== undefined ? { isError: res.isError } : {}),
            })),
          });
        }
      } else if (entry.kind === "in_place_pin") {
        messages.push({
          role: "user",
          content: `[Authoritative Pin ${entry.pinId}] ${entry.content}`,
        });
      } else if (entry.kind === "compaction_summary") {
        messages.push({
          role: "user",
          content: `[Compacted working summary] ${entry.summaryText}`,
        });
      } else if (entry.kind === "restored_span") {
        messages.push({
          role: "user",
          content: `[Restored archive ${entry.archiveRef}]\n${entry.content}`,
        });
      } else if (entry.kind === "provisional_proposal") {
        messages.push({
          role: "user",
          content: `${entry.marker} (${entry.proposalKind} ${entry.proposalId}): ${entry.content}`,
        });
      } else if (entry.kind === "pending_input") {
        messages.push({
          role: "user",
          content: entry.content.map((b) => b.text).join("\n"),
        });
      }
    }

    return {
      system: systemSections.join("\n\n"),
      messages,
    };
  }

  validateWireRequest(wire: VercelAiSdkWireRequest): readonly string[] {
    const errors: string[] = [];
    if (wire.system.trim().length === 0) {
      errors.push("Vercel AI SDK system prompt must be non-empty.");
    }
    return errors;
  }
}

export interface VercelAiStepLike {
  readonly text?: string;
  readonly toolCalls?: readonly {
    readonly toolCallId: string;
    readonly toolName: string;
    /** AI SDK v4 tool call arguments. */
    readonly args?: Record<string, unknown>;
    /** AI SDK v5 tool call input. */
    readonly input?: unknown;
  }[];
  readonly toolResults?: readonly {
    readonly toolCallId: string;
    /** AI SDK v4 tool result payload. */
    readonly result?: unknown;
    /** AI SDK v5 tool output payload. */
    readonly output?: unknown;
    readonly isError?: boolean;
  }[];
}

export interface VercelAiUsageLike {
  readonly promptTokens?: number;
  readonly inputTokens?: number;
  readonly completionTokens?: number;
  readonly outputTokens?: number;
  readonly cachedInputTokens?: number;
}

export interface VercelAiGenerateResultLike {
  readonly text: string;
  readonly steps?: readonly VercelAiStepLike[];
  readonly usage?: VercelAiUsageLike;
}

export interface VercelAiStreamResultLike {
  readonly textStream: AsyncIterable<string>;
  readonly text: Promise<string>;
  readonly steps?: Promise<readonly VercelAiStepLike[]>;
  readonly usage?: Promise<VercelAiUsageLike>;
}

export interface VercelAiSdkCallParams {
  readonly model: unknown;
  readonly system: string;
  readonly messages: readonly VercelAiMessage[];
  readonly tools?: Record<string, unknown>;
  readonly maxSteps?: number;
  readonly stopWhen?: unknown;
}

export interface VercelAiSdkLike {
  generateText?(
    params: VercelAiSdkCallParams,
  ): Promise<VercelAiGenerateResultLike>;
  streamText?(params: VercelAiSdkCallParams): VercelAiStreamResultLike;
}

export interface RunVercelAiSdkTurnOptions {
  readonly sdk: VercelAiSdkLike;
  readonly model: unknown;
  readonly session: ContextSession<VercelAiSdkWireRequest>;
  readonly header: HarnessHeader;
  readonly userMessage: string;
  readonly tools?: Record<string, unknown>;
  readonly maxSteps?: number;
  readonly stopWhen?: unknown;
  readonly onTextDelta?: (delta: string) => void;
  readonly acknowledgeColdCache?: boolean;
}

function toUsageTelemetry(
  usage: VercelAiUsageLike | undefined,
): UsageTelemetry | undefined {
  if (usage === undefined) return undefined;
  const inputTokens = usage.inputTokens ?? usage.promptTokens ?? 0;
  const outputTokens = usage.outputTokens ?? usage.completionTokens ?? 0;
  return {
    inputTokens,
    outputTokens,
    ...(typeof usage.cachedInputTokens === "number" &&
    Number.isFinite(usage.cachedInputTokens)
      ? { cacheReadTokens: usage.cachedInputTokens }
      : {}),
  };
}

function stringifyToolResult(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined) return "";
  return JSON.stringify(value) ?? "";
}

export async function runVercelAiSdkTurn(
  options: RunVercelAiSdkTurnOptions,
): Promise<SdkTurnOutcome> {
  const {
    sdk,
    model,
    session,
    header,
    userMessage,
    tools,
    maxSteps,
    stopWhen,
    onTextDelta,
  } = options;

  const prep = await session.prepareRequest(
    header,
    [{ kind: "text", text: userMessage }],
    {
      ...(options.acknowledgeColdCache !== undefined
        ? { acknowledgeColdCache: options.acknowledgeColdCache }
        : {}),
    },
  );

  if (prep.status === "blocked") {
    return {
      status: "blocked",
      text: "",
      toolStepsExecuted: 0,
      blockReason: `${prep.reason.kind}: ${prep.reason.message}`,
    };
  }

  const callParams: VercelAiSdkCallParams = {
    model,
    system: prep.serialized.system,
    messages: prep.serialized.messages,
    ...(tools !== undefined ? { tools } : {}),
    ...(maxSteps !== undefined ? { maxSteps } : {}),
    ...(stopWhen !== undefined ? { stopWhen } : {}),
  };

  let finalText: string;
  let steps: readonly VercelAiStepLike[] = [];
  let usage: VercelAiUsageLike | undefined;

  if (onTextDelta !== undefined && sdk.streamText !== undefined) {
    const streamRes = sdk.streamText(callParams);
    for await (const delta of streamRes.textStream) {
      onTextDelta(delta);
    }
    finalText = await streamRes.text;
    steps = streamRes.steps !== undefined ? await streamRes.steps : [];
    usage = streamRes.usage !== undefined ? await streamRes.usage : undefined;
  } else if (sdk.generateText !== undefined) {
    const res = await sdk.generateText(callParams);
    finalText = res.text;
    steps = res.steps ?? [];
    usage = res.usage;
  } else {
    throw new Error(
      "VercelAiSdkLike must provide either generateText() or streamText().",
    );
  }

  let now = Date.now();
  await session.recordTurn({
    kind: "user_turn",
    turnId: asTurnId(`ai-u-${session.state.lastSeq + 1}`),
    content: [{ kind: "text", text: userMessage }],
    timestamp: now,
  });

  // Collect tool-calling steps (supporting both AI SDK v4 args/result and v5 input/output).
  const pairedToolStepIndices: number[] = [];
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    const calls = step?.toolCalls ?? [];
    const results = step?.toolResults ?? [];
    if (calls.length > 0 && calls.length === results.length) {
      pairedToolStepIndices.push(i);
    }
  }

  const lastStepIndex = steps.length - 1;
  const lastStepIsToolStep =
    pairedToolStepIndices.length > 0 &&
    pairedToolStepIndices[pairedToolStepIndices.length - 1] === lastStepIndex;
  const lastStepText = steps[lastStepIndex]?.text;
  const finalTextAlreadyInLastToolStep =
    lastStepIsToolStep &&
    lastStepText !== undefined &&
    lastStepText.trim().length > 0 &&
    lastStepText === finalText;
  const shouldRecordTrailingAssistant =
    finalText.trim().length > 0 && !finalTextAlreadyInLastToolStep;

  const usageTelemetry = toUsageTelemetry(usage);

  // Record any tool-calling steps captured by AI SDK as validated atomic tool_exchange groups.
  let toolStepsExecuted = 0;
  for (let idxPos = 0; idxPos < pairedToolStepIndices.length; idxPos += 1) {
    const stepIdx = pairedToolStepIndices[idxPos];
    const step = stepIdx !== undefined ? steps[stepIdx] : undefined;
    if (step === undefined) continue;
    const calls = step.toolCalls ?? [];
    const results = step.toolResults ?? [];
    now += 1;
    const toolUses: ToolUseBlock[] = calls.map((c) => ({
      kind: "tool_use",
      toolCallId: asToolCallId(c.toolCallId),
      name: c.toolName,
      input: c.input ?? c.args ?? {},
    }));
    const toolResults: ToolResultBlock[] = results.map((r) => ({
      kind: "tool_result",
      toolCallId: asToolCallId(r.toolCallId),
      content: stringifyToolResult(
        r.output !== undefined ? r.output : r.result,
      ),
      ...(r.isError !== undefined ? { isError: r.isError } : {}),
    }));
    const toolTurn = {
      kind: "tool_exchange" as const,
      turnId: asTurnId(`ai-tool-${session.state.lastSeq + 1}`),
      ...(step.text !== undefined && step.text.trim().length > 0
        ? { assistantPreamble: [{ kind: "text" as const, text: step.text }] }
        : {}),
      toolUses,
      toolResults,
      timestamp: now,
    };

    const isLastToolStep = idxPos === pairedToolStepIndices.length - 1;
    if (isLastToolStep && !shouldRecordTrailingAssistant) {
      await session.recordResponse(toolTurn, usageTelemetry);
    } else {
      await session.recordTurn(toolTurn);
    }
    toolStepsExecuted += 1;
  }

  if (shouldRecordTrailingAssistant) {
    await session.recordResponse(
      {
        kind: "assistant_turn",
        turnId: asTurnId(`ai-a-${session.state.lastSeq + 1}`),
        content: [{ kind: "text", text: finalText }],
        timestamp: now + 1,
      },
      usageTelemetry,
    );
  }

  return {
    status: "completed",
    text: finalText,
    toolStepsExecuted,
  };
}
