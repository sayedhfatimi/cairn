import { describe, expect, test } from "bun:test";
import type { DeterministicSummarizer } from "../../src/adapters/memory/index.js";
import type {
  BaseFetchSummarizerOptions,
  LlmSummarizerOptions,
  SummarizerBudgetOptions,
} from "../../src/adapters/summarizers/index.js";
import type {
  CanonicalEvent,
  CompactSpanInput,
  ConsolidationDraftInput,
  ContextSession,
  DistillPinInput,
  HarnessCursorBase,
  ReconcileCandidate,
  ReconcileOptions,
  ReconcileOutcome,
  ReconcileRecordedTurn,
  ReconcileResult,
  RecordedTurn,
  TurnId,
  TurnsWithdrawnEvent,
} from "../../src/core/index.js";
import {
  type AddLessonOptions,
  APPROVAL_MODES,
  type ApprovalMode,
  type ApproveProposalEdits,
  type AtomicTurnGroup,
  type CloseTaskOptions,
  COLD_CACHE_MODES,
  CONTROLLER_MODES,
  type ColdCacheAdvisory,
  type ColdCacheConfirmation,
  type ColdCacheMode,
  type ColdCacheNotice,
  type CompactWorkingMaterialOptions,
  type ConsolidatePinsOptions,
  type ControllerMode,
  EPISTEMIC_AUTHORITIES,
  type EpistemicAuthority,
  type HandoffIngestedEvent,
  type IngestedProposalSpec,
  type IngestHandoffSessionOptions,
  type InitialPlanSpec,
  isOneOf,
  LESSON_STATUSES,
  type LessonStatus,
  MASK_TARGET_KINDS,
  type MaskTargetKind,
  type OpenSessionOptions,
  PIN_KINDS,
  PIN_PLACEMENTS,
  PIN_STATUSES,
  type PinKind,
  type PinParams,
  type PinPlacement,
  type PinStatus,
  PROPOSAL_KINDS,
  PROPOSAL_STATUSES,
  type ProposalKind,
  type ProposalResolution,
  type ProposalStatus,
  type ProposeDistilledPinParams,
  type ProposeLessonOptions,
  type ProposePinParams,
  type ProviderAdapter,
  type RangeStubSpec,
  type ResumeSessionOptions,
  reconcileRecordedTurns,
  type SessionDependencies,
  type SessionInspection,
  type SessionOpenedEvent,
  type SessionSnapshot,
  type SupersedePinReplacement,
  TASK_STATUSES,
  TASK_STUB_OUTCOMES,
  TASK_STUB_STATUSES,
  type TaskCloseOutcome,
  type TaskStatus,
  type TaskStubOutcome,
  type TaskStubStatus,
  turnGroupsEquivalent,
  type UnpinOptions,
} from "../../src/core/index.js";
import * as rootEntry from "../../src/index.js";

/** Compile-time exact type equality (fails `tsc` when the types differ in either direction). */
type Equals<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
function assertType<T extends true>(_value: T): void {}

describe("public union tuples (DOM-03)", () => {
  test("each tuple lists its union in the original union order", () => {
    expect(APPROVAL_MODES).toEqual(["strict", "provisional"]);
    expect(COLD_CACHE_MODES).toEqual(["advisory", "confirm"]);
    expect(CONTROLLER_MODES).toEqual(["human", "reversible", "autonomous"]);
    expect(EPISTEMIC_AUTHORITIES).toEqual(["human", "model_autonomous"]);
    expect(PIN_KINDS).toEqual(["verbatim", "distilled"]);
    expect(PIN_STATUSES).toEqual([
      "active",
      "superseded",
      "consolidated",
      "unpinned",
    ]);
    expect(PIN_PLACEMENTS).toEqual(["in-place", "consolidated"]);
    expect(LESSON_STATUSES).toEqual(["active", "replaced"]);
    expect(TASK_STATUSES).toEqual(["active", "completed", "abandoned"]);
    expect(TASK_STUB_OUTCOMES).toEqual([
      "completed",
      "abandoned",
      "handoff",
      "rollup",
    ]);
    expect(TASK_STUB_STATUSES).toEqual(["active", "rolled_up"]);
    expect(PROPOSAL_KINDS).toEqual(["pin", "lesson", "plan"]);
    expect(PROPOSAL_STATUSES).toEqual(["proposed", "approved", "rejected"]);
    expect(MASK_TARGET_KINDS).toEqual(["tool_result", "user_turn"]);
  });

  test("isOneOf guards membership", () => {
    expect(isOneOf(CONTROLLER_MODES, "x")).toBe(false);
    expect(isOneOf(CONTROLLER_MODES, "autonomous")).toBe(true);
    expect(isOneOf(CONTROLLER_MODES, undefined)).toBe(false);
    expect(isOneOf(CONTROLLER_MODES, null)).toBe(false);
    expect(isOneOf(PIN_KINDS, 1)).toBe(false);
    const value: unknown = "provisional";
    if (isOneOf(APPROVAL_MODES, value)) {
      const narrowed: ApprovalMode = value;
      expect(narrowed).toBe("provisional");
    } else {
      throw new Error("expected narrowing");
    }
  });

  test("derived unions equal the original literal unions (type-level)", () => {
    assertType<Equals<ApprovalMode, "strict" | "provisional">>(true);
    assertType<Equals<ColdCacheMode, "advisory" | "confirm">>(true);
    assertType<Equals<ControllerMode, "human" | "reversible" | "autonomous">>(
      true,
    );
    assertType<Equals<EpistemicAuthority, "human" | "model_autonomous">>(true);
    assertType<Equals<PinKind, "verbatim" | "distilled">>(true);
    assertType<
      Equals<PinStatus, "active" | "superseded" | "consolidated" | "unpinned">
    >(true);
    assertType<Equals<PinPlacement, "in-place" | "consolidated">>(true);
    assertType<Equals<LessonStatus, "active" | "replaced">>(true);
    assertType<Equals<TaskStatus, "active" | "completed" | "abandoned">>(true);
    assertType<
      Equals<TaskStubOutcome, "completed" | "abandoned" | "handoff" | "rollup">
    >(true);
    assertType<Equals<TaskStubStatus, "active" | "rolled_up">>(true);
    assertType<Equals<ProposalKind, "pin" | "lesson" | "plan">>(true);
    assertType<Equals<ProposalStatus, "proposed" | "approved" | "rejected">>(
      true,
    );
    assertType<Equals<MaskTargetKind, "tool_result" | "user_turn">>(true);
    assertType<Equals<TaskCloseOutcome, "completed" | "abandoned">>(true);
    assertType<Equals<ProposalResolution, "approved" | "rejected">>(true);
    expect(true).toBe(true);
  });
});

describe("named public types (DOM-10/12, CMP-07/08/15, ADP-12/27)", () => {
  test("shapes are today's inline shapes (type-level)", () => {
    assertType<
      Equals<
        InitialPlanSpec,
        {
          readonly content: string;
          readonly reason: string;
          readonly sourceTaskId: SessionOpenedEvent extends {
            readonly initialPlan?: { readonly sourceTaskId: infer T };
          }
            ? T
            : never;
        }
      >
    >(true);
    assertType<
      Equals<NonNullable<SessionOpenedEvent["initialPlan"]>, InitialPlanSpec>
    >(true);
    assertType<Equals<HandoffIngestedEvent["stub"], RangeStubSpec>>(true);
    assertType<
      Equals<HandoffIngestedEvent["proposals"][number], IngestedProposalSpec>
    >(true);
    assertType<Equals<SessionSnapshot, SessionInspection>>(true);
    assertType<
      Equals<
        Omit<ColdCacheAdvisory, "kind">,
        Omit<ColdCacheConfirmation, "kind">
      >
    >(true);
    const notice: ColdCacheNotice = {
      idleTimeMs: 1,
      cacheTTLMs: 1,
      staleWorkingTokens: 1,
      message: "m",
    };
    expect(notice.message).toBe("m");

    // CMP-07: Open/Resume options share SessionDependencies.
    assertType<
      Equals<
        Pick<ResumeSessionOptions<unknown>, keyof SessionDependencies<unknown>>,
        SessionDependencies<unknown>
      >
    >(true);
    assertType<
      Equals<
        Pick<OpenSessionOptions<unknown>, keyof SessionDependencies<unknown>>,
        SessionDependencies<unknown>
      >
    >(true);

    // CMP-08: the option types are what the methods take.
    assertType<Equals<PinParams["kind"], PinKind>>(true);
    assertType<Equals<ProposePinParams["kind"], PinKind>>(true);
    assertType<Equals<ProposeDistilledPinParams["sourceText"], string>>(true);
    assertType<Equals<CloseTaskOptions["outcome"], TaskCloseOutcome>>(true);
    const typed: readonly unknown[] = [
      {} as ProposeLessonOptions,
      {} as ApproveProposalEdits,
      {} as UnpinOptions,
      {} as SupersedePinReplacement,
      {} as AddLessonOptions,
      {} as CompactWorkingMaterialOptions,
      {} as ConsolidatePinsOptions,
      {} as IngestHandoffSessionOptions,
    ];
    expect(typed).toHaveLength(8);

    // ADP-12: the four budget fields live on one base.
    assertType<
      Equals<
        Pick<LlmSummarizerOptions, keyof SummarizerBudgetOptions>,
        SummarizerBudgetOptions
      >
    >(true);
    assertType<
      Equals<
        Pick<BaseFetchSummarizerOptions, keyof SummarizerBudgetOptions>,
        SummarizerBudgetOptions
      >
    >(true);

    // ADP-27: DeterministicSummarizer.calls is a discriminated union.
    assertType<
      Equals<
        DeterministicSummarizer["calls"][number],
        | { readonly op: "compactSpan"; readonly input: CompactSpanInput }
        | { readonly op: "distillPin"; readonly input: DistillPinInput }
        | {
            readonly op: "draftConsolidation";
            readonly input: ConsolidationDraftInput;
          }
      >
    >(true);
  });
});

describe("history sync contract (phase 2, plugin history sync)", () => {
  test("TurnsWithdrawn event, withdrawn flag and converterVersion (type-level)", () => {
    assertType<Equals<TurnsWithdrawnEvent["type"], "TurnsWithdrawn">>(true);
    assertType<Equals<TurnsWithdrawnEvent["turnIds"], readonly TurnId[]>>(true);
    assertType<
      Equals<
        Extract<CanonicalEvent, { type: "TurnsWithdrawn" }>,
        TurnsWithdrawnEvent
      >
    >(true);
    assertType<Equals<RecordedTurn["withdrawn"], true | undefined>>(true);
    assertType<
      Equals<HarnessCursorBase["converterVersion"], number | undefined>
    >(true);
    expect(true).toBe(true);
  });

  test("reconcile helpers and withdrawTurns signatures (type-level)", () => {
    assertType<
      Equals<
        typeof turnGroupsEquivalent,
        (
          a: AtomicTurnGroup,
          b: AtomicTurnGroup,
          options?: ReconcileOptions,
        ) => boolean
      >
    >(true);
    assertType<
      Equals<
        typeof reconcileRecordedTurns,
        (
          recorded: readonly ReconcileRecordedTurn[],
          candidates: readonly ReconcileCandidate[],
          options?: ReconcileOptions,
        ) => ReconcileResult
      >
    >(true);
    assertType<
      Equals<
        ReconcileOptions,
        {
          readonly drift?: boolean;
          readonly looseShape?: boolean;
          readonly compacted?: ReadonlySet<TurnId>;
        }
      >
    >(true);
    assertType<
      Equals<
        ReconcileResult,
        {
          readonly outcome: ReconcileOutcome;
          readonly matched: number;
          readonly divergedAt: number | null;
          readonly withdrawable: readonly TurnId[];
          readonly pendingTail: boolean;
        }
      >
    >(true);
    assertType<Equals<ReconcileOutcome, "matched" | "shorter" | "diverged">>(
      true,
    );
    assertType<
      Equals<
        ReconcileRecordedTurn,
        {
          readonly turnId: TurnId;
          readonly turnGroup: AtomicTurnGroup;
          readonly msgIndex?: number;
        }
      >
    >(true);
    assertType<
      Equals<
        ReconcileCandidate,
        { readonly turnGroup: AtomicTurnGroup; readonly msgIndex?: number }
      >
    >(true);
    assertType<
      Equals<
        ContextSession<unknown>["withdrawTurns"],
        (turnIds: readonly TurnId[]) => Promise<void>
      >
    >(true);
    expect(typeof turnGroupsEquivalent).toBe("function");
    expect(typeof reconcileRecordedTurns).toBe("function");
  });

  test("ProviderAdapter.replayTexts is optional (type-level; review 2026-12-24 R3-03)", () => {
    assertType<
      Equals<
        ProviderAdapter["replayTexts"],
        ((turn: AtomicTurnGroup) => readonly string[]) | undefined
      >
    >(true);
    // A typed adapter written before the method existed still compiles.
    const withoutReplay: ProviderAdapter<string> = {
      id: "p",
      modelId: "m",
      capabilities: {
        maxContextWindow: 1_000,
        cacheTTLMs: 1_000,
        supportsExplicitCacheBreakpoints: false,
      },
      countTokens: (text) => text.length,
      serialize: () => "",
    };
    const withReplay: ProviderAdapter<string> = {
      ...withoutReplay,
      replayTexts: () => ["SIG"],
    };
    expect(withoutReplay.replayTexts).toBeUndefined();
    expect(
      withReplay.replayTexts?.({
        kind: "user_turn",
        turnId: "u1" as TurnId,
        content: [{ kind: "text", text: "x" }],
        timestamp: 1,
      }),
    ).toEqual(["SIG"]);
  });

  test("the root entry re-exports the helpers", () => {
    expect(rootEntry.turnGroupsEquivalent).toBe(turnGroupsEquivalent);
    expect(rootEntry.reconcileRecordedTurns).toBe(reconcileRecordedTurns);
  });
});
