import type { TurnId } from "../domain/ids.js";
import type { AtomicTurnGroup } from "../domain/types.js";
import { canonicalStringify } from "./canonical-json.js";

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
 *   `matched` on (if any) are new and may be recorded, except a last candidate that is
 *   an unanswered tool call (see `reconcileRecordedTurns`), which is not recorded yet.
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
  a: AtomicTurnGroup,
  b: AtomicTurnGroup,
): boolean {
  return comparableText(a) === comparableText(b);
}

/** Canonical JSON of `group` without `turnId` and `timestamp`. */
function comparableText(group: AtomicTurnGroup): string {
  const { turnId: _turnId, timestamp: _timestamp, ...content } = group;
  return canonicalStringify(content);
}

/** A tool exchange with a tool use that has no tool result yet. */
function isUnansweredToolExchange(group: AtomicTurnGroup): boolean {
  if (group.kind !== "tool_exchange") {
    return false;
  }
  const answered = new Set(group.toolResults.map((r) => r.toolCallId));
  return group.toolUses.some((use) => !answered.has(use.toolCallId));
}

/**
 * Matches `candidates` against `recorded` pairwise, in order, by content
 * (`turnGroupsEquivalent`): the i-th compared recorded turn against the i-th candidate.
 * Message indices are never compared.
 *
 * - Recorded turns without a `msgIndex` are skipped: not compared, never withdrawable.
 * - A last candidate that is a tool exchange with an unanswered tool use (a tool call
 *   whose result has not arrived) is "not yet recorded": it is left out of the
 *   comparison, so it is never a divergence (an earlier unanswered exchange is compared
 *   as usual). The caller must not record it either: it is still counted in
 *   `candidates`, so "record from `matched` on" stops before it. A revert whose new tail
 *   is such a call therefore reports `"shorter"` (or `"matched"`) until the result
 *   arrives, and diverges then.
 *
 * Outcomes (see `ReconcileOutcome`): the first mismatching position gives `"diverged"`
 * (`matched` = `divergedAt` = that position, `withdrawable` = the compared recorded ids
 * from it on); otherwise `"shorter"` when compared recorded turns are left over
 * (`matched` = the compared candidate count), else `"matched"` (`matched` = the compared
 * recorded count). Where recording resumes is the caller's: the end of the host span of
 * candidate `matched - 1`, not its `msgIndex + 1`.
 */
export function reconcileRecordedTurns(
  recorded: readonly ReconcileRecordedTurn[],
  candidates: readonly ReconcileCandidate[],
): ReconcileResult {
  const compared = recorded.filter((turn) => turn.msgIndex !== undefined);
  const last = candidates[candidates.length - 1];
  const candidateCount =
    last !== undefined && isUnansweredToolExchange(last.turnGroup)
      ? candidates.length - 1
      : candidates.length;
  const pairs = Math.min(compared.length, candidateCount);
  for (let i = 0; i < pairs; i += 1) {
    const recordedTurn = compared[i] as ReconcileRecordedTurn;
    const candidate = candidates[i] as ReconcileCandidate;
    if (!turnGroupsEquivalent(recordedTurn.turnGroup, candidate.turnGroup)) {
      return {
        outcome: "diverged",
        matched: i,
        divergedAt: i,
        withdrawable: compared.slice(i).map((turn) => turn.turnId),
      };
    }
  }
  return {
    outcome: compared.length > candidateCount ? "shorter" : "matched",
    matched: pairs,
    divergedAt: null,
    withdrawable: [],
  };
}
