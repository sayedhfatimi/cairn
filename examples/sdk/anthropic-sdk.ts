/**
 * Host integration example: `@sayedhfatimi/cairn` + official `@anthropic-ai/sdk`.
 *
 * Pass a real `new Anthropic()` client directly as `client` — the structural interfaces below
 * match `@anthropic-ai/sdk` so `@sayedhfatimi/cairn` stays zero-dependency while remaining
 * strictly typechecked.
 */

import {
  type AnthropicMessagesRequest,
  type AnthropicMessagesResponse,
  parseAnthropicResponse,
} from "../../src/adapters/anthropic/index.js";
import {
  asTurnId,
  type ContextSession,
  type HarnessHeader,
  type ToolResultBlock,
  type ToolUseBlock,
} from "../../src/core/index.js";

export interface AnthropicMessageStreamLike {
  on(event: "text", listener: (delta: string) => void): unknown;
  finalMessage(): Promise<AnthropicMessagesResponse>;
}

export interface AnthropicSdkClientLike {
  readonly messages: {
    create(
      params: AnthropicMessagesRequest,
    ): Promise<AnthropicMessagesResponse>;
    stream?(params: AnthropicMessagesRequest): AnthropicMessageStreamLike;
  };
}

export type SdkToolExecutor = (
  toolUse: ToolUseBlock,
) => Promise<string | { readonly content: string; readonly isError?: boolean }>;

export interface RunAnthropicSdkTurnOptions {
  readonly client: AnthropicSdkClientLike;
  readonly session: ContextSession<AnthropicMessagesRequest>;
  readonly header: HarnessHeader;
  readonly userMessage: string;
  readonly executeTool?: SdkToolExecutor;
  readonly onTextDelta?: (delta: string) => void;
  readonly maxToolSteps?: number;
  readonly acknowledgeColdCache?: boolean;
}

export interface SdkTurnOutcome {
  readonly status: "completed" | "blocked";
  readonly text: string;
  readonly toolStepsExecuted: number;
  readonly blockReason?: string;
}

export async function runAnthropicSdkTurn(
  options: RunAnthropicSdkTurnOptions,
): Promise<SdkTurnOutcome> {
  const { client, session, header, userMessage, executeTool, onTextDelta } =
    options;
  const maxToolSteps = options.maxToolSteps ?? 6;
  let toolStepsExecuted = 0;
  let userTurnRecorded = false;

  for (let step = 0; step <= maxToolSteps; step += 1) {
    const prep = await session.prepareRequest(
      header,
      userTurnRecorded ? undefined : [{ kind: "text", text: userMessage }],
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
        toolStepsExecuted,
        blockReason: `${prep.reason.kind}: ${prep.reason.message}`,
      };
    }

    let rawMessage: AnthropicMessagesResponse;
    if (onTextDelta !== undefined && client.messages.stream !== undefined) {
      const stream = client.messages.stream(prep.serialized);
      stream.on("text", onTextDelta);
      rawMessage = await stream.finalMessage();
    } else {
      rawMessage = await client.messages.create(prep.serialized);
    }

    const now = Date.now();
    if (!userTurnRecorded) {
      await session.recordTurn({
        kind: "user_turn",
        turnId: asTurnId(`ant-u-${session.state.lastSeq + 1}`),
        content: [{ kind: "text", text: userMessage }],
        timestamp: now,
      });
      userTurnRecorded = true;
    }

    const parsed = parseAnthropicResponse(rawMessage, {
      turnId: asTurnId(`ant-a-${session.state.lastSeq + 1}`),
      timestamp: now + 1,
    });

    if (parsed.toolUses.length > 0) {
      if (toolStepsExecuted >= maxToolSteps) {
        throw new Error(`Exceeded maxToolSteps (${maxToolSteps}).`);
      }
      if (executeTool === undefined) {
        throw new Error(
          `Model requested tool "${parsed.toolUses[0]?.name}" but no executeTool callback was provided.`,
        );
      }
      const results: ToolResultBlock[] = [];
      for (const use of parsed.toolUses) {
        const res = await executeTool(use);
        if (typeof res === "string") {
          results.push({
            kind: "tool_result",
            toolCallId: use.toolCallId,
            content: res,
          });
        } else {
          results.push({
            kind: "tool_result",
            toolCallId: use.toolCallId,
            content: res.content,
            ...(res.isError !== undefined ? { isError: res.isError } : {}),
          });
        }
      }
      await session.recordResponse(
        parsed.toToolExchange(results),
        parsed.usage ?? undefined,
      );
      toolStepsExecuted += 1;
      continue;
    }

    if (parsed.assistantTurn !== null) {
      await session.recordResponse(
        parsed.assistantTurn,
        parsed.usage ?? undefined,
      );
    }

    return {
      status: "completed",
      text: parsed.textBlocks.map((b) => b.text).join("\n"),
      toolStepsExecuted,
    };
  }

  throw new Error(`Exceeded maxToolSteps (${maxToolSteps}).`);
}
