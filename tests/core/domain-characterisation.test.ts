/**
 * Characterisation tests for the domain fold and snapshot guard (refactor pass 1, Task 2A).
 *
 * The fixture was written by the pre-refactor code (base `54a93c4`) and must stay unchanged:
 * it pins folded-state contents and key order, every fold error class and message, and the
 * `isValidStateSnapshot` verdict per guarded field. Regenerate only against that base with
 * `CAIRN_UPDATE_DOMAIN_FIXTURES=1 bun test tests/core/domain-characterisation.test.ts`.
 * One deliberate change since, edited by hand (owner, 2026-12-23, review R2-09): the fold
 * error case "ProposalResolved: pin in-place other task" is gone, because an in-place
 * approval now belongs to the active task whichever task proposed it.
 * Another (2026-12-24, review R3-01, owner answer B): state gains
 * `unsentZone4EntrySeq` (written to a snapshot only while set) and a tool exchange recorded
 * while an entry waits gains `zone4AnchorFromSeq`; the base state ends with a waiting
 * entry (seq 11) and the full script's last tool exchange anchors from seq 38. No other
 * key changed.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_BUDGET_CONFIG } from "../../src/core/domain/budget.js";
import type { CanonicalEvent } from "../../src/core/domain/events.js";
import {
  type ArchiveRef,
  asConsolidationId,
  asLessonId,
  asPinId,
  asProposalId,
  asSessionId,
  asStubId,
  asTaskId,
  asToolCallId,
  asTurnId,
  makeArchiveRef,
  parseArchiveRef,
  type TaskId,
} from "../../src/core/domain/ids.js";
import {
  createStateSnapshot,
  isValidStateSnapshot,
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
  TASK_0,
  TASK_1,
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

describe("fold paths found by the pass-1 reviews", () => {
  test("optional sourceTurnId: absent stays absent, stray initialPlan field is dropped", () => {
    const opened = apply(createInitialState(), {
      type: "SessionOpened",
      sessionId: SESSION,
      approvalMode: "strict",
      coldCacheMode: "advisory",
      budget: DEFAULT_BUDGET_CONFIG,
      initialPlan: {
        content: "c",
        reason: "r",
        sourceTaskId: TASK_0,
        sourceTurnId: "stray",
      } as never,
    });
    expect(Object.keys(opened.livingPlan ?? {})).toEqual([
      "revision",
      "content",
      "reason",
      "sourceTaskId",
      "epistemicStatus",
      "updatedAt",
      "updatedSeq",
    ]);
    const updated = apply(opened, {
      type: "PlanUpdated",
      content: "c2",
      reason: "r2",
      sourceTaskId: TASK_0,
      sourceTurnId: undefined,
    } as never);
    expect(updated.livingPlan?.revision).toBe(2);
    expect("sourceTurnId" in (updated.livingPlan ?? {})).toBe(false);

    const base = buildBaseState();
    const withPlanProposal = apply(base, {
      type: "ProposalCreated",
      proposalId: asProposalId("prop-plan-2"),
      payload: { kind: "plan", content: "p", reason: "q" },
      provenance: { sourceTaskId: TASK_1 },
      createdTaskId: TASK_1,
    });
    const approved = apply(withPlanProposal, {
      type: "ProposalResolved",
      proposalId: asProposalId("prop-plan-2"),
      decision: "approved",
      appliedArtifact: { kind: "plan" },
    });
    expect(approved.livingPlan).toEqual({
      revision: 2,
      content: "p",
      reason: "q",
      sourceTaskId: TASK_1,
      epistemicStatus: "authoritative",
      updatedAt: approved.livingPlan?.updatedAt as number,
      updatedSeq: approved.lastSeq,
    });
  });

  test("explicit undefined optional event fields fold like omitted ones", () => {
    const base = buildBaseState();
    const viaUndefined = apply(base, {
      type: "LessonAdded",
      lessonId: asLessonId("lesson-u"),
      content: "L",
      tokenCount: 1,
      sourceTaskId: TASK_1,
      provenance: undefined,
      replacesLessonIds: undefined,
    } as never);
    expect(
      Object.keys(viaUndefined.lessons.get(asLessonId("lesson-u")) ?? {}),
    ).toEqual([
      "lessonId",
      "content",
      "tokenCount",
      "status",
      "epistemicStatus",
      "sourceTaskId",
      "createdAt",
      "createdSeq",
    ]);
    const pin = apply(base, {
      type: "PinCreated",
      pinId: asPinId("pin-u"),
      kind: "verbatim",
      content: "P",
      placement: "consolidated",
      provenance: { sourceTaskId: TASK_1 },
      createdTaskId: TASK_1,
      actor: undefined,
    } as never).pins.get(asPinId("pin-u"));
    expect(pin && "authority" in pin).toBe(false);
  });

  test("new pins and proposals never share provenance or payload with the event", () => {
    const base = buildBaseState();
    const provenance = { sourceTaskId: TASK_1 };
    const payload = {
      kind: "pin" as const,
      pinKind: "verbatim" as const,
      content: "x",
    };
    const state = apply(
      base,
      {
        type: "PinCreated",
        pinId: asPinId("pin-a"),
        kind: "verbatim",
        content: "P",
        placement: "consolidated",
        provenance,
        createdTaskId: TASK_1,
      },
      {
        type: "ProposalCreated",
        proposalId: asProposalId("prop-a"),
        payload,
        provenance,
        createdTaskId: TASK_1,
      },
    );
    expect(state.pins.get(asPinId("pin-a"))?.provenance).not.toBe(provenance);
    const proposal = state.proposals.get(asProposalId("prop-a"));
    expect(proposal?.payload).not.toBe(payload);
    expect(proposal?.provenance).not.toBe(provenance);

    const supersedeProvenance = { sourceTaskId: TASK_1 };
    const mergedProvenance = { sourceTaskId: TASK_1 };
    const usageTelemetry = { inputTokens: 3, outputTokens: 1 };
    const rangeArchiveRefs = [makeArchiveRef(SESSION, TASK_0)];
    const later = apply(
      state,
      {
        type: "PinSuperseded",
        oldPinId: asPinId("pin-model"),
        newPinId: asPinId("pin-model-b"),
        newPinKind: "verbatim",
        newContent: "Model pin b",
        provenance: supersedeProvenance,
        createdTaskId: TASK_1,
        actor: "model_autonomous",
      },
      {
        type: "TurnRecorded",
        taskId: TASK_1,
        turnGroup: {
          kind: "user_turn",
          turnId: asTurnId("turn-alias"),
          content: [{ kind: "text", text: "hi" }],
          timestamp: 9,
        },
        usageTelemetry,
      },
      {
        type: "ConsolidationCommitted",
        consolidationId: asConsolidationId("cons-alias"),
        sourcePinIds: [asPinId("pin-human")],
        mergedPins: [
          {
            pinId: asPinId("pin-merged-alias"),
            kind: "verbatim",
            content: "Merged",
            provenance: mergedProvenance,
            createdTaskId: TASK_1,
            mergedFrom: [asPinId("pin-human")],
          },
        ],
        rolledUpStubIds: [asStubId("stub-0")],
        rangeStub: {
          stubId: asStubId("stub-range-alias"),
          summaryLine: "Range",
          archiveRefs: rangeArchiveRefs,
        },
      },
    );
    const superseded = later.pins.get(asPinId("pin-model-b"));
    expect(superseded?.provenance).toEqual(supersedeProvenance);
    expect(superseded?.provenance).not.toBe(supersedeProvenance);
    const merged = later.pins.get(asPinId("pin-merged-alias"));
    expect(merged?.provenance).toEqual(mergedProvenance);
    expect(merged?.provenance).not.toBe(mergedProvenance);
    const turn = later.turns.get(asTurnId("turn-alias"));
    expect(turn?.usageTelemetry).toEqual(usageTelemetry);
    expect(turn?.usageTelemetry).not.toBe(usageTelemetry);
    const rangeStub = later.stubs.get(asStubId("stub-range-alias"));
    expect(rangeStub?.archiveRefs).toEqual(rangeArchiveRefs);
    expect(rangeStub?.archiveRefs).not.toBe(rangeArchiveRefs);
  });

  test("first failing check wins when several fail at once", () => {
    const base = buildBaseState();
    const human = buildBaseState("human");
    const merged = (pinId: string) => ({
      pinId: asPinId(pinId),
      kind: "verbatim" as const,
      content: "M",
      provenance: { sourceTaskId: TASK_1 },
      createdTaskId: TASK_1,
      mergedFrom: [asPinId("pin-human")],
    });
    const consolidate = (over: object) => () =>
      fold(
        base,
        next(base, {
          type: "ConsolidationCommitted",
          consolidationId: asConsolidationId("cons-m"),
          sourcePinIds: [asPinId("pin-human")],
          mergedPins: [merged("pin-m")],
          ...over,
        } as never),
      );
    expect(
      describeError(
        consolidate({
          mergedPins: [merged("pin-model")],
          rolledUpStubIds: [asStubId("stub-missing")],
        }),
      ),
    ).toBe('InvariantViolationError: Duplicate PinId "pin-model".');
    expect(
      describeError(
        consolidate({ mergedPins: [merged("pin-m"), merged("pin-m")] }),
      ),
    ).toBe('InvariantViolationError: Duplicate PinId "pin-m".');
    expect(
      describeError(
        consolidate({
          rolledUpStubIds: [asStubId("stub-0"), asStubId("stub-0")],
          rangeStub: {
            stubId: asStubId("stub-r"),
            summaryLine: "R",
            archiveRefs: [],
          },
        }),
      ),
    ).toBe(
      'InvariantViolationError: Cannot roll up stub "stub-0": missing or already rolled up.',
    );
    expect(
      describeError(() =>
        fold(
          human,
          next(human, {
            type: "PinCreated",
            pinId: asPinId("pin-human"),
            kind: "verbatim",
            content: "",
            placement: "consolidated",
            provenance: { sourceTaskId: TASK_1 },
            createdTaskId: TASK_1,
            actor: "model_autonomous",
          }),
        ),
      ),
    ).toBe(
      'InvariantViolationError: Autonomous pin creation is disabled in controllerMode "human" (requires "autonomous").',
    );
  });

  test("snapshot with non-array tasks and a set activeTaskId is rejected", () => {
    const snap = JSON.parse(
      JSON.stringify(createStateSnapshot(buildFullState(), 0)),
    ) as { state: Record<string, unknown> };
    expect(snap.state.activeTaskId).toBe("task-2");
    snap.state.tasks = "not-an-array";
    expect(isValidStateSnapshot(snap)).toBe(false);
  });
});
