/**
 * Characterisation tests for the domain fold and snapshot guard (refactor pass 1, Task 2A).
 *
 * The fixture was written by the pre-refactor code (base `54a93c4`) and must stay unchanged:
 * it pins folded-state contents and key order, every fold error class and message, and the
 * `isValidStateSnapshot` verdict per guarded field. Regenerate only against that base with
 * `CAIRN_UPDATE_DOMAIN_FIXTURES=1 bun test tests/core/domain-characterisation.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_BUDGET_CONFIG } from "../../src/core/domain/budget.js";
import type { CanonicalEvent } from "../../src/core/domain/events.js";
import {
  type ArchiveRef,
  asPinId,
  asSessionId,
  asTaskId,
  asToolCallId,
  asTurnId,
  makeArchiveRef,
  parseArchiveRef,
  type TaskId,
} from "../../src/core/domain/ids.js";
import {
  createStateSnapshot,
  restoreStateFromSnapshot,
} from "../../src/core/domain/snapshot.js";
import { createInitialState, fold } from "../../src/core/domain/state.js";
import {
  apply,
  buildBaseState,
  buildFullState,
  describeError,
  foldErrorCases,
  next,
  SESSION,
  snapshotCases,
  snapshotErrorCases,
  snapshotVerdict,
} from "./domain-characterisation.cases.js";

const FIXTURE = join(
  import.meta.dir,
  "__fixtures__",
  "domain-characterisation.json",
);
const BASE_COMMIT = "54a93c4";
const UPDATE = process.env.CAIRN_UPDATE_DOMAIN_FIXTURES === "1";

function compute() {
  const baseState = createStateSnapshot(buildBaseState(), 0);
  const fullState = createStateSnapshot(buildFullState(), 0);
  const foldErrors = Object.fromEntries(
    foldErrorCases().map(([name, fn]) => [name, describeError(fn)]),
  );
  const snapshotVerdicts = Object.fromEntries(
    snapshotCases().map(([name, mutate]) => [
      name,
      snapshotVerdict(fullState, mutate),
    ]),
  );
  const snapshotErrors = Object.fromEntries(
    snapshotErrorCases().map(([name, fn]) => [name, describeError(fn)]),
  );
  return { baseState, fullState, foldErrors, snapshotVerdicts, snapshotErrors };
}

if (UPDATE) {
  const diff = Bun.spawnSync(
    ["git", "diff", "--quiet", BASE_COMMIT, "--", "src"],
    { cwd: join(import.meta.dir, "..", "..") },
  );
  if (diff.exitCode !== 0) {
    throw new Error(
      `CAIRN_UPDATE_DOMAIN_FIXTURES=1 refused: src/ differs from ${BASE_COMMIT}.`,
    );
  }
  writeFileSync(FIXTURE, `${JSON.stringify(compute(), null, 2)}\n`);
}

const expected = JSON.parse(readFileSync(FIXTURE, "utf8")) as ReturnType<
  typeof compute
>;
const actual = compute();

describe("domain characterisation (fixture from base 54a93c4)", () => {
  test("base state folds to the pinned snapshot, key order included", () => {
    expect(JSON.stringify(actual.baseState)).toBe(
      JSON.stringify(expected.baseState),
    );
  });

  test("full event script folds to the pinned snapshot, key order included", () => {
    expect(JSON.stringify(actual.fullState)).toBe(
      JSON.stringify(expected.fullState),
    );
  });

  test("snapshot round-trips through restoreStateFromSnapshot", () => {
    const restored = restoreStateFromSnapshot(actual.fullState);
    expect(JSON.stringify(createStateSnapshot(restored, 0))).toBe(
      JSON.stringify(expected.fullState),
    );
  });

  test("every rejecting fold path throws the pinned error class and message", () => {
    expect(Object.keys(actual.foldErrors)).toEqual(
      Object.keys(expected.foldErrors),
    );
    for (const [name, message] of Object.entries(expected.foldErrors)) {
      expect({ name, message: actual.foldErrors[name] }).toEqual({
        name,
        message,
      });
      expect(message).not.toBe("no error");
    }
  });

  test("isValidStateSnapshot verdicts match per guarded field", () => {
    expect(actual.snapshotVerdicts).toEqual(expected.snapshotVerdicts);
  });

  test("snapshot create/restore errors match", () => {
    expect(actual.snapshotErrors).toEqual(expected.snapshotErrors);
  });
});

describe("id segment parsing messages (ids.ts)", () => {
  test("as*Id trims and rejects empty or slash-containing segments", () => {
    expect(asTaskId("  task-9 ")).toBe(asTaskId("task-9"));
    expect(describeError(() => asTaskId("   "))).toBe(
      "InvariantViolationError: TaskId must be a non-empty string.",
    );
    expect(describeError(() => asPinId(" a/b "))).toBe(
      `InvariantViolationError: PinId must not contain '/' characters: " a/b ".`,
    );
  });

  test("makeArchiveRef and parseArchiveRef error messages", () => {
    const session = asSessionId("s");
    const task = asTaskId("t");
    expect(
      describeError(() =>
        makeArchiveRef(session, task, undefined, asToolCallId("c")),
      ),
    ).toBe(
      "InvariantViolationError: ArchiveRef cannot include a toolCallId without a turnId.",
    );
    expect(
      describeError(() => makeArchiveRef(asSessionId("s"), "a/b" as TaskId)),
    ).toBe(
      `InvariantViolationError: TaskId must not contain '/' characters: "a/b".`,
    );
    expect(describeError(() => parseArchiveRef("x://s/t" as ArchiveRef))).toBe(
      `InvariantViolationError: Malformed ArchiveRef (must start with "cairn://"): "x://s/t".`,
    );
    expect(
      describeError(() => parseArchiveRef("cairn://s" as ArchiveRef)),
    ).toBe(
      `InvariantViolationError: Malformed ArchiveRef (expected 2 to 4 segments): "cairn://s".`,
    );
    expect(
      describeError(() => parseArchiveRef("cairn://s/ " as ArchiveRef)),
    ).toBe("InvariantViolationError: TaskId must be a non-empty string.");
    expect(parseArchiveRef("cairn://s/t/u/c" as ArchiveRef)).toEqual({
      sessionId: session,
      taskId: task,
      turnId: asTurnId("u"),
      toolCallId: asToolCallId("c"),
    });
  });
});

describe("fold edge cases outside the fixture", () => {
  test("folded state keeps createInitialState key order", () => {
    const keys = Object.keys(createInitialState());
    expect(Object.keys(buildBaseState())).toEqual(keys);
    expect(Object.keys(buildFullState())).toEqual(keys);
  });

  test("SessionOpened without initialPlan and with explicit controllerMode", () => {
    const state = apply(createInitialState(), {
      type: "SessionOpened",
      sessionId: SESSION,
      approvalMode: "provisional",
      coldCacheMode: "confirm",
      controllerMode: "reversible",
      budget: DEFAULT_BUDGET_CONFIG,
    });
    expect(state.livingPlan).toBeNull();
    expect(state.planHistory).toEqual([]);
    expect(state.controllerMode).toBe("reversible");
    expect(state.approvalMode).toBe("provisional");
    expect(state.coldCacheMode).toBe("confirm");
    expect(state.lastSeq).toBe(1);
    expect(state.lastEventId as string).toBe("ev-1");
  });

  test("an event type outside the union fails loudly with a TypeError", () => {
    const full = buildFullState();
    const unknown = {
      ...next(full, { type: "PolicyUpdated", controllerMode: "human" }),
      type: "BogusEvent",
    } as unknown as CanonicalEvent;
    expect(() => fold(full, unknown)).toThrow(TypeError);
  });
});
