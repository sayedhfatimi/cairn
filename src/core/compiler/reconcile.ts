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
 * a synthetic close turn) is compared opportunistically: when it is equivalent to the
 * current candidate both are consumed (a match); otherwise only the recorded turn is
 * skipped. It is never withdrawable either way.
 *
 * Callers leave withdrawn turns out of `recorded`: a withdrawn id in `withdrawable` would
 * make `ContextSession.withdrawTurns` reject the whole call.
 *
 * `turnGroup` must not be mutated after it is passed in: its comparable form is cached
 * per object (recorded turn groups in a session state are immutable).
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
 * - `"matched"`: every indexed recorded turn matched, in order; candidates from
 *   `matched` on (if any) are new and may be recorded, except a last candidate that is
 *   an unanswered tool call (see `reconcileRecordedTurns`), which is not recorded yet.
 * - `"shorter"`: every candidate matched and indexed recorded turns are left over. Nothing new
 *   to record; the host does nothing (a cleared revert matches again later).
 * - `"diverged"`: the candidate at `divergedAt` differs from the indexed recorded turn
 *   it is paired with.
 */
export type ReconcileOutcome = "matched" | "shorter" | "diverged";

export interface ReconcileResult {
  readonly outcome: ReconcileOutcome;
  /** Leading candidates that matched (the candidates before this position are recorded). */
  readonly matched: number;
  /** Candidate position of the first mismatch; `null` unless `outcome` is `"diverged"`. */
  readonly divergedAt: number | null;
  /**
   * Indexed recorded turn ids from the divergence on, in recording order; empty unless
   * `outcome` is `"diverged"`. They may span closed tasks: the caller withdraws only the
   * active task's (`ContextSession.withdrawTurns`).
   */
  readonly withdrawable: readonly TurnId[];
  /**
   * True when the last candidate is a tool exchange with an unanswered tool use (a tool
   * call whose result has not arrived) and was therefore left out of the comparison. The
   * caller must not record it yet.
   */
  readonly pendingTail: boolean;
}

/**
 * True when two turn groups carry the same content: structural equality over the whole
 * group (kind, text, tool uses with their input and `providerMetadata`, tool results)
 * ignoring `turnId` and `timestamp`. Compared as canonical JSON, so key order does not
 * matter and an `undefined` field equals an absent one. Three converter differences are
 * normalised away: `isError: false` equals an absent `isError`, an empty
 * `providerMetadata` an absent one, and an empty `assistantPreamble` an absent one.
 */
export function turnGroupsEquivalent(
  a: AtomicTurnGroup,
  b: AtomicTurnGroup,
): boolean {
  return comparableText(a) === comparableText(b);
}

/** Canonical JSON of `group` without `turnId` and `timestamp`, normalised. */
function comparableText(group: AtomicTurnGroup): string {
  const { turnId: _turnId, timestamp: _timestamp, ...content } = group;
  if (content.kind !== "tool_exchange") {
    return canonicalStringify(content);
  }
  const { assistantPreamble, toolUses, toolResults, ...rest } = content;
  return canonicalStringify({
    ...rest,
    ...(assistantPreamble !== undefined && assistantPreamble.length > 0
      ? { assistantPreamble }
      : {}),
    toolUses: toolUses.map(({ providerMetadata, ...use }) =>
      providerMetadata !== undefined && Object.keys(providerMetadata).length > 0
        ? { ...use, providerMetadata }
        : use,
    ),
    toolResults: toolResults.map(({ isError, ...result }) =>
      isError === true ? { ...result, isError } : result,
    ),
  });
}

/**
 * Comparable text of recorded turn groups, cached per object: a host reconciles the whole
 * era on every hook, and recorded groups never change.
 */
const recordedComparableText = new WeakMap<AtomicTurnGroup, string>();

function cachedComparableText(group: AtomicTurnGroup): string {
  let text = recordedComparableText.get(group);
  if (text === undefined) {
    text = comparableText(group);
    recordedComparableText.set(group, text);
  }
  return text;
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
 * Matches `candidates` against `recorded` in order, by content (`turnGroupsEquivalent`).
 * Message indices are never compared.
 *
 * - Each candidate is paired with the next recorded turn. A recorded turn without a
 *   `msgIndex` that is not equivalent to the candidate is skipped (the candidate is then
 *   paired with the following recorded turn); when it is equivalent, both are consumed as
 *   a match. Such a turn is never withdrawable. When it and a later indexed recorded
 *   turn both equal the same candidate (an old log holding a duplicated close reply),
 *   the no-index turn wins and the indexed duplicate shows up as a divergence.
 * - A last candidate that is a tool exchange with an unanswered tool use (a tool call
 *   whose result has not arrived) is "not yet recorded": it is left out of the
 *   comparison, so it is never a divergence (an earlier unanswered exchange is compared
 *   as usual), and `pendingTail` is true. The caller must not record it either: it is
 *   still counted in `candidates`, so "record from `matched` on" stops before it. A revert whose new tail
 *   is such a call therefore reports `"shorter"` (or `"matched"`) until the result
 *   arrives, and diverges then.
 *
 * Outcomes (see `ReconcileOutcome`): an indexed recorded turn that differs from its
 * candidate gives `"diverged"` (`matched` = `divergedAt` = that candidate's position,
 * `withdrawable` = the indexed recorded ids from that turn on); otherwise `"shorter"`
 * when indexed recorded turns are left over after the last compared candidate, else
 * `"matched"`. `matched` counts the candidates consumed. Where recording resumes is the
 * caller's: the end of the host span of candidate `matched - 1`, not its `msgIndex + 1`.
 */
export function reconcileRecordedTurns(
  recorded: readonly ReconcileRecordedTurn[],
  candidates: readonly ReconcileCandidate[],
): ReconcileResult {
  const last = candidates[candidates.length - 1];
  const pendingTail =
    last !== undefined && isUnansweredToolExchange(last.turnGroup);
  const candidateCount = pendingTail
    ? candidates.length - 1
    : candidates.length;
  let r = 0;
  let c = 0;
  while (r < recorded.length && c < candidateCount) {
    const recordedTurn = recorded[r] as ReconcileRecordedTurn;
    const candidate = candidates[c] as ReconcileCandidate;
    if (
      cachedComparableText(recordedTurn.turnGroup) ===
      comparableText(candidate.turnGroup)
    ) {
      r += 1;
      c += 1;
      continue;
    }
    if (recordedTurn.msgIndex === undefined) {
      r += 1;
      continue;
    }
    return {
      outcome: "diverged",
      matched: c,
      divergedAt: c,
      withdrawable: indexedTurnIds(recorded.slice(r)),
      pendingTail,
    };
  }
  return {
    outcome:
      indexedTurnIds(recorded.slice(r)).length > 0 ? "shorter" : "matched",
    matched: c,
    divergedAt: null,
    withdrawable: [],
    pendingTail,
  };
}

function indexedTurnIds(turns: readonly ReconcileRecordedTurn[]): TurnId[] {
  return turns
    .filter((turn) => turn.msgIndex !== undefined)
    .map((turn) => turn.turnId);
}
