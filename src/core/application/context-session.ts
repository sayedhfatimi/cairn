import {
  buildCompactionEvent,
  planStage2CompactionSpans,
} from "../compiler/compaction.js";
import {
  type CompileProjectionResult,
  compileProjection,
  formatLessonForCounting,
  formatPinForCounting,
  formatStubForCounting,
  formatTurnGroupForCounting,
  formatWorkingEntryForCounting,
  formatZone1ForCounting,
  formatZone2ForCounting,
} from "../compiler/compile.js";
import {
  exportHandoff as exportHandoffPure,
  type HandoffFilter,
  planHandoffIngest,
} from "../compiler/handoff.js";
import { inspectSession, type SessionSnapshot } from "../compiler/inspect.js";
import {
  buildConsolidationDiff,
  planCloseTask,
  planConsolidationCommit,
  planRestore,
} from "../compiler/lifecycle.js";
import { planStage1MaskBatch } from "../compiler/masking.js";
import type { RequestProjection } from "../compiler/projection.js";
import {
  type BudgetConfig,
  DEFAULT_BUDGET_CONFIG,
  type PrefixTelemetry,
  type PrepareBlockReason,
  type RequestAdvisory,
} from "../domain/budget.js";
import type {
  HandoffBundle,
  LessonProvenance,
  PinKind,
  PinProvenance,
  Proposal,
} from "../domain/entities.js";
import { InvariantViolationError } from "../domain/errors.js";
import type {
  AppliedProposalArtifact,
  CanonicalEvent,
} from "../domain/events.js";
import {
  type ArchiveRef,
  asEventId,
  asLessonId,
  asPinId,
  asProposalId,
  asRequestId,
  asTaskId,
  type LessonId,
  makeArchiveRef,
  type PinId,
  type ProposalId,
  type RestoreId,
  type SessionId,
  type StubId,
  type TaskId,
  type TurnId,
} from "../domain/ids.js";
import {
  type CanonicalSessionState,
  createInitialState,
  fold,
  foldAll,
} from "../domain/state.js";
import {
  type ApprovalMode,
  type AtomicTurnGroup,
  CAIRN_SCHEMA_VERSION,
  type ColdCacheMode,
  type HarnessHeader,
  type TextBlock,
  type UsageTelemetry,
} from "../domain/types.js";
import type { ConsolidationDiff, GovernancePort } from "../ports/governance.js";
import type { PlanMirror } from "../ports/plan-mirror.js";
import type { ProviderAdapter } from "../ports/provider-adapter.js";
import {
  type Clock,
  createDefaultIdGenerator,
  defaultClock,
  type IdGenerator,
} from "../ports/runtime.js";
import type { SessionStore } from "../ports/session-store.js";
import type { SummarizationPort } from "../ports/summarization.js";
import { TokenCache } from "./token-cache.js";

export interface OpenSessionOptions<TWireRequest> {
  readonly sessionId: SessionId;
  readonly store: SessionStore;
  readonly provider: ProviderAdapter<TWireRequest>;
  readonly summarizer: SummarizationPort;
  readonly governance?: GovernancePort;
  readonly planMirror?: PlanMirror;
  readonly clock?: Clock;
  readonly idGenerator?: IdGenerator;
  readonly tokenCache?: TokenCache;
  readonly approvalMode?: ApprovalMode;
  readonly coldCacheMode?: ColdCacheMode;
  readonly budget?: Partial<BudgetConfig>;
  readonly initialPlan?: { readonly content: string; readonly reason: string };
  readonly startInitialTask?: boolean;
  readonly initialTaskTitle?: string;
}

export interface ResumeSessionOptions<TWireRequest> {
  readonly sessionId: SessionId;
  readonly store: SessionStore;
  readonly provider: ProviderAdapter<TWireRequest>;
  readonly summarizer: SummarizationPort;
  readonly governance?: GovernancePort;
  readonly planMirror?: PlanMirror;
  readonly clock?: Clock;
  readonly idGenerator?: IdGenerator;
  readonly tokenCache?: TokenCache;
}

export interface PrepareRequestOptions {
  readonly acknowledgeColdCache?: boolean;
  readonly autoCompact?: boolean;
}

export type PrepareRequestResult<TWireRequest> =
  | {
      readonly status: "ready";
      readonly projection: RequestProjection;
      readonly serialized: TWireRequest;
      readonly telemetry: PrefixTelemetry;
      readonly advisories: readonly RequestAdvisory[];
    }
  | {
      readonly status: "blocked";
      readonly reason: PrepareBlockReason;
      readonly telemetry: PrefixTelemetry;
      readonly advisories: readonly RequestAdvisory[];
    };

export interface CloseTaskResult {
  readonly stubId: StubId;
  readonly promotedPinIds: readonly PinId[];
  readonly pendingProposals: readonly Proposal[];
}

export interface CompactWorkingMaterialResult {
  readonly stage1MaskedCount: number;
  readonly stage1ReclaimedTokens: number;
  readonly stage2SpansCompacted: number;
}

export interface ConsolidatePinsResult {
  readonly committed: boolean;
  readonly diff: ConsolidationDiff;
  readonly mergedPinIds?: readonly PinId[];
}

export interface IngestHandoffResult {
  readonly stubId: StubId;
  readonly proposalIds: readonly ProposalId[];
}

export class ContextSession<TWireRequest = unknown> {
  private currentState: CanonicalSessionState;
  private readonly sessionId: SessionId;
  private readonly store: SessionStore;
  private readonly provider: ProviderAdapter<TWireRequest>;
  private readonly summarizer: SummarizationPort;
  private readonly governance: GovernancePort | undefined;
  private readonly planMirror: PlanMirror | undefined;
  private readonly clock: Clock;
  private readonly idGenerator: IdGenerator;
  private readonly tokenCache: TokenCache;

  private constructor(params: {
    readonly state: CanonicalSessionState;
    readonly sessionId: SessionId;
    readonly store: SessionStore;
    readonly provider: ProviderAdapter<TWireRequest>;
    readonly summarizer: SummarizationPort;
    readonly governance?: GovernancePort;
    readonly planMirror?: PlanMirror;
    readonly clock: Clock;
    readonly idGenerator: IdGenerator;
    readonly tokenCache: TokenCache;
  }) {
    this.currentState = params.state;
    this.sessionId = params.sessionId;
    this.store = params.store;
    this.provider = params.provider;
    this.summarizer = params.summarizer;
    this.governance = params.governance;
    this.planMirror = params.planMirror;
    this.clock = params.clock;
    this.idGenerator = params.idGenerator;
    this.tokenCache = params.tokenCache;
  }

  static async open<TWireRequest>(
    options: OpenSessionOptions<TWireRequest>,
  ): Promise<ContextSession<TWireRequest>> {
    const clock = options.clock ?? defaultClock;
    const idGenerator = options.idGenerator ?? createDefaultIdGenerator();
    const tokenCache = options.tokenCache ?? new TokenCache();
    const budget: BudgetConfig = {
      ...DEFAULT_BUDGET_CONFIG,
      ...options.budget,
    };
    const now = clock.now();
    const startInitialTask = options.startInitialTask ?? true;
    const initialTaskId = asTaskId(idGenerator.next("task"));

    const events: CanonicalEvent[] = [
      {
        eventId: asEventId(idGenerator.next("ev")),
        seq: 1,
        timestamp: now,
        schemaVersion: CAIRN_SCHEMA_VERSION,
        type: "SessionOpened",
        sessionId: options.sessionId,
        approvalMode: options.approvalMode ?? "strict",
        coldCacheMode: options.coldCacheMode ?? "advisory",
        budget,
        ...(options.initialPlan !== undefined
          ? {
              initialPlan: {
                content: options.initialPlan.content,
                reason: options.initialPlan.reason,
                sourceTaskId: initialTaskId,
              },
            }
          : {}),
      },
    ];

    if (startInitialTask) {
      events.push({
        eventId: asEventId(idGenerator.next("ev")),
        seq: 2,
        timestamp: now,
        schemaVersion: CAIRN_SCHEMA_VERSION,
        type: "TaskStarted",
        taskId: initialTaskId,
        ...(options.initialTaskTitle !== undefined
          ? { title: options.initialTaskTitle }
          : {}),
      });
    }

    const state = foldAll(events, createInitialState());
    await options.store.appendEvents(options.sessionId, 0, events);

    return new ContextSession({
      state,
      sessionId: options.sessionId,
      store: options.store,
      provider: options.provider,
      summarizer: options.summarizer,
      ...(options.governance !== undefined
        ? { governance: options.governance }
        : {}),
      ...(options.planMirror !== undefined
        ? { planMirror: options.planMirror }
        : {}),
      clock,
      idGenerator,
      tokenCache,
    });
  }

  static async resume<TWireRequest>(
    options: ResumeSessionOptions<TWireRequest>,
  ): Promise<ContextSession<TWireRequest>> {
    const events = await options.store.loadEvents(options.sessionId);
    if (events.length === 0) {
      throw new InvariantViolationError(
        `Cannot resume session "${options.sessionId}": no events found in SessionStore.`,
      );
    }
    const state = foldAll(events, createInitialState());
    return new ContextSession({
      state,
      sessionId: options.sessionId,
      store: options.store,
      provider: options.provider,
      summarizer: options.summarizer,
      ...(options.governance !== undefined
        ? { governance: options.governance }
        : {}),
      ...(options.planMirror !== undefined
        ? { planMirror: options.planMirror }
        : {}),
      clock: options.clock ?? defaultClock,
      idGenerator: options.idGenerator ?? createDefaultIdGenerator(),
      tokenCache: options.tokenCache ?? new TokenCache(),
    });
  }

  get state(): CanonicalSessionState {
    return this.currentState;
  }

  inspect(): SessionSnapshot {
    return inspectSession(this.currentState);
  }

  async updateBudget(patch: Partial<BudgetConfig>): Promise<BudgetConfig> {
    const nextBudget: BudgetConfig = {
      ...this.currentState.budget,
      ...patch,
    };
    const event: CanonicalEvent = {
      eventId: asEventId(this.idGenerator.next("ev")),
      seq: this.currentState.lastSeq + 1,
      timestamp: this.clock.now(),
      schemaVersion: CAIRN_SCHEMA_VERSION,
      type: "BudgetUpdated",
      budget: nextBudget,
    };
    await this.commitEvents([event]);
    return this.currentState.budget;
  }

  async setApprovalMode(approvalMode: ApprovalMode): Promise<void> {
    const event: CanonicalEvent = {
      eventId: asEventId(this.idGenerator.next("ev")),
      seq: this.currentState.lastSeq + 1,
      timestamp: this.clock.now(),
      schemaVersion: CAIRN_SCHEMA_VERSION,
      type: "PolicyUpdated",
      approvalMode,
    };
    await this.commitEvents([event]);
  }

  async setColdCacheMode(coldCacheMode: ColdCacheMode): Promise<void> {
    const event: CanonicalEvent = {
      eventId: asEventId(this.idGenerator.next("ev")),
      seq: this.currentState.lastSeq + 1,
      timestamp: this.clock.now(),
      schemaVersion: CAIRN_SCHEMA_VERSION,
      type: "PolicyUpdated",
      coldCacheMode,
    };
    await this.commitEvents([event]);
  }

  switchProvider<TNextWire>(
    nextProvider: ProviderAdapter<TNextWire>,
  ): ContextSession<TNextWire> {
    return new ContextSession<TNextWire>({
      state: this.currentState,
      sessionId: this.sessionId,
      store: this.store,
      provider: nextProvider,
      summarizer: this.summarizer,
      ...(this.governance !== undefined ? { governance: this.governance } : {}),
      ...(this.planMirror !== undefined ? { planMirror: this.planMirror } : {}),
      clock: this.clock,
      idGenerator: this.idGenerator,
      tokenCache: this.tokenCache,
    });
  }

  private async commitEvents(events: readonly CanonicalEvent[]): Promise<void> {
    if (events.length === 0) return;
    const expectedSeq = this.currentState.lastSeq;
    const nextState = foldAll(events, this.currentState);
    await this.store.appendEvents(this.sessionId, expectedSeq, events);
    this.currentState = nextState;
  }

  private async ensureActiveTask(): Promise<TaskId> {
    if (this.currentState.activeTaskId !== null) {
      return this.currentState.activeTaskId;
    }
    return this.startTask();
  }

  private currentSourceTaskId(): TaskId {
    return (
      this.currentState.activeTaskId ??
      this.currentState.taskOrder[this.currentState.taskOrder.length - 1] ??
      asTaskId("session")
    );
  }

  private async primeForCompilation(
    harnessHeader: HarnessHeader,
    pendingInput?: readonly TextBlock[],
  ): Promise<void> {
    const state = this.currentState;
    const texts: string[] = [formatZone1ForCounting(harnessHeader)];

    if (state.livingPlan !== null) {
      texts.push(
        formatZone2ForCounting({
          revision: state.livingPlan.revision,
          content: state.livingPlan.content,
        }),
      );
    }

    for (const pin of state.pins.values()) {
      if (pin.status !== "active") continue;
      if (pin.placement === "consolidated") {
        texts.push(formatPinForCounting(pin));
      } else if (pin.createdTaskId === state.activeTaskId) {
        texts.push(
          formatWorkingEntryForCounting({
            kind: "in_place_pin",
            pinId: pin.pinId,
            pinKind: pin.kind,
            content: pin.content,
            ...(pin.provenance.sourceTurnId !== undefined
              ? { sourceTurnId: pin.provenance.sourceTurnId }
              : {}),
          }),
        );
      }
    }

    for (const lesson of state.lessons.values()) {
      if (lesson.status === "active") {
        texts.push(formatLessonForCounting(lesson));
      }
    }

    for (const stub of state.stubs.values()) {
      if (stub.status === "active") {
        texts.push(formatStubForCounting(stub));
      }
    }

    if (state.activeTaskId !== null) {
      const activeTaskId = state.activeTaskId;
      const masksByTurn = new Map<TurnId, Map<string, string>>();
      for (const batch of state.maskBatches) {
        if (batch.taskId !== activeTaskId) continue;
        for (const target of batch.targets) {
          let map = masksByTurn.get(target.turnId);
          if (map === undefined) {
            map = new Map();
            masksByTurn.set(target.turnId, map);
          }
          map.set(target.toolCallId, target.placeholder);
        }
      }

      const activeTask = state.tasks.get(activeTaskId);
      if (activeTask !== undefined) {
        for (const turnId of activeTask.turnIds) {
          const rec = state.turns.get(turnId);
          if (rec === undefined) continue;
          const overlays = masksByTurn.get(turnId);
          if (
            rec.turnGroup.kind === "tool_exchange" &&
            overlays !== undefined &&
            overlays.size > 0
          ) {
            const maskedGroup: AtomicTurnGroup = {
              ...rec.turnGroup,
              toolResults: rec.turnGroup.toolResults.map((r) => {
                const ph = overlays.get(r.toolCallId);
                return ph !== undefined ? { ...r, content: ph } : r;
              }),
            };
            texts.push(formatTurnGroupForCounting(maskedGroup));
          } else {
            texts.push(formatTurnGroupForCounting(rec.turnGroup));
          }
        }
      }

      for (const comp of state.compactions) {
        if (comp.taskId !== activeTaskId) continue;
        texts.push(
          formatWorkingEntryForCounting({
            kind: "compaction_summary",
            compactionId: comp.compactionId,
            summaryText: comp.summaryText,
            provenanceTurnIds: comp.provenanceTurnIds,
            epistemicStatus: "derived",
          }),
        );
      }

      for (const restored of state.restoredSpans) {
        if (restored.taskId !== activeTaskId) continue;
        texts.push(
          formatWorkingEntryForCounting({
            kind: "restored_span",
            restoreId: restored.restoreId,
            archiveRef: restored.archiveRef,
            sourceTaskId: restored.sourceTaskId,
            content: restored.content,
          }),
        );
      }

      if (state.approvalMode === "provisional") {
        for (const prop of state.proposals.values()) {
          if (
            prop.status === "proposed" &&
            prop.createdTaskId === activeTaskId
          ) {
            const content =
              prop.payload.kind === "plan"
                ? `${prop.payload.content} (reason: ${prop.payload.reason})`
                : prop.payload.content;
            texts.push(
              formatWorkingEntryForCounting({
                kind: "provisional_proposal",
                proposalId: prop.proposalId,
                proposalKind: prop.kind,
                marker: "[PROVISIONAL — UNAPPROVED]",
                content,
              }),
            );
          }
        }
      }
    }

    if (pendingInput !== undefined && pendingInput.length > 0) {
      texts.push(
        formatWorkingEntryForCounting({
          kind: "pending_input",
          content: pendingInput,
        }),
      );
    }

    await this.tokenCache.prime(this.provider.modelId, texts, (t) =>
      this.provider.countTokens(t),
    );
  }

  private async primeForStage1Masking(): Promise<void> {
    const state = this.currentState;
    if (state.activeTaskId === null || state.sessionId === null) return;
    const activeTask = state.tasks.get(state.activeTaskId);
    if (activeTask === undefined) return;

    const rawContents: string[] = [];
    const placeholderPairs: {
      readonly turnId: TurnId;
      readonly toolCallId: string;
      readonly content: string;
    }[] = [];

    for (const turnId of activeTask.turnIds) {
      const rec = state.turns.get(turnId);
      if (rec === undefined || rec.turnGroup.kind !== "tool_exchange") continue;
      for (const result of rec.turnGroup.toolResults) {
        rawContents.push(result.content);
        placeholderPairs.push({
          turnId,
          toolCallId: result.toolCallId,
          content: result.content,
        });
      }
    }

    await this.tokenCache.prime(this.provider.modelId, rawContents, (t) =>
      this.provider.countTokens(t),
    );

    const lookup = this.tokenCache.createSyncLookup(this.provider.modelId);
    const placeholders: string[] = [];
    for (const item of placeholderPairs) {
      const originalTokens = lookup(item.content);
      const ref = makeArchiveRef(
        state.sessionId,
        state.activeTaskId,
        item.turnId,
        item.toolCallId as never,
      );
      placeholders.push(
        `[Masked tool output (${originalTokens} tok) — restore via ${ref}]`,
      );
    }

    await this.tokenCache.prime(this.provider.modelId, placeholders, (t) =>
      this.provider.countTokens(t),
    );
  }

  private compileSync(
    harnessHeader: HarnessHeader,
    pendingInput: readonly TextBlock[] | undefined,
    now: number,
    acknowledgeColdCache: boolean,
  ): CompileProjectionResult {
    return compileProjection({
      state: this.currentState,
      harnessHeader,
      ...(pendingInput !== undefined ? { pendingInput } : {}),
      capabilities: this.provider.capabilities,
      modelId: this.provider.modelId,
      now,
      countTokens: this.tokenCache.createSyncLookup(this.provider.modelId),
      acknowledgeColdCache,
    });
  }

  async prepareRequest(
    harnessHeader: HarnessHeader,
    pendingInput?: readonly TextBlock[],
    options: PrepareRequestOptions = {},
  ): Promise<PrepareRequestResult<TWireRequest>> {
    const now = this.clock.now();
    const acknowledgeColdCache = options.acknowledgeColdCache ?? false;
    const autoCompact = options.autoCompact ?? true;

    await this.primeForCompilation(harnessHeader, pendingInput);
    let compiled = this.compileSync(
      harnessHeader,
      pendingInput,
      now,
      acknowledgeColdCache,
    );

    const shouldAutoRelieve =
      autoCompact &&
      ((compiled.status === "ready" && compiled.needsCompaction) ||
        (compiled.status === "blocked" &&
          compiled.reason.kind === "BudgetConflict" &&
          compiled.reason.cause === "working_material_overflow"));

    if (shouldAutoRelieve) {
      // Stage 1 first (deterministic, zero LLM tokens)
      const stage1 = await this.compactWorkingMaterial({ runStage2: false });
      if (stage1.stage1MaskedCount > 0) {
        await this.primeForCompilation(harnessHeader, pendingInput);
        compiled = this.compileSync(
          harnessHeader,
          pendingInput,
          now,
          acknowledgeColdCache,
        );
      }

      const stillNeedsStage2 =
        (compiled.status === "ready" && compiled.needsCompaction) ||
        (compiled.status === "blocked" &&
          compiled.reason.kind === "BudgetConflict" &&
          compiled.reason.cause === "working_material_overflow");

      if (stillNeedsStage2) {
        const stage2 = await this.compactWorkingMaterial({
          runStage1: false,
          runStage2: true,
        });
        if (stage2.stage2SpansCompacted > 0) {
          await this.primeForCompilation(harnessHeader, pendingInput);
          compiled = this.compileSync(
            harnessHeader,
            pendingInput,
            now,
            acknowledgeColdCache,
          );
        }
      }
    }

    if (compiled.status === "blocked") {
      if (compiled.reason.kind === "BudgetConflict") {
        await this.governance?.presentBudgetConflict?.(compiled.reason);
      }
      return {
        status: "blocked",
        reason: compiled.reason,
        telemetry: compiled.telemetry,
        advisories: compiled.advisories,
      };
    }

    const serialized = this.provider.serialize(compiled.projection);
    if (this.provider.validateWireRequest !== undefined) {
      const errors = this.provider.validateWireRequest(serialized);
      if (errors.length > 0) {
        throw new InvariantViolationError(
          `ProviderAdapter "${this.provider.id}" wire validation failed: ${errors.join("; ")}`,
        );
      }
    }

    const telemetryEvent: CanonicalEvent = {
      eventId: asEventId(this.idGenerator.next("ev")),
      seq: this.currentState.lastSeq + 1,
      timestamp: now,
      schemaVersion: CAIRN_SCHEMA_VERSION,
      type: "RequestPreparedTelemetry",
      requestId: asRequestId(this.idGenerator.next("req")),
      modelId: this.provider.modelId,
      prefixFingerprint: compiled.projection.prefixFingerprint,
    };
    await this.commitEvents([telemetryEvent]);

    return {
      status: "ready",
      projection: compiled.projection,
      serialized,
      telemetry: compiled.telemetry,
      advisories: compiled.advisories,
    };
  }

  async startTask(title?: string): Promise<TaskId> {
    const taskId = asTaskId(this.idGenerator.next("task"));
    const event: CanonicalEvent = {
      eventId: asEventId(this.idGenerator.next("ev")),
      seq: this.currentState.lastSeq + 1,
      timestamp: this.clock.now(),
      schemaVersion: CAIRN_SCHEMA_VERSION,
      type: "TaskStarted",
      taskId,
      ...(title !== undefined ? { title } : {}),
    };
    await this.commitEvents([event]);
    return taskId;
  }

  async recordTurn(
    turnGroup: AtomicTurnGroup,
    usageTelemetry?: UsageTelemetry,
  ): Promise<void> {
    const taskId = await this.ensureActiveTask();
    const event: CanonicalEvent = {
      eventId: asEventId(this.idGenerator.next("ev")),
      seq: this.currentState.lastSeq + 1,
      timestamp: this.clock.now(),
      schemaVersion: CAIRN_SCHEMA_VERSION,
      type: "TurnRecorded",
      taskId,
      turnGroup,
      ...(usageTelemetry !== undefined ? { usageTelemetry } : {}),
    };
    await this.commitEvents([event]);
  }

  async recordResponse(
    assistantTurn: AtomicTurnGroup,
    usageTelemetry?: UsageTelemetry,
  ): Promise<void> {
    return this.recordTurn(assistantTurn, usageTelemetry);
  }

  async pin(params: {
    readonly kind: PinKind;
    readonly content: string;
    readonly provenance?: Partial<PinProvenance>;
  }): Promise<PinId> {
    const pinId = asPinId(this.idGenerator.next("pin"));
    const sourceTaskId =
      params.provenance?.sourceTaskId ?? this.currentSourceTaskId();
    const placement =
      this.currentState.activeTaskId !== null ? "in-place" : "consolidated";

    const event: CanonicalEvent = {
      eventId: asEventId(this.idGenerator.next("ev")),
      seq: this.currentState.lastSeq + 1,
      timestamp: this.clock.now(),
      schemaVersion: CAIRN_SCHEMA_VERSION,
      type: "PinCreated",
      pinId,
      kind: params.kind,
      content: params.content,
      placement,
      provenance: {
        sourceTaskId,
        ...(params.provenance?.sourceTurnId !== undefined
          ? { sourceTurnId: params.provenance.sourceTurnId }
          : {}),
        ...(params.provenance?.toolCallId !== undefined
          ? { toolCallId: params.provenance.toolCallId }
          : {}),
        ...(params.provenance?.excerptRange !== undefined
          ? { excerptRange: params.provenance.excerptRange }
          : {}),
      },
      createdTaskId: sourceTaskId,
    };
    await this.commitEvents([event]);
    return pinId;
  }

  async proposePin(params: {
    readonly kind: PinKind;
    readonly content: string;
    readonly provenance?: Partial<PinProvenance>;
  }): Promise<ProposalId> {
    const proposalId = asProposalId(this.idGenerator.next("prop"));
    const sourceTaskId =
      params.provenance?.sourceTaskId ?? this.currentSourceTaskId();

    const event: CanonicalEvent = {
      eventId: asEventId(this.idGenerator.next("ev")),
      seq: this.currentState.lastSeq + 1,
      timestamp: this.clock.now(),
      schemaVersion: CAIRN_SCHEMA_VERSION,
      type: "ProposalCreated",
      proposalId,
      payload: {
        kind: "pin",
        pinKind: params.kind,
        content: params.content,
      },
      provenance: {
        sourceTaskId,
        ...(params.provenance?.sourceTurnId !== undefined
          ? { sourceTurnId: params.provenance.sourceTurnId }
          : {}),
        ...(params.provenance?.toolCallId !== undefined
          ? { toolCallId: params.provenance.toolCallId }
          : {}),
        ...(params.provenance?.excerptRange !== undefined
          ? { excerptRange: params.provenance.excerptRange }
          : {}),
      },
      createdTaskId: sourceTaskId,
    };
    await this.commitEvents([event]);
    return proposalId;
  }

  async proposeDistilledPin(params: {
    readonly sourceText: string;
    readonly guidance?: string;
    readonly provenance?: Partial<PinProvenance>;
  }): Promise<ProposalId> {
    const distilled = await this.summarizer.distillPin({
      sourceText: params.sourceText,
      ...(params.guidance !== undefined ? { guidance: params.guidance } : {}),
    });
    return this.proposePin({
      kind: "distilled",
      content: distilled.content,
      ...(params.provenance !== undefined
        ? { provenance: params.provenance }
        : {}),
    });
  }

  async proposeLesson(
    content: string,
    options?: {
      readonly replacesLessonIds?: readonly LessonId[];
      readonly provenance?: Partial<PinProvenance>;
    },
  ): Promise<ProposalId> {
    const proposalId = asProposalId(this.idGenerator.next("prop"));
    const sourceTaskId =
      options?.provenance?.sourceTaskId ?? this.currentSourceTaskId();

    const event: CanonicalEvent = {
      eventId: asEventId(this.idGenerator.next("ev")),
      seq: this.currentState.lastSeq + 1,
      timestamp: this.clock.now(),
      schemaVersion: CAIRN_SCHEMA_VERSION,
      type: "ProposalCreated",
      proposalId,
      payload: {
        kind: "lesson",
        content,
        ...(options?.replacesLessonIds !== undefined
          ? { replacesLessonIds: options.replacesLessonIds }
          : {}),
      },
      provenance: {
        sourceTaskId,
        ...(options?.provenance?.sourceTurnId !== undefined
          ? { sourceTurnId: options.provenance.sourceTurnId }
          : {}),
      },
      createdTaskId: sourceTaskId,
    };
    await this.commitEvents([event]);
    return proposalId;
  }

  async proposePlanUpdate(
    content: string,
    reason: string,
    provenance?: Partial<PinProvenance>,
  ): Promise<ProposalId> {
    const proposalId = asProposalId(this.idGenerator.next("prop"));
    const sourceTaskId = provenance?.sourceTaskId ?? this.currentSourceTaskId();

    const event: CanonicalEvent = {
      eventId: asEventId(this.idGenerator.next("ev")),
      seq: this.currentState.lastSeq + 1,
      timestamp: this.clock.now(),
      schemaVersion: CAIRN_SCHEMA_VERSION,
      type: "ProposalCreated",
      proposalId,
      payload: {
        kind: "plan",
        content,
        reason,
      },
      provenance: {
        sourceTaskId,
        ...(provenance?.sourceTurnId !== undefined
          ? { sourceTurnId: provenance.sourceTurnId }
          : {}),
      },
      createdTaskId: sourceTaskId,
    };
    await this.commitEvents([event]);
    return proposalId;
  }

  async approveProposal(
    proposalId: ProposalId,
    edits?: {
      readonly editedContent?: string;
      readonly editedReason?: string;
      readonly editedPinKind?: PinKind;
      readonly replacesLessonIds?: readonly LessonId[];
    },
  ): Promise<void> {
    const proposal = this.currentState.proposals.get(proposalId);
    if (proposal === undefined) {
      throw new InvariantViolationError(`Unknown proposal "${proposalId}".`);
    }

    let appliedArtifact: AppliedProposalArtifact;
    if (proposal.payload.kind === "pin") {
      const placement =
        this.currentState.activeTaskId !== null &&
        proposal.createdTaskId === this.currentState.activeTaskId
          ? "in-place"
          : "consolidated";
      appliedArtifact = {
        kind: "pin",
        pinId: asPinId(this.idGenerator.next("pin")),
        placement,
        ...(edits?.editedContent !== undefined
          ? { editedContent: edits.editedContent }
          : {}),
        ...(edits?.editedPinKind !== undefined
          ? { editedPinKind: edits.editedPinKind }
          : {}),
      };
    } else if (proposal.payload.kind === "lesson") {
      const content = edits?.editedContent ?? proposal.payload.content;
      const tokenCount = await this.tokenCache.count(
        this.provider.modelId,
        content,
        (t) => this.provider.countTokens(t),
      );
      const replacesLessonIds =
        edits?.replacesLessonIds ?? proposal.payload.replacesLessonIds;
      appliedArtifact = {
        kind: "lesson",
        lessonId: asLessonId(this.idGenerator.next("lesson")),
        tokenCount,
        ...(edits?.editedContent !== undefined
          ? { editedContent: edits.editedContent }
          : {}),
        ...(replacesLessonIds !== undefined ? { replacesLessonIds } : {}),
      };
    } else {
      appliedArtifact = {
        kind: "plan",
        ...(edits?.editedContent !== undefined
          ? { editedContent: edits.editedContent }
          : {}),
        ...(edits?.editedReason !== undefined
          ? { editedReason: edits.editedReason }
          : {}),
      };
    }

    const event: CanonicalEvent = {
      eventId: asEventId(this.idGenerator.next("ev")),
      seq: this.currentState.lastSeq + 1,
      timestamp: this.clock.now(),
      schemaVersion: CAIRN_SCHEMA_VERSION,
      type: "ProposalResolved",
      proposalId,
      decision: "approved",
      appliedArtifact,
    };
    await this.commitEvents([event]);

    if (
      proposal.payload.kind === "plan" &&
      this.planMirror !== undefined &&
      this.currentState.livingPlan !== null
    ) {
      await this.planMirror.write(this.currentState.livingPlan);
    }
  }

  async rejectProposal(proposalId: ProposalId): Promise<void> {
    const event: CanonicalEvent = {
      eventId: asEventId(this.idGenerator.next("ev")),
      seq: this.currentState.lastSeq + 1,
      timestamp: this.clock.now(),
      schemaVersion: CAIRN_SCHEMA_VERSION,
      type: "ProposalResolved",
      proposalId,
      decision: "rejected",
    };
    await this.commitEvents([event]);
  }

  async unpin(pinId: PinId, reason?: string): Promise<void> {
    const event: CanonicalEvent = {
      eventId: asEventId(this.idGenerator.next("ev")),
      seq: this.currentState.lastSeq + 1,
      timestamp: this.clock.now(),
      schemaVersion: CAIRN_SCHEMA_VERSION,
      type: "PinUnpinned",
      pinId,
      ...(reason !== undefined ? { reason } : {}),
    };
    await this.commitEvents([event]);
  }

  async supersedePin(
    oldPinId: PinId,
    replacement: {
      readonly kind: PinKind;
      readonly content: string;
      readonly provenance?: Partial<PinProvenance>;
      readonly reason?: string;
    },
  ): Promise<PinId> {
    const newPinId = asPinId(this.idGenerator.next("pin"));
    const sourceTaskId =
      replacement.provenance?.sourceTaskId ?? this.currentSourceTaskId();

    const event: CanonicalEvent = {
      eventId: asEventId(this.idGenerator.next("ev")),
      seq: this.currentState.lastSeq + 1,
      timestamp: this.clock.now(),
      schemaVersion: CAIRN_SCHEMA_VERSION,
      type: "PinSuperseded",
      oldPinId,
      newPinId,
      newPinKind: replacement.kind,
      newContent: replacement.content,
      provenance: {
        sourceTaskId,
        ...(replacement.provenance?.sourceTurnId !== undefined
          ? { sourceTurnId: replacement.provenance.sourceTurnId }
          : {}),
        ...(replacement.provenance?.toolCallId !== undefined
          ? { toolCallId: replacement.provenance.toolCallId }
          : {}),
      },
      createdTaskId: sourceTaskId,
      ...(replacement.reason !== undefined
        ? { reason: replacement.reason }
        : {}),
    };
    await this.commitEvents([event]);
    return newPinId;
  }

  async updatePlan(
    content: string,
    reason: string,
    sourceTurnId?: TurnId,
  ): Promise<void> {
    const event: CanonicalEvent = {
      eventId: asEventId(this.idGenerator.next("ev")),
      seq: this.currentState.lastSeq + 1,
      timestamp: this.clock.now(),
      schemaVersion: CAIRN_SCHEMA_VERSION,
      type: "PlanUpdated",
      content,
      reason,
      sourceTaskId: this.currentSourceTaskId(),
      ...(sourceTurnId !== undefined ? { sourceTurnId } : {}),
      ...(this.planMirror !== undefined ? { mirrorSynced: true } : {}),
    };
    await this.commitEvents([event]);
    if (
      this.planMirror !== undefined &&
      this.currentState.livingPlan !== null
    ) {
      await this.planMirror.write(this.currentState.livingPlan);
    }
  }

  async addLesson(
    content: string,
    options?: {
      readonly replacesLessonIds?: readonly LessonId[];
      readonly provenance?: LessonProvenance;
    },
  ): Promise<LessonId> {
    const lessonId = asLessonId(this.idGenerator.next("lesson"));
    const tokenCount = await this.tokenCache.count(
      this.provider.modelId,
      content,
      (t) => this.provider.countTokens(t),
    );
    const event: CanonicalEvent = {
      eventId: asEventId(this.idGenerator.next("ev")),
      seq: this.currentState.lastSeq + 1,
      timestamp: this.clock.now(),
      schemaVersion: CAIRN_SCHEMA_VERSION,
      type: "LessonAdded",
      lessonId,
      content,
      tokenCount,
      sourceTaskId: this.currentSourceTaskId(),
      ...(options?.provenance !== undefined
        ? { provenance: options.provenance }
        : {}),
      ...(options?.replacesLessonIds !== undefined
        ? { replacesLessonIds: options.replacesLessonIds }
        : {}),
    };
    await this.commitEvents([event]);
    return lessonId;
  }

  async compactWorkingMaterial(options?: {
    readonly runStage1?: boolean;
    readonly runStage2?: boolean;
  }): Promise<CompactWorkingMaterialResult> {
    const runStage1 = options?.runStage1 ?? true;
    const runStage2 = options?.runStage2 ?? true;

    let stage1MaskedCount = 0;
    let stage1ReclaimedTokens = 0;
    let stage2SpansCompacted = 0;

    if (runStage1) {
      await this.primeForStage1Masking();
      const maskPlan = planStage1MaskBatch({
        state: this.currentState,
        countTokens: this.tokenCache.createSyncLookup(this.provider.modelId),
        idGenerator: this.idGenerator,
        now: this.clock.now(),
      });
      if (maskPlan.shouldMask) {
        await this.commitEvents([maskPlan.event]);
        stage1MaskedCount = maskPlan.event.targets.length;
        stage1ReclaimedTokens = maskPlan.totalReclaimableTokens;
      }
    }

    if (runStage2) {
      const spans = planStage2CompactionSpans(this.currentState);
      if (spans.length > 0) {
        const events: CanonicalEvent[] = [];
        let workingState = this.currentState;
        for (const span of spans) {
          const result = await this.summarizer.compactSpan({
            turns: span.turns,
            turnIds: span.turnIds,
          });
          const ev = buildCompactionEvent({
            state: workingState,
            span,
            summaryText: result.summary,
            idGenerator: this.idGenerator,
            now: this.clock.now(),
          });
          workingState = fold(workingState, ev);
          events.push(ev);
        }
        await this.commitEvents(events);
        stage2SpansCompacted = events.length;
      }
    }

    return {
      stage1MaskedCount,
      stage1ReclaimedTokens,
      stage2SpansCompacted,
    };
  }

  async closeTask(options: {
    readonly outcome: "completed" | "abandoned";
    readonly stubLine?: string;
  }): Promise<CloseTaskResult> {
    const planned = planCloseTask({
      state: this.currentState,
      outcome: options.outcome,
      ...(options.stubLine !== undefined ? { stubLine: options.stubLine } : {}),
      idGenerator: this.idGenerator,
      now: this.clock.now(),
    });
    await this.commitEvents([planned.event]);
    return {
      stubId: planned.event.stubId,
      promotedPinIds: planned.promotedPinIds,
      pendingProposals: planned.pendingProposals,
    };
  }

  async restore(archiveRef: ArchiveRef): Promise<RestoreId> {
    const event = planRestore({
      state: this.currentState,
      archiveRef,
      idGenerator: this.idGenerator,
      now: this.clock.now(),
    });
    await this.commitEvents([event]);
    return event.restoreId;
  }

  async consolidatePins(options?: {
    readonly includeStubs?: boolean;
    readonly approved?: boolean;
  }): Promise<ConsolidatePinsResult> {
    const activePins = [...this.currentState.pins.values()]
      .filter((p) => p.status === "active" && p.placement === "consolidated")
      .sort((a, b) => a.createdSeq - b.createdSeq);

    if (activePins.length === 0) {
      throw new InvariantViolationError(
        "No active consolidated Zone 3 pins available to consolidate.",
      );
    }

    const activeStubs =
      options?.includeStubs === true
        ? [...this.currentState.stubs.values()]
            .filter((s) => s.status === "active")
            .sort((a, b) => a.createdSeq - b.createdSeq)
        : undefined;

    const draft = await this.summarizer.draftConsolidation({
      activePins,
      ...(activeStubs !== undefined ? { taskStubs: activeStubs } : {}),
    });

    const diff = buildConsolidationDiff(this.currentState, draft);

    const isApproved =
      options?.approved === true
        ? true
        : options?.approved === false
          ? false
          : ((await this.governance?.presentConsolidationDiff?.(diff)) ??
            false);

    if (!isApproved) {
      return { committed: false, diff };
    }

    const commitEvent = planConsolidationCommit({
      state: this.currentState,
      draft,
      idGenerator: this.idGenerator,
      now: this.clock.now(),
    });
    await this.commitEvents([commitEvent]);

    return {
      committed: true,
      diff,
      mergedPinIds: commitEvent.mergedPins.map((p) => p.pinId),
    };
  }

  exportHandoff(filter?: HandoffFilter): HandoffBundle {
    return exportHandoffPure(this.currentState, filter, this.clock.now());
  }

  async ingestHandoff(
    bundle: HandoffBundle,
    options?: { readonly includePlanProposal?: boolean },
  ): Promise<IngestHandoffResult> {
    const event = planHandoffIngest(this.currentState, bundle, {
      idGenerator: this.idGenerator,
      now: this.clock.now(),
      ...(options?.includePlanProposal !== undefined
        ? { includePlanProposal: options.includePlanProposal }
        : {}),
    });
    await this.commitEvents([event]);
    return {
      stubId: event.stub.stubId,
      proposalIds: event.proposals.map((p) => p.proposalId),
    };
  }
}
