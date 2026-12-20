/**
 * Host integration example: `@sayedhfatimi/cairn` + official `openai` SDK (Responses API).
 *
 * Pass a real `new OpenAI()` client directly as `client` — supports both standard
 * `client.responses.create(wire)` and streaming `client.responses.create({ ...wire, stream: true })`.
 */

import {
  type OpenAIResponsesRequest,
  type OpenAIResponsesResponse,
  parseOpenAIResponsesResponse,
} from "../../src/adapters/openai/index.js";
import {
  asTurnId,
  type ContextSession,
  type HarnessHeader,
  type ToolResultBlock,
} from "../../src/core/index.js";
import type { SdkToolExecutor, SdkTurnOutcome } from "./anthropic-sdk.js";

export interface OpenAIResponseStreamEventLike {
  readonly type: string;
  readonly delta?: string;
  readonly message?: string;
  readonly response?: OpenAIResponsesResponse & {
    readonly error?: { readonly message?: string } | null;
  };
}

export interface OpenAISdkClientLike {
  readonly responses: {
    create(
      params: OpenAIResponsesRequest & { readonly stream?: false },
    ): Promise<OpenAIResponsesResponse>;
    create(
      params: OpenAIResponsesRequest & { readonly stream: true },
    ): Promise<AsyncIterable<OpenAIResponseStreamEventLike>>;
  };
}

export interface RunOpenAISdkTurnOptions {
  readonly client: OpenAISdkClientLike;
  readonly session: ContextSession<OpenAIResponsesRequest>;
  readonly header: HarnessHeader;
  readonly userMessage: string;
  readonly executeTool?: SdkToolExecutor;
  readonly onTextDelta?: (delta: string) => void;
  readonly stream?: boolean;
  readonly maxToolSteps?: number;
  readonly acknowledgeColdCache?: boolean;
}

export async function runOpenAISdkTurn(
  options: RunOpenAISdkTurnOptions,
): Promise<SdkTurnOutcome> {
  const { client, session, header, userMessage, executeTool, onTextDelta } =
    options;
  const maxToolSteps = options.maxToolSteps ?? 6;
  const useStream = options.stream ?? onTextDelta !== undefined;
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

    let rawResponse: OpenAIResponsesResponse | undefined;
    if (useStream) {
      const events = await client.responses.create({
        ...prep.serialized,
        stream: true,
      });
      let streamedText = "";
      for await (const ev of events) {
        if (
          ev.type === "response.output_text.delta" &&
          typeof ev.delta === "string"
        ) {
          streamedText += ev.delta;
          onTextDelta?.(ev.delta);
        } else if (ev.type === "response.failed" || ev.type === "error") {
          const reason =
            ev.response?.error?.message ??
            ev.message ??
            "OpenAI Responses stream failed.";
          throw new Error(reason);
        } else if (
          (ev.type === "response.completed" ||
            ev.type === "response.incomplete") &&
          ev.response !== undefined
        ) {
          rawResponse = ev.response;
        }
      }
      rawResponse ??= { output_text: streamedText };
    } else {
      rawResponse = await client.responses.create({
        ...prep.serialized,
        stream: false,
      });
    }

    const now = Date.now();
    if (!userTurnRecorded) {
      await session.recordTurn({
        kind: "user_turn",
        turnId: asTurnId(`oai-u-${session.state.lastSeq + 1}`),
        content: [{ kind: "text", text: userMessage }],
        timestamp: now,
      });
      userTurnRecorded = true;
    }

    const parsed = parseOpenAIResponsesResponse(rawResponse, {
      turnId: asTurnId(`oai-a-${session.state.lastSeq + 1}`),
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
