import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runIdSequenceScript } from "./__fixtures__/id-sequence-script.js";

/**
 * Further characterisation of the id-sequence script (refactor pass 1): the ORDER of the
 * texts each provider is asked to count (it decides `countTokens` calls and TokenCache LRU
 * order), and the events the cold-cache resumed copy appends (its telemetry, the turns of
 * its continuation and their `MaskBatchApplied`). Fixtures written by the base code (`54a93c4`, cairn 0.9.0).
 *
 * One deliberate change since (owner, 2026-12-23, review R2-03): the script's threshold and
 * tool-exchange preambles grew (see id-sequence.test.ts), which changes only those texts.
 * Two more (2026-12-24): the restored span's text is fenced (review R6-02), and the
 * seq-33/34 compaction summaries cover u-2 + x-3 and x-4 (review R3-01; see
 * id-sequence.test.ts).
 *
 * Set `CAIRN_UPDATE_ID_SEQUENCE_GUARDS=1` to rewrite the fixtures (only ever against the base).
 */
const UPDATE = process.env.CAIRN_UPDATE_ID_SEQUENCE_GUARDS === "1";

function fixture(name: string): string {
  return join(import.meta.dir, "__fixtures__", name);
}

function expectMatchesFixture(name: string, actual: unknown): void {
  if (UPDATE) {
    writeFileSync(fixture(name), `${JSON.stringify(actual, null, 2)}\n`);
  }
  const expected = JSON.parse(readFileSync(fixture(name), "utf8")) as unknown;
  expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
}

describe("id sequence script: counted texts and cold-resume events", () => {
  test("the texts each provider counts, in call order", async () => {
    const run = await runIdSequenceScript();
    expect(run.countedTexts).toHaveLength(run.countCalls);
    expect(run.coldCountedTexts.length).toBeGreaterThan(run.coldCountCalls);
    expectMatchesFixture("id-sequence-count-texts.json", {
      warm: run.countedTexts,
      cold: run.coldCountedTexts,
    });
  });

  test("the events the cold-cache resumed copy appends", async () => {
    const { coldEvents } = await runIdSequenceScript();
    expect(coldEvents.map((e) => e.type)).toContain("MaskBatchApplied");
    expectMatchesFixture("id-sequence-cold-events.json", coldEvents);
  });
});
