import { describe, expect, test } from "bun:test";
import {
  collectCompilationCountTexts,
  collectStage1CountTexts,
} from "../../src/core/compiler/count-texts.js";
import {
  type CanonicalSessionState,
  compileProjection,
  createInitialState,
  foldAll,
  type HarnessHeader,
  planStage1MaskBatch,
} from "../../src/core/index.js";
import { createSequentialIdGenerator } from "../../src/core/ports/runtime.js";
import { runIdSequenceScript } from "./__fixtures__/id-sequence-script.js";

/**
 * Drift guard for the token-priming enumerations (CMP-03): at every point of the fixed
 * id-sequence script, each text the synchronous compiler or Stage-1 planner counts must be
 * one the matching enumeration primes (otherwise `ContextSession` throws a TokenCache miss).
 */
const HEADER: HarnessHeader = { systemPrompt: "You are a coding agent." };
const PENDING = [{ kind: "text" as const, text: "next" }];
const estimate = (text: string): number =>
  Math.max(1, Math.ceil(text.length / 4));
const classifier = (turn: {
  readonly content: readonly { readonly text: string }[];
}) =>
  turn.content.some((b) => b.text.startsWith("<subagent>"))
    ? { label: "subagent result" }
    : false;

async function everyState(): Promise<CanonicalSessionState[]> {
  const { events } = await runIdSequenceScript();
  const states: CanonicalSessionState[] = [];
  for (let i = 1; i <= events.length; i += 1) {
    states.push(foldAll(events.slice(0, i), createInitialState()));
  }
  return states;
}

describe("token-priming enumerations cover what the compiler counts", () => {
  test("compileProjection counts only primed texts", async () => {
    for (const state of await everyState()) {
      const primed = new Set(
        collectCompilationCountTexts(state, HEADER, PENDING),
      );
      const counted: string[] = [];
      compileProjection({
        state,
        harnessHeader: HEADER,
        pendingInput: PENDING,
        capabilities: {
          maxContextWindow: 1_000_000,
          cacheTTLMs: 300_000,
          supportsExplicitCacheBreakpoints: true,
        },
        modelId: "m",
        now: 2_000,
        countTokens: (t) => {
          counted.push(t);
          return estimate(t);
        },
      });
      for (const text of counted) {
        expect(primed.has(text)).toBe(true);
      }
    }
  });

  test("planStage1MaskBatch counts only primed texts", async () => {
    let checkedStates = 0;
    for (const state of await everyState()) {
      const counts = collectStage1CountTexts(state, classifier);
      if (counts === null) continue;
      checkedStates += 1;
      const primed = new Set(counts.rawTexts);
      for (const text of counts.placeholderTexts(estimate)) primed.add(text);
      const counted: string[] = [];
      planStage1MaskBatch({
        state,
        countTokens: (t) => {
          counted.push(t);
          return estimate(t);
        },
        idGenerator: createSequentialIdGenerator(),
        now: 2_000,
        maskableTurnClassifier: classifier,
      });
      for (const text of counted) {
        expect(primed.has(text)).toBe(true);
      }
    }
    expect(checkedStates).toBeGreaterThan(10);
  });
});
