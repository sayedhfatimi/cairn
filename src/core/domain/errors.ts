import type { LessonId, SessionId } from "./ids.js";

export class CairnError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = new.target.name;
    this.code = code;
  }
}

export class InvariantViolationError extends CairnError {
  constructor(message: string) {
    super("INVARIANT_VIOLATION", message);
  }
}

export class EventSequenceError extends CairnError {
  readonly expectedSeq: number;
  readonly receivedSeq: number;

  constructor(expectedSeq: number, receivedSeq: number, message?: string) {
    super(
      "EVENT_SEQUENCE_ERROR",
      message ??
        `Expected event sequence ${expectedSeq}, received ${receivedSeq}.`,
    );
    this.expectedSeq = expectedSeq;
    this.receivedSeq = receivedSeq;
  }
}

export class LessonCapExceededError extends CairnError {
  readonly currentTokens: number;
  readonly attemptedTokens: number;
  readonly capTokens: number;
  readonly activeLessonIds: readonly LessonId[];

  constructor(params: {
    readonly currentTokens: number;
    readonly attemptedTokens: number;
    readonly capTokens: number;
    readonly activeLessonIds: readonly LessonId[];
  }) {
    super(
      "LESSON_CAP_EXCEEDED",
      `Lesson cap exceeded: ${params.attemptedTokens} tokens > cap ${params.capTokens} (currently ${params.currentTokens} across ${params.activeLessonIds.length} active lessons). Specify replacements or merge before adding.`,
    );
    this.currentTokens = params.currentTokens;
    this.attemptedTokens = params.attemptedTokens;
    this.capTokens = params.capTokens;
    this.activeLessonIds = params.activeLessonIds;
  }
}

export class ConcurrencyConflictError extends CairnError {
  readonly sessionId: SessionId;
  readonly expectedSeq: number;
  readonly actualSeq: number;

  constructor(sessionId: SessionId, expectedSeq: number, actualSeq: number) {
    super(
      "CONCURRENCY_CONFLICT",
      `Session ${sessionId} sequence conflict: expected ${expectedSeq}, actual ${actualSeq}.`,
    );
    this.sessionId = sessionId;
    this.expectedSeq = expectedSeq;
    this.actualSeq = actualSeq;
  }
}
