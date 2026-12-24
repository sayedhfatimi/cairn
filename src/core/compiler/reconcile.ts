import type { TurnId } from "../domain/ids.js";
import type { CanonicalSessionState } from "../domain/state.js";
import type { AtomicTurnGroup, TextBlock } from "../domain/types.js";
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
 * per object and option combination (recorded turn groups in a session state are
 * immutable).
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
 *
 * `turnGroup` must not be mutated after it is passed in: its comparable form is cached
 * per object and option combination, like a recorded turn's.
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
 * How tolerant the comparison is. `drift` and `looseShape` default to `false`, the strict
 * comparison; `compacted` defaults to none.
 */
export interface ReconcileOptions {
  /**
   * Tolerate in-place rewrites by the host or other extensions: tool result content is
   * not compared (tool calls, call ids and `isError` still are), and in
   * `reconcileRecordedTurns` a recorded user turn and a candidate user turn whose text
   * differs are equivalent when the immediately next recorded turn, which must itself
   * have an index, is equivalent to the next compared candidate. A drift-folded pair
   * counts as matched: the recorded turn keeps its recorded text, and the candidate's
   * text is neither recorded nor reported. A divergence is still reported at the first
   * pair that is not equivalent under these rules, never earlier.
   */
  readonly drift?: boolean;
  /**
   * Compare turns recorded in another shape (for example from a host's stored
   * transcript): each text block list (`content`, `assistantPreamble`) is compared as one
   * block, its texts joined with `"\n"`, and tool uses' `providerMetadata` is ignored.
   */
  readonly looseShape?: boolean;
  /**
   * Turn ids a compaction replaced (`compactedTurnIds(state)`), which
   * `ContextSession.withdrawTurns` refuses. In `reconcileRecordedTurns`, such a turn is
   * never listed in `withdrawable`, and it is left out of the comparison when a turn
   * recorded after it has a message index at or below its own: the host reverted or
   * edited the history at or before it, so it is no longer in the host's list, and
   * comparing it would make every later reconcile diverge there again. A compacted turn
   * still in view is compared as usual. Ignored by `turnGroupsEquivalent`.
   */
  readonly compacted?: ReadonlySet<TurnId>;
}

/**
 * Every turn id a Stage-2 compaction (`CompactionRecorded`) replaced, in any task: the
 * turns `ContextSession.withdrawTurns` refuses. Pass it as `ReconcileOptions.compacted`.
 */
export function compactedTurnIds(
  state: CanonicalSessionState,
): ReadonlySet<TurnId> {
  const compacted = new Set<TurnId>();
  for (const compaction of state.compactions) {
    for (const turnId of compaction.replacedTurnIds) {
      compacted.add(turnId);
    }
  }
  return compacted;
}

/**
 * `recorded` without the compacted turns a later-recorded turn superseded (one with a
 * message index at or below the compacted turn's own; see `ReconcileOptions.compacted`).
 */
function withoutSupersededCompacted(
  recorded: readonly ReconcileRecordedTurn[],
  compacted: ReadonlySet<TurnId> | undefined,
): readonly ReconcileRecordedTurn[] {
  if (compacted === undefined || compacted.size === 0) {
    return recorded;
  }
  const kept: ReconcileRecordedTurn[] = [];
  let laterMinIndex = Number.POSITIVE_INFINITY;
  for (let i = recorded.length - 1; i >= 0; i -= 1) {
    const turn = recorded[i] as ReconcileRecordedTurn;
    const superseded =
      turn.msgIndex !== undefined &&
      compacted.has(turn.turnId) &&
      laterMinIndex <= turn.msgIndex;
    if (!superseded) {
      kept.push(turn);
    }
    if (turn.msgIndex !== undefined && turn.msgIndex < laterMinIndex) {
      laterMinIndex = turn.msgIndex;
    }
  }
  return kept.reverse();
}

/**
 * True when two turn groups carry the same content: structural equality over the whole
 * group (kind, text, tool uses with their input and `providerMetadata`, tool results)
 * ignoring `turnId` and `timestamp`. Compared as canonical JSON, so key order does not
 * matter and an `undefined` field equals an absent one. Three converter differences are
 * normalised away: `isError: false` equals an absent `isError`, an empty
 * `providerMetadata` an absent one, and an empty `assistantPreamble` an absent one.
 *
 * `options` (see `ReconcileOptions`): `looseShape` joins text blocks and ignores
 * `providerMetadata`; `drift` ignores tool result content. Prompt drift needs the next
 * pair, so on its own a user turn whose text differs is never equivalent here.
 *
 * The comparable form of each group is cached per object and per option combination,
 * for both arguments here and for recorded turns and candidates in
 * `reconcileRecordedTurns`, so a group must not be mutated after it is compared, under
 * any options.
 */
export function turnGroupsEquivalent(
  a: AtomicTurnGroup,
  b: AtomicTurnGroup,
  options?: ReconcileOptions,
): boolean {
  const cache = comparableTextCache(options);
  return (
    comparableText(a, options, cache) === comparableText(b, options, cache)
  );
}

/** One block whose text is the blocks' texts joined with "\n" (none stays none). */
function joinedText(blocks: readonly TextBlock[]): readonly TextBlock[] {
  return blocks.length > 1
    ? [{ kind: "text", text: blocks.map((block) => block.text).join("\n") }]
    : blocks;
}

/** `group` as compared: without `turnId` and `timestamp`, normalised per `options`. */
function comparisonShape(
  group: AtomicTurnGroup,
  options: ReconcileOptions | undefined,
): unknown {
  const loose = options?.looseShape === true;
  const drift = options?.drift === true;
  const { turnId: _turnId, timestamp: _timestamp, ...content } = group;
  if (content.kind !== "tool_exchange") {
    return loose
      ? { ...content, content: joinedText(content.content) }
      : content;
  }
  const { assistantPreamble, toolUses, toolResults, ...rest } = content;
  return {
    ...rest,
    ...(assistantPreamble !== undefined && assistantPreamble.length > 0
      ? {
          assistantPreamble: loose
            ? joinedText(assistantPreamble)
            : assistantPreamble,
        }
      : {}),
    toolUses: toolUses.map(({ providerMetadata, ...use }) =>
      !loose &&
      providerMetadata !== undefined &&
      Object.keys(providerMetadata).length > 0
        ? { ...use, providerMetadata }
        : use,
    ),
    toolResults: toolResults.map(({ isError, content: output, ...result }) => ({
      ...result,
      ...(drift ? {} : { content: output }),
      ...(isError === true ? { isError } : {}),
    })),
  };
}

/**
 * Comparable text of turn groups, one cache per option combination (index: `drift` + 2 *
 * `looseShape`), keyed by group object: a host reconciles the whole era on every hook,
 * and each group is serialised once per combination.
 */
const comparableTextCaches: readonly WeakMap<AtomicTurnGroup, string>[] = [
  new WeakMap(),
  new WeakMap(),
  new WeakMap(),
  new WeakMap(),
];

function comparableTextCache(
  options: ReconcileOptions | undefined,
): WeakMap<AtomicTurnGroup, string> {
  const index =
    (options?.drift === true ? 1 : 0) + (options?.looseShape === true ? 2 : 0);
  return comparableTextCaches[index] as WeakMap<AtomicTurnGroup, string>;
}

function comparableText(
  group: AtomicTurnGroup,
  options: ReconcileOptions | undefined,
  cache: WeakMap<AtomicTurnGroup, string>,
): string {
  let text = cache.get(group);
  if (text === undefined) {
    text = canonicalStringify(comparisonShape(group, options));
    cache.set(group, text);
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
 * Matches `candidates` against `recorded` in order, by content (`turnGroupsEquivalent`
 * with the same `options`). Message indices are never compared.
 *
 * - With `options.drift`, a pair is also equivalent when both are user turns whose text
 *   differs and the recorded turn has an index, and the immediately next recorded turn,
 *   which must itself have an index, is equivalent to the next compared candidate (a
 *   pending tail never counts): a prompt rewritten in place by the host or another
 *   extension. Such a drift-folded pair counts as matched: the recorded turn keeps its
 *   recorded text, and the candidate's text is neither recorded nor reported. A
 *   same-length revert-and-retype usually changes the prompt and what follows it, so it
 *   is not drift; but when the next turn is byte-identical (a reply such as "Done.") it
 *   is indistinguishable from drift and is folded. A rewritten last recorded user turn
 *   (nothing recorded after it yet) diverges once before drift can fold it. The
 *   divergence is the first pair that is not equivalent under these rules, never earlier.
 *   Without options the comparison is the strict one.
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
 *   still counted in `candidates`, so "record from `matched` on" stops before it. A
 *   revert whose new tail is such a call therefore reports `"shorter"` (or `"matched"`)
 *   until the result arrives, and diverges then.
 *
 * - With `options.compacted`, a compacted recorded turn that a later-recorded turn
 *   superseded (a message index at or below its own) is left out before comparing, and
 *   no compacted turn is ever listed in `withdrawable` (see `ReconcileOptions.compacted`).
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
  options?: ReconcileOptions,
): ReconcileResult {
  const compacted = options?.compacted;
  const compared = withoutSupersededCompacted(recorded, compacted);
  const withdrawableIds = (turns: readonly ReconcileRecordedTurn[]): TurnId[] =>
    indexedTurnIds(turns).filter((turnId) => compacted?.has(turnId) !== true);
  const cache = comparableTextCache(options);
  const same = (x: AtomicTurnGroup, y: AtomicTurnGroup): boolean =>
    comparableText(x, options, cache) === comparableText(y, options, cache);
  const last = candidates[candidates.length - 1];
  const pendingTail =
    last !== undefined && isUnansweredToolExchange(last.turnGroup);
  const candidateCount = pendingTail
    ? candidates.length - 1
    : candidates.length;
  /** A user prompt rewritten in place: the next pair still matches. */
  const isPromptDrift = (r: number, c: number): boolean => {
    const turn = compared[r];
    const next = compared[r + 1];
    const nextCandidate =
      c + 1 < candidateCount ? candidates[c + 1] : undefined;
    return (
      options?.drift === true &&
      turn?.msgIndex !== undefined &&
      turn.turnGroup.kind === "user_turn" &&
      candidates[c]?.turnGroup.kind === "user_turn" &&
      next?.msgIndex !== undefined &&
      nextCandidate !== undefined &&
      same(next.turnGroup, nextCandidate.turnGroup)
    );
  };
  let r = 0;
  let c = 0;
  while (r < compared.length && c < candidateCount) {
    const recordedTurn = compared[r] as ReconcileRecordedTurn;
    const candidate = candidates[c] as ReconcileCandidate;
    if (
      same(recordedTurn.turnGroup, candidate.turnGroup) ||
      isPromptDrift(r, c)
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
      withdrawable: withdrawableIds(compared.slice(r)),
      pendingTail,
    };
  }
  return {
    outcome:
      indexedTurnIds(compared.slice(r)).length > 0 ? "shorter" : "matched",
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
