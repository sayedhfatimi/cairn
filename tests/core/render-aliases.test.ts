import { describe, expect, test } from "bun:test";
import {
  formatLessonForCounting as compileFormatLesson,
  formatZone1ForCounting as compileFormatZone1,
  renderZone1Text as compileRenderZone1,
} from "../../src/core/compiler/compile.js";
import {
  formatEffectiveTurnForCounting,
  formatLessonForCounting,
  formatPinForCounting,
  formatStubForCounting,
  formatTurnGroupForCounting,
  formatWorkingEntryForCounting,
  formatZone1ForCounting,
  formatZone2ForCounting,
  renderLessonLine,
  renderPinLine,
  renderStubLine,
  renderTurnGroupText,
  renderWorkingEntryText,
  renderZone1Text,
  renderZone2Text,
} from "../../src/core/index.js";

const PAIRS: readonly (readonly [string, unknown, unknown])[] = [
  ["Zone1", formatZone1ForCounting, renderZone1Text],
  ["Zone2", formatZone2ForCounting, renderZone2Text],
  ["Pin", formatPinForCounting, renderPinLine],
  ["Lesson", formatLessonForCounting, renderLessonLine],
  ["Stub", formatStubForCounting, renderStubLine],
  ["TurnGroup", formatTurnGroupForCounting, renderTurnGroupText],
  ["WorkingEntry", formatWorkingEntryForCounting, renderWorkingEntryText],
];

describe("render* renames keep deprecated format*ForCounting aliases", () => {
  for (const [label, oldFn, newFn] of PAIRS) {
    test(`format${label}ForCounting is the same binding as its render* name`, () => {
      expect(typeof newFn).toBe("function");
      expect(oldFn).toBe(newFn);
    });
  }

  test("compile.ts keeps re-exporting both names as the same bindings", () => {
    expect(compileFormatZone1).toBe(renderZone1Text);
    expect(compileRenderZone1).toBe(renderZone1Text);
    expect(compileFormatLesson).toBe(renderLessonLine);
  });

  test("formatEffectiveTurnForCounting is not renamed in pass 1", () => {
    expect(typeof formatEffectiveTurnForCounting).toBe("function");
  });
});
