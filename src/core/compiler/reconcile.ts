import type { TurnId } from "../domain/ids.js";
import type { AtomicTurnGroup } from "../domain/types.js";

// Host-history reconciliation: compares the turns a host already recorded with the turns
// it converts from its current message list, so recording can resume after the last
// matching turn instead of trusting a message count.

/**
 * A recorded turn of the host's comparison set, in recording order.
 *
 * `msgIndex` is the host message index the host parsed from the turn's id. It is a hint
 * only and never compared: indices are not 1:1 with turns, and equal content under a
 * different index still matches. A turn without one (an id the host cannot parse, such as
 * a synthetic close turn) is not part of the comparison and is skipped.
 */
export interface ReconcileRecordedTurn {
  readonly turnId: TurnId;
  readonly turnGroup: AtomicTurnGroup;
  readonly msgIndex?: number;
}

/**
 * A turn the host converted from its current message list, in list order.
 *
 * `msgIndex` is the host message index the turn starts at; a hint carried for the
 * caller, never compared. Any other field the host needs (for example the end of the
 * turn's span in its list, which is where recording resumes after a matched turn) may
 * ride along and is ignored here.
 */
export interface ReconcileCandidate {
  readonly turnGroup: AtomicTurnGroup;
  readonly msgIndex?: number;
}

/**
 * How the candidates relate to the recorded turns:
 * - `"matched"`: every compared recorded turn matched, in order; candidates from
 *   `matched` on (if any) are new and may be recorded.
 * - `"shorter"`: every candidate matched and recorded turns are left over. Nothing new
 *   to record; the host does nothing (a cleared revert matches again later).
 * - `"diverged"`: the candidate at `divergedAt` differs from the recorded turn at the
 *   same position.
 */
export type ReconcileOutcome = "matched" | "shorter" | "diverged";

export interface ReconcileResult {
  readonly outcome: ReconcileOutcome;
  /** Leading pairs that match (the candidates before this position are recorded). */
  readonly matched: number;
  /** Candidate position of the first mismatch; `null` unless `outcome` is `"diverged"`. */
  readonly divergedAt: number | null;
  /**
   * Compared recorded turn ids from the divergence on, in recording order; empty unless
   * `outcome` is `"diverged"`. They may span closed tasks: the caller withdraws only the
   * active task's (`ContextSession.withdrawTurns`).
   */
  readonly withdrawable: readonly TurnId[];
}

/**
 * True when two turn groups carry the same content: structural equality over the whole
 * group (kind, text, tool uses with their input and `providerMetadata`, tool results)
 * ignoring `turnId` and `timestamp`. Compared as canonical JSON, so key order does not
 * matter and an `undefined` field equals an absent one.
 */
export function turnGroupsEquivalent(
  _a: AtomicTurnGroup,
  _b: AtomicTurnGroup,
): boolean {
  throw new Error("turnGroupsEquivalent is not implemented yet.");
}

/**
 * Matches `candidates` against `recorded` in order, by content (`turnGroupsEquivalent`).
 * See `ReconcileResult` and `ReconcileOutcome`.
 */
export function reconcileRecordedTurns(
  _recorded: readonly ReconcileRecordedTurn[],
  _candidates: readonly ReconcileCandidate[],
): ReconcileResult {
  throw new Error("reconcileRecordedTurns is not implemented yet.");
}
