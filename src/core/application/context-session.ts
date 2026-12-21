import {
  buildCompactionEvent,
  planStage2CompactionSpans,
} from "../compiler/compaction.js";
import {
  type CompileProjectionResult,
  compileProjection,
} from "../compiler/compile.js";
import {
  exportHandoff as exportHandoffPure,
  type HandoffFilter,
  planHandoffIngest,
} from "../compiler/handoff.js";
import { inspectSession, type SessionInspection } from "../compiler/inspect.js";
import {
  buildConsolidationDiff,
  planCloseTask,
  planConsolidationCommit,
  planRestore,
  type ResolvedArchiveContent,
  type RestoreOptions,
  resolveArchiveContent,
} from "../compiler/lifecycle.js";
import {
  formatEffectiveTurnForCounting,
  formatMaskPlaceholder,
  formatUserTurnMaskPlaceholder,
  type MaskableTurnClassifier,
  planStage1MaskBatch,
  type Stage1CacheEconomics,
  type Stage1MaskSkipReason,
} from "../compiler/masking.js";
import {
  renderLessonLine,
  renderPinLine,
  renderStubLine,
  renderTurnGroupText,
  renderWorkingEntryText,
  renderZone1Text,
  renderZone2Text,
} from "../compiler/render.js";
import type {
  PrefixTelemetry,
  PrepareBlockReason,
  RequestAdvisory,
} from "../domain/advisories.js";
import { type BudgetConfig, DEFAULT_BUDGET_CONFIG } from "../domain/budget.js";
import type {
  HandoffBundle,
  LessonProvenance,
  PinKind,
  PinProvenance,
  Proposal,
  TaskCloseOutcome,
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
  type ToolCallId,
  type TurnId,
} from "../domain/ids.js";
import { PROVISIONAL_MARKER } from "../domain/model-text.js";
import type { RequestProjection } from "../domain/projection.js";
import {
  createStateSnapshot,
  isValidStateSnapshot,
  restoreStateFromSnapshot,
  type SessionStateSnapshot,
} from "../domain/snapshot.js";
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
  type ControllerMode,
  type EpistemicAuthority,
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
import type {
  ConsolidationDraft,
  SummarizationPort,
} from "../ports/summarization.js";
import { TokenCache } from "./token-cache.js";

/** Ports and runtime dependencies shared by `ContextSession.open()` and `ContextSession.resume()`. */
export interface SessionDependencies<TWireRequest> {
  readonly sessionId: SessionId;
  readonly store: SessionStore;
  readonly provider: ProviderAdapter<TWireRequest>;
  readonly summarizer: SummarizationPort;
  readonly governance?: GovernancePort;
  readonly planMirror?: PlanMirror;
  readonly clock?: Clock;
  readonly idGenerator?: IdGenerator;
  readonly tokenCache?: TokenCache;
  readonly maskableTurnClassifier?: MaskableTurnClassifier;
  /**
   * Optional automatic snapshot cadence (in committed events). When set to a positive integer
   * and the underlying `SessionStore` implements `saveSnapshot()`, `ContextSession` persists
   * a folded state checkpoint every N events without mutating the canonical event log.
   */
  readonly snapshotIntervalEvents?: number;
}

export interface OpenSessionOptions<TWireRequest>
  extends SessionDependencies<TWireRequest> {
  readonly approvalMode?: ApprovalMode;
  readonly coldCacheMode?: ColdCacheMode;
  readonly controllerMode?: ControllerMode;
  readonly budget?: Partial<BudgetConfig>;
  readonly initialPlan?: { readonly content: string; readonly reason: string };
  readonly startInitialTask?: boolean;
  readonly initialTaskTitle?: string;
}

export interface ResumeSessionOptions<TWireRequest>
  extends SessionDependencies<TWireRequest> {}

export interface PrepareRequestOptions {
  readonly acknowledgeColdCache?: boolean;
  readonly autoCompact?: boolean;
  readonly maskableTurnClassifier?: MaskableTurnClassifier;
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
  readonly stage1SkipReason?: Stage1MaskSkipReason;
  readonly stage2SpansCompacted: number;
}

export interface ConsolidatePinsResult {
  readonly committed: boolean;
  readonly diff: ConsolidationDiff;
  readonly mergedPinIds?: readonly PinId[];
}

export interface PinParams {
  readonly kind: PinKind;
  readonly content: string;
  readonly provenance?: Partial<PinProvenance>;
  readonly actor?: EpistemicAuthority;
}

export interface ProposePinParams {
  readonly kind: PinKind;
  readonly content: string;
  readonly provenance?: Partial<PinProvenance>;
}

export interface ProposeDistilledPinParams {
  readonly sourceText: string;
  readonly guidance?: string;
  readonly provenance?: Partial<PinProvenance>;
}

export interface ProposeLessonOptions {
  readonly replacesLessonIds?: readonly LessonId[];
  readonly provenance?: Partial<PinProvenance>;
}

export interface ApproveProposalEdits {
  readonly editedContent?: string;
  readonly editedReason?: string;
  readonly editedPinKind?: PinKind;
  readonly replacesLessonIds?: readonly LessonId[];
}

export interface UnpinOptions {
  readonly actor?: EpistemicAuthority;
}

export interface SupersedePinReplacement {
  readonly kind: PinKind;
  readonly content: string;
  readonly provenance?: Partial<PinProvenance>;
  readonly reason?: string;
  readonly actor?: EpistemicAuthority;
}

export interface AddLessonOptions {
  readonly replacesLessonIds?: readonly LessonId[];
  readonly provenance?: LessonProvenance;
}

export interface CompactWorkingMaterialOptions {
  readonly runStage1?: boolean;
  readonly runStage2?: boolean;
  readonly exemptToolNames?: readonly string[];
  readonly allowMaskingRestoreOutputs?: boolean;
  readonly cacheEconomics?: Stage1CacheEconomics;
  readonly maskableTurnClassifier?: MaskableTurnClassifier;
}

export interface CloseTaskOptions {
  readonly outcome: TaskCloseOutcome;
  readonly stubLine?: string;
  readonly actor?: EpistemicAuthority;
}

export interface ConsolidatePinsOptions {
  readonly includeStubs?: boolean;
  readonly approved?: boolean;
}

/** Options for `ContextSession.ingestHandoff()` (distinct from the compiler's `IngestHandoffOptions`). */
export interface IngestHandoffSessionOptions {
  readonly includePlanProposal?: boolean;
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
  private readonly maskableTurnClassifier: MaskableTurnClassifier | undefined;
  private readonly snapshotIntervalEvents: number | undefined;
  private lastSnapshotSeq: number;
  private opQueue: Promise<void> = Promise.resolve();

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.opQueue.then(fn, fn);
    this.opQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private get tokenCacheKey(): string {
    return `${this.provider.id}:${this.provider.modelId}`;
  }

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
    readonly maskableTurnClassifier?: MaskableTurnClassifier;
    readonly snapshotIntervalEvents?: number;
    readonly lastSnapshotSeq?: number;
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
    this.maskableTurnClassifier = params.maskableTurnClassifier;
    this.snapshotIntervalEvents = params.snapshotIntervalEvents;
    this.lastSnapshotSeq = params.lastSnapshotSeq ?? 0;
  }

  private static validateSnapshotInterval(value: number | undefined): void {
    if (value !== undefined && (!Number.isInteger(value) || value < 0)) {
      throw new InvariantViolationError(
        `snapshotIntervalEvents must be a non-negative integer (got ${String(value)}).`,
      );
    }
  }

  static async open<TWireRequest>(
    options: OpenSessionOptions<TWireRequest>,
  ): Promise<ContextSession<TWireRequest>> {
    ContextSession.validateSnapshotInterval(options.snapshotIntervalEvents);
    const clock = options.clock ?? defaultClock;
    const idGenerator = options.idGenerator ?? createDefaultIdGenerator();
    const tokenCache = options.tokenCache ?? new TokenCache();
    const budget: BudgetConfig = {
      ...DEFAULT_BUDGET_CONFIG,
      ...options.budget,
    };
    const now = clock.now();
    const startInitialTask = options.startInitialTask ?? true;
    const initialTaskId = startInitialTask
      ? asTaskId(idGenerator.next("task"))
      : asTaskId("session");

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
        ...(options.controllerMode !== undefined
          ? { controllerMode: options.controllerMode }
          : {}),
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

    const session = new ContextSession({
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
      ...(options.maskableTurnClassifier !== undefined
        ? { maskableTurnClassifier: options.maskableTurnClassifier }
        : {}),
      ...(options.snapshotIntervalEvents !== undefined
        ? { snapshotIntervalEvents: options.snapshotIntervalEvents }
        : {}),
      lastSnapshotSeq: 0,
    });
    await session.maybeAutoSnapshotUnlocked();
    if (options.planMirror !== undefined && state.livingPlan !== null) {
      await options.planMirror.write(state.livingPlan);
    }
    return session;
  }

  static async resume<TWireRequest>(
    options: ResumeSessionOptions<TWireRequest>,
  ): Promise<ContextSession<TWireRequest>> {
    ContextSession.validateSnapshotInterval(options.snapshotIntervalEvents);
    let state: CanonicalSessionState | null = null;
    let lastSnapshotSeq = 0;

    if (
      options.store.loadSnapshot !== undefined &&
      (await options.store.exists(options.sessionId))
    ) {
      let rawSnapshot: SessionStateSnapshot | null = null;
      try {
        rawSnapshot = await options.store.loadSnapshot(options.sessionId);
      } catch {
        rawSnapshot = null;
      }

      if (isValidStateSnapshot(rawSnapshot, options.sessionId)) {
        try {
          const baseState = restoreStateFromSnapshot(rawSnapshot);
          // Load from seq - 1 so we verify the snapshot's anchor event (seq AND eventId)
          // still exists in the canonical event log (detecting truncated/rolled-back or
          // recreated session streams).
          const tailEvents = await options.store.loadEvents(options.sessionId, {
            afterSeq: rawSnapshot.seq - 1,
          });
          const hasAnchor = tailEvents.some(
            (e) =>
              e.seq === rawSnapshot.seq &&
              e.eventId === rawSnapshot.anchorEventId,
          );
          if (hasAnchor) {
            const delta = tailEvents.filter((e) => e.seq > rawSnapshot.seq);
            state = foldAll(delta, baseState);
            lastSnapshotSeq = rawSnapshot.seq;
          } else {
            state = null;
            lastSnapshotSeq = 0;
          }
        } catch {
          // Canonical event log is authoritative; fall back cleanly to full replay on mismatch.
          state = null;
          lastSnapshotSeq = 0;
        }
      }
    }

    if (state === null) {
      const events = await options.store.loadEvents(options.sessionId);
      if (events.length === 0) {
        throw new InvariantViolationError(
          `Cannot resume session "${options.sessionId}": no events found in SessionStore.`,
        );
      }
      state = foldAll(events, createInitialState());
      if (state.sessionId !== options.sessionId) {
        throw new InvariantViolationError(
          `SessionStore returned events for session "${String(state.sessionId)}" when resuming "${options.sessionId}".`,
        );
      }
    }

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
      ...(options.maskableTurnClassifier !== undefined
        ? { maskableTurnClassifier: options.maskableTurnClassifier }
        : {}),
      ...(options.snapshotIntervalEvents !== undefined
        ? { snapshotIntervalEvents: options.snapshotIntervalEvents }
        : {}),
      lastSnapshotSeq,
    });
  }

  /**
   * Explicitly persists a folded `SessionStateSnapshot` checkpoint if the underlying
   * `SessionStore` implements `saveSnapshot()`. Returns `null` when unsupported.
   */
  async saveSnapshot(): Promise<SessionStateSnapshot | null> {
    return this.enqueue(() => this.saveSnapshotUnlocked());
  }

  private async saveSnapshotUnlocked(): Promise<SessionStateSnapshot | null> {
    if (this.store.saveSnapshot === undefined) {
      return null;
    }
    const snapshot = createStateSnapshot(this.currentState, this.clock.now());
    await this.store.saveSnapshot(snapshot);
    this.lastSnapshotSeq = Math.max(this.lastSnapshotSeq, snapshot.seq);
    return snapshot;
  }

  private async maybeAutoSnapshotUnlocked(): Promise<void> {
    if (
      this.snapshotIntervalEvents === undefined ||
      !Number.isInteger(this.snapshotIntervalEvents) ||
      this.snapshotIntervalEvents <= 0 ||
      this.store.saveSnapshot === undefined
    ) {
      return;
    }
    if (
      this.currentState.lastSeq - this.lastSnapshotSeq >=
      this.snapshotIntervalEvents
    ) {
      try {
        await this.saveSnapshotUnlocked();
      } catch {
        // Auto-checkpointing is best-effort; canonical events are already persisted.
      }
    }
  }

  get state(): CanonicalSessionState {
    return this.currentState;
  }

  inspect(): SessionInspection {
    return inspectSession(this.currentState);
  }

  async updateBudget(patch: Partial<BudgetConfig>): Promise<BudgetConfig> {
    return this.enqueue(async () => {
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
      await this.commitEventsUnlocked([event]);
      return this.currentState.budget;
    });
  }

  async setApprovalMode(approvalMode: ApprovalMode): Promise<void> {
    return this.enqueue(async () => {
      const event: CanonicalEvent = {
        eventId: asEventId(this.idGenerator.next("ev")),
        seq: this.currentState.lastSeq + 1,
        timestamp: this.clock.now(),
        schemaVersion: CAIRN_SCHEMA_VERSION,
        type: "PolicyUpdated",
        approvalMode,
      };
      await this.commitEventsUnlocked([event]);
    });
  }

  async setColdCacheMode(coldCacheMode: ColdCacheMode): Promise<void> {
    return this.enqueue(async () => {
      const event: CanonicalEvent = {
        eventId: asEventId(this.idGenerator.next("ev")),
        seq: this.currentState.lastSeq + 1,
        timestamp: this.clock.now(),
        schemaVersion: CAIRN_SCHEMA_VERSION,
        type: "PolicyUpdated",
        coldCacheMode,
      };
      await this.commitEventsUnlocked([event]);
    });
  }

  async setControllerMode(controllerMode: ControllerMode): Promise<void> {
    return this.enqueue(async () => {
      const event: CanonicalEvent = {
        eventId: asEventId(this.idGenerator.next("ev")),
        seq: this.currentState.lastSeq + 1,
        timestamp: this.clock.now(),
        schemaVersion: CAIRN_SCHEMA_VERSION,
        type: "PolicyUpdated",
        controllerMode,
      };
      await this.commitEventsUnlocked([event]);
    });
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
      ...(this.maskableTurnClassifier !== undefined
        ? { maskableTurnClassifier: this.maskableTurnClassifier }
        : {}),
      ...(this.snapshotIntervalEvents !== undefined
        ? { snapshotIntervalEvents: this.snapshotIntervalEvents }
        : {}),
      lastSnapshotSeq: this.lastSnapshotSeq,
    });
  }

  private async commitEventsUnlocked(
    events: readonly CanonicalEvent[],
  ): Promise<void> {
    if (events.length === 0) return;
    const expectedSeq = this.currentState.lastSeq;
    const nextState = foldAll(events, this.currentState);
    await this.store.appendEvents(this.sessionId, expectedSeq, events);
    this.currentState = nextState;
    await this.maybeAutoSnapshotUnlocked();
  }

  private async ensureActiveTaskUnlocked(): Promise<TaskId> {
    if (this.currentState.activeTaskId !== null) {
      return this.currentState.activeTaskId;
    }
    return this.startTaskUnlocked();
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
    const texts: string[] = [renderZone1Text(harnessHeader)];

    if (state.livingPlan !== null) {
      texts.push(
        renderZone2Text({
          revision: state.livingPlan.revision,
          content: state.livingPlan.content,
        }),
      );
    }

    for (const pin of state.pins.values()) {
      if (pin.status !== "active") continue;
      if (pin.placement === "consolidated") {
        texts.push(renderPinLine(pin));
      } else if (pin.createdTaskId === state.activeTaskId) {
        texts.push(
          renderWorkingEntryText({
            kind: "in_place_pin",
            pinId: pin.pinId,
            pinKind: pin.kind,
            content: pin.content,
            ...(pin.authority !== undefined
              ? { authority: pin.authority }
              : {}),
            ...(pin.provenance.sourceTurnId !== undefined
              ? { sourceTurnId: pin.provenance.sourceTurnId }
              : {}),
          }),
        );
      }
    }

    for (const lesson of state.lessons.values()) {
      if (lesson.status === "active") {
        texts.push(renderLessonLine(lesson));
      }
    }

    for (const stub of state.stubs.values()) {
      if (stub.status === "active") {
        texts.push(renderStubLine(stub));
      }
    }

    if (state.activeTaskId !== null) {
      const activeTaskId = state.activeTaskId;
      const masksByTurn = new Map<TurnId, Map<string, string>>();
      const userTurnMasks = new Map<TurnId, string>();
      for (const batch of state.maskBatches) {
        if (batch.taskId !== activeTaskId) continue;
        for (const target of batch.targets) {
          if (target.targetKind === "user_turn") {
            userTurnMasks.set(target.turnId, target.placeholder);
            continue;
          }
          if (target.toolCallId === undefined) continue;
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
          const userPlaceholder = userTurnMasks.get(turnId);
          if (
            rec.turnGroup.kind === "user_turn" &&
            userPlaceholder !== undefined
          ) {
            texts.push(userPlaceholder);
            continue;
          }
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
            texts.push(renderTurnGroupText(maskedGroup));
          } else {
            texts.push(renderTurnGroupText(rec.turnGroup));
          }
        }
      }

      for (const comp of state.compactions) {
        if (comp.taskId !== activeTaskId) continue;
        texts.push(
          renderWorkingEntryText({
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
          renderWorkingEntryText({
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
              renderWorkingEntryText({
                kind: "provisional_proposal",
                proposalId: prop.proposalId,
                proposalKind: prop.kind,
                marker: PROVISIONAL_MARKER,
                content,
              }),
            );
          }
        }
      }
    }

    if (pendingInput !== undefined && pendingInput.length > 0) {
      texts.push(
        renderWorkingEntryText({
          kind: "pending_input",
          content: pendingInput,
        }),
      );
    }

    await this.tokenCache.prime(this.tokenCacheKey, texts, (t) =>
      this.provider.countTokens(t),
    );
  }

  private async primeForStage1Masking(
    maskableTurnClassifier?: MaskableTurnClassifier,
  ): Promise<void> {
    const state = this.currentState;
    if (state.activeTaskId === null || state.sessionId === null) return;
    const activeTaskId = state.activeTaskId;
    const activeTask = state.tasks.get(activeTaskId);
    if (activeTask === undefined) return;

    const compactedTurnIds = new Set<TurnId>();
    for (const comp of state.compactions) {
      if (comp.taskId !== activeTaskId) continue;
      for (const tid of comp.replacedTurnIds) {
        compactedTurnIds.add(tid);
      }
    }

    const visibleTurnIds = activeTask.turnIds.filter(
      (tid) => !compactedTurnIds.has(tid),
    );
    const staleCount = Math.max(
      0,
      visibleTurnIds.length - state.budget.maskRecencyTurns,
    );
    const staleTurnSet = new Set<TurnId>(visibleTurnIds.slice(0, staleCount));

    const existingMasksByTurn = new Map<TurnId, Map<ToolCallId, string>>();
    const existingUserTurnMasks = new Map<TurnId, string>();
    for (const batch of state.maskBatches) {
      if (batch.taskId !== activeTaskId) continue;
      for (const target of batch.targets) {
        if (target.targetKind === "user_turn") {
          existingUserTurnMasks.set(target.turnId, target.placeholder);
          continue;
        }
        if (target.toolCallId === undefined) continue;
        let map = existingMasksByTurn.get(target.turnId);
        if (map === undefined) {
          map = new Map();
          existingMasksByTurn.set(target.turnId, map);
        }
        map.set(target.toolCallId, target.placeholder);
      }
    }

    const rawContents: string[] = [];
    const placeholderPairs: (
      | {
          readonly kind: "tool_result";
          readonly turnId: TurnId;
          readonly toolCallId: ToolCallId;
          readonly content: string;
        }
      | {
          readonly kind: "user_turn";
          readonly turnId: TurnId;
          readonly content: string;
          readonly label?: string;
        }
    )[] = [];

    for (const turnId of visibleTurnIds) {
      const rec = state.turns.get(turnId);
      if (rec === undefined) continue;
      const overlays = existingMasksByTurn.get(turnId);
      const userPlaceholder = existingUserTurnMasks.get(turnId);
      rawContents.push(
        formatEffectiveTurnForCounting(
          rec.turnGroup,
          overlays,
          userPlaceholder,
        ),
      );

      if (!staleTurnSet.has(turnId)) {
        continue;
      }

      if (rec.turnGroup.kind === "user_turn") {
        if (
          maskableTurnClassifier !== undefined &&
          userPlaceholder === undefined
        ) {
          const classified = maskableTurnClassifier(rec.turnGroup);
          if (classified) {
            const rawText = renderTurnGroupText(rec.turnGroup);
            rawContents.push(rawText);
            const label =
              typeof classified === "object" ? classified.label : undefined;
            placeholderPairs.push({
              kind: "user_turn",
              turnId,
              content: rawText,
              ...(label !== undefined ? { label } : {}),
            });
          }
        }
        continue;
      }

      if (rec.turnGroup.kind !== "tool_exchange") {
        continue;
      }
      for (const result of rec.turnGroup.toolResults) {
        if (overlays?.has(result.toolCallId)) continue;
        rawContents.push(result.content);
        placeholderPairs.push({
          kind: "tool_result",
          turnId,
          toolCallId: result.toolCallId,
          content: result.content,
        });
      }
    }

    await this.tokenCache.prime(this.tokenCacheKey, rawContents, (t) =>
      this.provider.countTokens(t),
    );

    if (placeholderPairs.length === 0) return;

    const lookup = this.tokenCache.createSyncLookup(this.tokenCacheKey);
    const placeholders: string[] = [];
    for (const item of placeholderPairs) {
      const originalTokens = lookup(item.content);
      if (item.kind === "user_turn") {
        const ref = makeArchiveRef(state.sessionId, activeTaskId, item.turnId);
        placeholders.push(
          formatUserTurnMaskPlaceholder(originalTokens, ref, item.label),
        );
      } else {
        const ref = makeArchiveRef(
          state.sessionId,
          activeTaskId,
          item.turnId,
          item.toolCallId,
        );
        placeholders.push(formatMaskPlaceholder(originalTokens, ref));
      }
    }

    await this.tokenCache.prime(this.tokenCacheKey, placeholders, (t) =>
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
      countTokens: this.tokenCache.createSyncLookup(this.tokenCacheKey),
      acknowledgeColdCache,
    });
  }

  async prepareRequest(
    harnessHeader: HarnessHeader,
    pendingInput?: readonly TextBlock[],
    options: PrepareRequestOptions = {},
  ): Promise<PrepareRequestResult<TWireRequest>> {
    return this.enqueue(async () => {
      let now = this.clock.now();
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
        const isHardOverflow =
          compiled.status === "blocked" &&
          compiled.reason.kind === "BudgetConflict" &&
          compiled.reason.cause === "working_material_overflow";
        const ratio = this.provider.capabilities.cacheWriteToReadRatio;
        const classifier =
          options?.maskableTurnClassifier ?? this.maskableTurnClassifier;
        // Stage 1 first (deterministic, zero LLM tokens)
        const stage1 = await this.compactWorkingMaterialUnlocked({
          runStage2: false,
          ...(classifier !== undefined
            ? { maskableTurnClassifier: classifier }
            : {}),
          ...(ratio !== undefined
            ? {
                cacheEconomics: {
                  cacheWriteToReadRatio: ratio,
                  forceForOverflow: isHardOverflow,
                },
              }
            : {}),
        });
        if (stage1.stage1MaskedCount > 0) {
          now = this.clock.now();
          await this.primeForCompilation(harnessHeader, pendingInput);
          compiled = this.compileSync(
            harnessHeader,
            pendingInput,
            now,
            acknowledgeColdCache,
          );
        }

        const stillNeedsStage2 =
          (compiled.status === "ready" &&
            compiled.needsCompaction &&
            stage1.stage1SkipReason !== "cache_write_unamortized") ||
          (compiled.status === "blocked" &&
            compiled.reason.kind === "BudgetConflict" &&
            compiled.reason.cause === "working_material_overflow");

        if (stillNeedsStage2) {
          const stage2 = await this.compactWorkingMaterialUnlocked({
            runStage1: false,
            runStage2: true,
          });
          if (stage2.stage2SpansCompacted > 0) {
            now = this.clock.now();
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

      const telemetryNow = this.clock.now();
      const telemetryEvent: CanonicalEvent = {
        eventId: asEventId(this.idGenerator.next("ev")),
        seq: this.currentState.lastSeq + 1,
        timestamp: telemetryNow,
        schemaVersion: CAIRN_SCHEMA_VERSION,
        type: "RequestPreparedTelemetry",
        requestId: asRequestId(this.idGenerator.next("req")),
        modelId: this.provider.modelId,
        prefixFingerprint: compiled.projection.prefixFingerprint,
      };
      await this.commitEventsUnlocked([telemetryEvent]);

      return {
        status: "ready",
        projection: compiled.projection,
        serialized,
        telemetry: compiled.telemetry,
        advisories: compiled.advisories,
      };
    });
  }

  async startTask(title?: string): Promise<TaskId> {
    return this.enqueue(() => this.startTaskUnlocked(title));
  }

  private async startTaskUnlocked(title?: string): Promise<TaskId> {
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
    await this.commitEventsUnlocked([event]);
    return taskId;
  }

  async recordTurn(
    turnGroup: AtomicTurnGroup,
    usageTelemetry?: UsageTelemetry,
  ): Promise<void> {
    return this.enqueue(() =>
      this.recordTurnUnlocked(turnGroup, usageTelemetry),
    );
  }

  private async recordTurnUnlocked(
    turnGroup: AtomicTurnGroup,
    usageTelemetry?: UsageTelemetry,
  ): Promise<void> {
    const taskId = await this.ensureActiveTaskUnlocked();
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
    await this.commitEventsUnlocked([event]);
  }

  async recordResponse(
    assistantTurn: AtomicTurnGroup,
    usageTelemetry?: UsageTelemetry,
  ): Promise<void> {
    return this.enqueue(() =>
      this.recordTurnUnlocked(assistantTurn, usageTelemetry),
    );
  }

  async pin(params: PinParams): Promise<PinId> {
    return this.enqueue(async () => {
      const pinId = asPinId(this.idGenerator.next("pin"));
      const createdTaskId = this.currentSourceTaskId();
      const sourceTaskId = params.provenance?.sourceTaskId ?? createdTaskId;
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
        createdTaskId,
        ...(params.actor !== undefined ? { actor: params.actor } : {}),
      };
      await this.commitEventsUnlocked([event]);
      return pinId;
    });
  }

  async proposePin(params: ProposePinParams): Promise<ProposalId> {
    return this.enqueue(() => this.proposePinUnlocked(params));
  }

  private async proposePinUnlocked(
    params: ProposePinParams,
  ): Promise<ProposalId> {
    const proposalId = asProposalId(this.idGenerator.next("prop"));
    const createdTaskId = this.currentSourceTaskId();
    const sourceTaskId = params.provenance?.sourceTaskId ?? createdTaskId;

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
      createdTaskId,
    };
    await this.commitEventsUnlocked([event]);
    return proposalId;
  }

  async proposeDistilledPin(
    params: ProposeDistilledPinParams,
  ): Promise<ProposalId> {
    return this.enqueue(async () => {
      const distilled = await this.summarizer.distillPin({
        sourceText: params.sourceText,
        ...(params.guidance !== undefined ? { guidance: params.guidance } : {}),
      });
      return this.proposePinUnlocked({
        kind: "distilled",
        content: distilled.content,
        ...(params.provenance !== undefined
          ? { provenance: params.provenance }
          : {}),
      });
    });
  }

  async proposeLesson(
    content: string,
    options?: ProposeLessonOptions,
  ): Promise<ProposalId> {
    return this.enqueue(async () => {
      const proposalId = asProposalId(this.idGenerator.next("prop"));
      const createdTaskId = this.currentSourceTaskId();
      const sourceTaskId = options?.provenance?.sourceTaskId ?? createdTaskId;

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
        createdTaskId,
      };
      await this.commitEventsUnlocked([event]);
      return proposalId;
    });
  }

  async proposePlanUpdate(
    content: string,
    reason: string,
    provenance?: Partial<PinProvenance>,
  ): Promise<ProposalId> {
    return this.enqueue(async () => {
      const proposalId = asProposalId(this.idGenerator.next("prop"));
      const createdTaskId = this.currentSourceTaskId();
      const sourceTaskId = provenance?.sourceTaskId ?? createdTaskId;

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
        createdTaskId,
      };
      await this.commitEventsUnlocked([event]);
      return proposalId;
    });
  }

  async approveProposal(
    proposalId: ProposalId,
    edits?: ApproveProposalEdits,
  ): Promise<void> {
    return this.enqueue(async () => {
      const proposal = this.currentState.proposals.get(proposalId);
      if (proposal === undefined) {
        throw new InvariantViolationError(`Unknown proposal "${proposalId}".`);
      }
      if (proposal.status !== "proposed") {
        throw new InvariantViolationError(
          `Proposal "${proposalId}" is already resolved (${proposal.status}).`,
        );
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
          this.tokenCacheKey,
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
      await this.commitEventsUnlocked([event]);

      if (
        proposal.payload.kind === "plan" &&
        this.planMirror !== undefined &&
        this.currentState.livingPlan !== null
      ) {
        await this.planMirror.write(this.currentState.livingPlan);
      }
    });
  }

  async rejectProposal(proposalId: ProposalId): Promise<void> {
    return this.enqueue(async () => {
      const event: CanonicalEvent = {
        eventId: asEventId(this.idGenerator.next("ev")),
        seq: this.currentState.lastSeq + 1,
        timestamp: this.clock.now(),
        schemaVersion: CAIRN_SCHEMA_VERSION,
        type: "ProposalResolved",
        proposalId,
        decision: "rejected",
      };
      await this.commitEventsUnlocked([event]);
    });
  }

  async unpin(
    pinId: PinId,
    reason?: string,
    options?: UnpinOptions,
  ): Promise<void> {
    return this.enqueue(async () => {
      const event: CanonicalEvent = {
        eventId: asEventId(this.idGenerator.next("ev")),
        seq: this.currentState.lastSeq + 1,
        timestamp: this.clock.now(),
        schemaVersion: CAIRN_SCHEMA_VERSION,
        type: "PinUnpinned",
        pinId,
        ...(reason !== undefined ? { reason } : {}),
        ...(options?.actor !== undefined ? { actor: options.actor } : {}),
      };
      await this.commitEventsUnlocked([event]);
    });
  }

  async supersedePin(
    oldPinId: PinId,
    replacement: SupersedePinReplacement,
  ): Promise<PinId> {
    return this.enqueue(async () => {
      const newPinId = asPinId(this.idGenerator.next("pin"));
      const createdTaskId = this.currentSourceTaskId();
      const sourceTaskId =
        replacement.provenance?.sourceTaskId ?? createdTaskId;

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
        createdTaskId,
        ...(replacement.reason !== undefined
          ? { reason: replacement.reason }
          : {}),
        ...(replacement.actor !== undefined
          ? { actor: replacement.actor }
          : {}),
      };
      await this.commitEventsUnlocked([event]);
      return newPinId;
    });
  }

  async updatePlan(
    content: string,
    reason: string,
    sourceTurnId?: TurnId,
  ): Promise<void> {
    return this.enqueue(async () => {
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
      await this.commitEventsUnlocked([event]);
      if (
        this.planMirror !== undefined &&
        this.currentState.livingPlan !== null
      ) {
        await this.planMirror.write(this.currentState.livingPlan);
      }
    });
  }

  async addLesson(
    content: string,
    options?: AddLessonOptions,
  ): Promise<LessonId> {
    return this.enqueue(async () => {
      const lessonId = asLessonId(this.idGenerator.next("lesson"));
      const tokenCount = await this.tokenCache.count(
        this.tokenCacheKey,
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
      await this.commitEventsUnlocked([event]);
      return lessonId;
    });
  }

  async compactWorkingMaterial(
    options?: CompactWorkingMaterialOptions,
  ): Promise<CompactWorkingMaterialResult> {
    return this.enqueue(() => this.compactWorkingMaterialUnlocked(options));
  }

  private async compactWorkingMaterialUnlocked(
    options?: CompactWorkingMaterialOptions,
  ): Promise<CompactWorkingMaterialResult> {
    const runStage1 = options?.runStage1 ?? true;
    const runStage2 = options?.runStage2 ?? true;

    let stage1MaskedCount = 0;
    let stage1ReclaimedTokens = 0;
    let stage1SkipReason: Stage1MaskSkipReason | undefined;
    let stage2SpansCompacted = 0;

    const effectiveClassifier =
      options?.maskableTurnClassifier ?? this.maskableTurnClassifier;
    if (runStage1) {
      await this.primeForStage1Masking(effectiveClassifier);
      const maskPlan = planStage1MaskBatch({
        state: this.currentState,
        countTokens: this.tokenCache.createSyncLookup(this.tokenCacheKey),
        idGenerator: this.idGenerator,
        now: this.clock.now(),
        ...(options?.exemptToolNames !== undefined
          ? { exemptToolNames: options.exemptToolNames }
          : {}),
        ...(options?.allowMaskingRestoreOutputs !== undefined
          ? { allowMaskingRestoreOutputs: options.allowMaskingRestoreOutputs }
          : {}),
        ...(options?.cacheEconomics !== undefined
          ? { cacheEconomics: options.cacheEconomics }
          : {}),
        ...(effectiveClassifier !== undefined
          ? { maskableTurnClassifier: effectiveClassifier }
          : {}),
      });
      if (maskPlan.shouldMask) {
        await this.commitEventsUnlocked([maskPlan.event]);
        stage1MaskedCount = maskPlan.event.targets.length;
        stage1ReclaimedTokens = maskPlan.totalReclaimableTokens;
      } else {
        stage1SkipReason = maskPlan.reason;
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
        await this.commitEventsUnlocked(events);
        stage2SpansCompacted = events.length;
      }
    }

    return {
      stage1MaskedCount,
      stage1ReclaimedTokens,
      ...(stage1SkipReason !== undefined ? { stage1SkipReason } : {}),
      stage2SpansCompacted,
    };
  }

  async closeTask(options: CloseTaskOptions): Promise<CloseTaskResult> {
    return this.enqueue(async () => {
      const planned = planCloseTask({
        state: this.currentState,
        outcome: options.outcome,
        ...(options.stubLine !== undefined
          ? { stubLine: options.stubLine }
          : {}),
        ...(options.actor !== undefined ? { actor: options.actor } : {}),
        idGenerator: this.idGenerator,
        now: this.clock.now(),
      });
      await this.commitEventsUnlocked([planned.event]);
      return {
        stubId: planned.event.stubId,
        promotedPinIds: planned.promotedPinIds,
        pendingProposals: planned.pendingProposals,
      };
    });
  }

  /**
   * Pure read-only archive lookup against canonical session state (no event appended,
   * no moving Zone 4 restored span injected). Ideal for model-callable restore tools
   * whose tool-result already delivers the restored text at the immutable turn position.
   */
  readArchive(
    archiveRef: ArchiveRef,
    options?: RestoreOptions,
  ): ResolvedArchiveContent {
    return resolveArchiveContent(this.currentState, archiveRef, options);
  }

  async restore(
    archiveRef: ArchiveRef,
    options?: RestoreOptions,
  ): Promise<RestoreId> {
    return this.enqueue(async () => {
      const event = planRestore({
        state: this.currentState,
        archiveRef,
        idGenerator: this.idGenerator,
        now: this.clock.now(),
        ...(options !== undefined ? { options } : {}),
      });
      await this.commitEventsUnlocked([event]);
      return event.restoreId;
    });
  }

  async consolidatePins(
    options?: ConsolidatePinsOptions,
  ): Promise<ConsolidatePinsResult> {
    return this.enqueue(async () => {
      const activePins = [...this.currentState.pins.values()]
        .filter((p) => p.status === "active" && p.placement === "consolidated")
        .sort((a, b) => a.createdSeq - b.createdSeq);

      if (activePins.length === 0) {
        throw new InvariantViolationError(
          "No active consolidated Zone 3 pins available to consolidate.",
        );
      }

      const includeStubs = options?.includeStubs === true;
      const activeStubs = includeStubs
        ? [...this.currentState.stubs.values()]
            .filter((s) => s.status === "active")
            .sort((a, b) => a.createdSeq - b.createdSeq)
        : undefined;

      const rawDraft = await this.summarizer.draftConsolidation({
        activePins,
        ...(activeStubs !== undefined ? { taskStubs: activeStubs } : {}),
      });
      const draft: ConsolidationDraft = includeStubs
        ? rawDraft
        : { mergedPins: rawDraft.mergedPins };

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
      await this.commitEventsUnlocked([commitEvent]);

      return {
        committed: true,
        diff,
        mergedPinIds: commitEvent.mergedPins.map((p) => p.pinId),
      };
    });
  }

  exportHandoff(filter?: HandoffFilter): HandoffBundle {
    return exportHandoffPure(this.currentState, filter, this.clock.now());
  }

  async ingestHandoff(
    bundle: HandoffBundle,
    options?: IngestHandoffSessionOptions,
  ): Promise<IngestHandoffResult> {
    return this.enqueue(async () => {
      const event = planHandoffIngest(this.currentState, bundle, {
        idGenerator: this.idGenerator,
        now: this.clock.now(),
        ...(options?.includePlanProposal !== undefined
          ? { includePlanProposal: options.includePlanProposal }
          : {}),
      });
      await this.commitEventsUnlocked([event]);
      return {
        stubId: event.stub.stubId,
        proposalIds: event.proposals.map((p) => p.proposalId),
      };
    });
  }
}
