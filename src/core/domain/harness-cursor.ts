/**
 * Fields every host harness cursor shares (persisted per host session by the plugins,
 * e.g. OpenCode `cairn:cursor:*` storage records and Pi `cairn:cursor` entries).
 * Hosts extend it with their own fields; each host keeps its own cursor object literal
 * so persisted key order and presence stay host-defined.
 */
export interface HarnessCursorBase {
  /** Index in the host's message list where the current active task begins. */
  readonly activeTaskStartIndex: number;
  /** Host messages already ingested into cairn's canonical event log. */
  readonly syncedMessageCount: number;
  /** Last observed host message count. */
  readonly lastObservedMessageCount: number;
  /** Advance `activeTaskStartIndex` on the next context hook (close ran between turns). */
  readonly pendingBoundaryAdvance?: boolean;
  /** Acknowledge a cold-cache confirmation once on the next request. */
  readonly acknowledgeNextColdCache?: boolean;
  /** Last observed model id (`provider/model`). */
  readonly lastModelId?: string;
  /** Active taskId for which a once-per-task Zone 4 pressure nudge was anchored. */
  readonly nudgedTaskId?: string;
  /** Absolute host message index where the deterministic Zone 4 pressure nudge is anchored. */
  readonly nudgedMsgIndex?: number;
  /** Exact deterministic Zone 4 pressure nudge text re-applied at `nudgedMsgIndex`. */
  readonly nudgedMessage?: string;
  /**
   * Version of the host-message converter that wrote the recorded turns. Absent means the
   * host's original converter. When it differs from the running converter, the host
   * adopts the recorded turns as they are (no withdrawal) and writes the new version.
   */
  readonly converterVersion?: number;
}

export function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

export function readNonNegativeInt(value: unknown, fallback: number): number {
  return isNonNegativeInt(value) ? value : fallback;
}

/** True when a stored cursor carries a complete, well-formed Zone 4 nudge anchor. */
export function hasValidNudgeAnchor(
  record: Partial<HarnessCursorBase>,
): boolean {
  return (
    typeof record.nudgedTaskId === "string" &&
    record.nudgedTaskId.trim().length > 0 &&
    typeof record.nudgedMsgIndex === "number" &&
    Number.isInteger(record.nudgedMsgIndex) &&
    record.nudgedMsgIndex >= 0 &&
    typeof record.nudgedMessage === "string" &&
    record.nudgedMessage.trim().length > 0
  );
}
