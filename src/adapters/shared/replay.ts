/**
 * Internal (not re-exported from any adapter entry point): the append-only rule under which
 * a wire adapter sends opaque reasoning back with a tool round (Anthropic thinking blocks,
 * OpenAI Responses reasoning items). A provider binds such reasoning to the exact history
 * before it, and cairn edits history (masking, compaction, Zones 2–3), so reasoning goes
 * back only for the rounds newer than the last edit:
 * - a round before the first difference from the previous request keeps exactly what it
 *   was sent with last time, so the previous request stays a byte prefix of this one;
 * - when nothing before the end of the previous request changed, the rounds after it
 *   (new since then) get theirs;
 * - a round at or after the first difference goes without. A changed head (model, system,
 *   tools) or no previous request (a fresh instance) is a difference before every item.
 */

/** The previous request a tracker compared against, keyed without replayed reasoning. */
interface PreviousRequest {
  readonly head: string;
  readonly keys: readonly string[];
  readonly replayed: ReadonlySet<number>;
}

/** What one request may replay; `commit` records what it actually sent. */
export interface ReplayPlan {
  /** True when the round whose message or item is at `index` may carry its reasoning. */
  mayReplay(index: number): boolean;
  /** Records the indices sent with reasoning, as the reference for the next request. */
  commit(replayed: ReadonlySet<number>): void;
}

/**
 * Per adapter instance: remembers only the previous request (its head, one key per
 * message or input item, and which indices went with reasoning), so memory stays about
 * one request's size. Use one adapter instance per session.
 */
export class AppendOnlyReplayTracker {
  private previous: PreviousRequest | undefined;

  /**
   * Plans a request whose head is `head` and whose messages or input items, without any
   * replayed reasoning or cache markers, are `keys`.
   */
  plan(head: string, keys: readonly string[]): ReplayPlan {
    const previous = this.previous;
    let firstDifference = 0;
    let appendOnly = false;
    if (previous !== undefined && previous.head === head) {
      const common = Math.min(previous.keys.length, keys.length);
      while (
        firstDifference < common &&
        previous.keys[firstDifference] === keys[firstDifference]
      ) {
        firstDifference += 1;
      }
      appendOnly = firstDifference === previous.keys.length;
    }
    // A strict prefix of the previous request (a rollback, or another session's shorter
    // history on a shared adapter) does not replace it: the longer request stays the
    // reference, so a round it sent without reasoning never counts as new afterwards.
    const strictPrefix =
      previous !== undefined &&
      previous.head === head &&
      firstDifference === keys.length &&
      keys.length < previous.keys.length;
    return {
      mayReplay: (index) =>
        index < firstDifference
          ? previous?.replayed.has(index) === true
          : appendOnly,
      commit: (replayed) => {
        if (!strictPrefix) {
          this.previous = { head, keys, replayed };
        }
      },
    };
  }
}
