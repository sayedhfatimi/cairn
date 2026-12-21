import { InvariantViolationError } from "./errors.js";

declare const BrandSymbol: unique symbol;

export type Branded<T, TBrand extends string> = T & {
  readonly [BrandSymbol]: TBrand;
};

export type SessionId = Branded<string, "SessionId">;
export type TaskId = Branded<string, "TaskId">;
export type TurnId = Branded<string, "TurnId">;
export type ToolCallId = Branded<string, "ToolCallId">;
export type PinId = Branded<string, "PinId">;
export type LessonId = Branded<string, "LessonId">;
export type ProposalId = Branded<string, "ProposalId">;
export type StubId = Branded<string, "StubId">;
export type EventId = Branded<string, "EventId">;
export type BatchId = Branded<string, "BatchId">;
export type CompactionId = Branded<string, "CompactionId">;
export type RestoreId = Branded<string, "RestoreId">;
export type ConsolidationId = Branded<string, "ConsolidationId">;
export type IngestId = Branded<string, "IngestId">;
export type RequestId = Branded<string, "RequestId">;
export type ArchiveRef = Branded<string, "ArchiveRef">;

function parseIdSegment(value: string, label: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new InvariantViolationError(`${label} must be a non-empty string.`);
  }
  if (trimmed.includes("/")) {
    throw new InvariantViolationError(
      `${label} must not contain '/' characters: "${value}".`,
    );
  }
  return trimmed;
}

/**
 * Sanitizes a host-supplied id into a valid id segment: trims it, replaces every `/`
 * (reserved by the `cairn://` ArchiveRef grammar) with `_`, and returns `fallback` when
 * nothing is left. The inverse half of the segment rule `parseIdSegment` enforces.
 */
export function sanitizeIdSegment(raw: string, fallback = "id"): string {
  const cleaned = raw.trim().replaceAll("/", "_");
  return cleaned.length > 0 ? cleaned : fallback;
}

export function asSessionId(value: string): SessionId {
  return parseIdSegment(value, "SessionId") as SessionId;
}

export function asTaskId(value: string): TaskId {
  return parseIdSegment(value, "TaskId") as TaskId;
}

export function asTurnId(value: string): TurnId {
  return parseIdSegment(value, "TurnId") as TurnId;
}

export function asToolCallId(value: string): ToolCallId {
  return parseIdSegment(value, "ToolCallId") as ToolCallId;
}

export function asPinId(value: string): PinId {
  return parseIdSegment(value, "PinId") as PinId;
}

export function asLessonId(value: string): LessonId {
  return parseIdSegment(value, "LessonId") as LessonId;
}

export function asProposalId(value: string): ProposalId {
  return parseIdSegment(value, "ProposalId") as ProposalId;
}

export function asStubId(value: string): StubId {
  return parseIdSegment(value, "StubId") as StubId;
}

export function asEventId(value: string): EventId {
  return parseIdSegment(value, "EventId") as EventId;
}

export function asBatchId(value: string): BatchId {
  return parseIdSegment(value, "BatchId") as BatchId;
}

export function asCompactionId(value: string): CompactionId {
  return parseIdSegment(value, "CompactionId") as CompactionId;
}

export function asRestoreId(value: string): RestoreId {
  return parseIdSegment(value, "RestoreId") as RestoreId;
}

export function asConsolidationId(value: string): ConsolidationId {
  return parseIdSegment(value, "ConsolidationId") as ConsolidationId;
}

export function asIngestId(value: string): IngestId {
  return parseIdSegment(value, "IngestId") as IngestId;
}

export function asRequestId(value: string): RequestId {
  return parseIdSegment(value, "RequestId") as RequestId;
}

const ARCHIVE_PREFIX = "cairn://";

export interface ParsedArchiveRef {
  readonly sessionId: SessionId;
  readonly taskId: TaskId;
  readonly turnId?: TurnId;
  readonly toolCallId?: ToolCallId;
}

export function makeArchiveRef(
  sessionId: SessionId,
  taskId: TaskId,
  turnId?: TurnId,
  toolCallId?: ToolCallId,
): ArchiveRef {
  const parts: string[] = [
    parseIdSegment(sessionId, "SessionId"),
    parseIdSegment(taskId, "TaskId"),
  ];
  if (turnId !== undefined) {
    parts.push(parseIdSegment(turnId, "TurnId"));
    if (toolCallId !== undefined) {
      parts.push(parseIdSegment(toolCallId, "ToolCallId"));
    }
  } else if (toolCallId !== undefined) {
    throw new InvariantViolationError(
      "ArchiveRef cannot include a toolCallId without a turnId.",
    );
  }
  return `${ARCHIVE_PREFIX}${parts.join("/")}` as ArchiveRef;
}

export function parseArchiveRef(ref: ArchiveRef): ParsedArchiveRef {
  if (typeof ref !== "string" || !ref.startsWith(ARCHIVE_PREFIX)) {
    throw new InvariantViolationError(
      `Malformed ArchiveRef (must start with "${ARCHIVE_PREFIX}"): "${String(ref)}".`,
    );
  }
  const rest = ref.slice(ARCHIVE_PREFIX.length);
  const parts = rest.split("/");
  if (parts.length < 2 || parts.length > 4) {
    throw new InvariantViolationError(
      `Malformed ArchiveRef (expected 2 to 4 segments): "${ref}".`,
    );
  }
  const [rawSession, rawTask, rawTurn, rawToolCall] = parts;
  if (rawSession === undefined || rawTask === undefined) {
    throw new InvariantViolationError(`Malformed ArchiveRef: "${ref}".`);
  }
  const sessionId = asSessionId(rawSession);
  const taskId = asTaskId(rawTask);

  if (rawTurn !== undefined && rawToolCall !== undefined) {
    return {
      sessionId,
      taskId,
      turnId: asTurnId(rawTurn),
      toolCallId: asToolCallId(rawToolCall),
    };
  }
  if (rawTurn !== undefined) {
    return {
      sessionId,
      taskId,
      turnId: asTurnId(rawTurn),
    };
  }
  return { sessionId, taskId };
}
