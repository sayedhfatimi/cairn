import {
  planRestore,
  type ResolvedArchiveContent,
  type RestoreOptions,
  resolveArchiveContent,
} from "../compiler/archive.js";
import {
  buildCompactionEvent,
  planStage2CompactionSpans,
} from "../compiler/compaction.js";
import {
  type CompileProjectionResult,
  compileProjection,
} from "../compiler/compile.js";
import {
  buildConsolidationDiff,
  planConsolidationCommit,
} from "../compiler/consolidation.js";
import {
  collectCompilationCountTexts,
  collectStage1CountTexts,
} from "../compiler/count-texts.js";
import { makeEventBase, nextEventBase } from "../compiler/event-base.js";
import {
  approvedLessonContent,
  normalizeConsolidationDraft,
  planApprovedArtifact,
  requirePendingProposal,
  selectConsolidationSources,
} from "../compiler/governance.js";
import {
  exportHandoff as exportHandoffPure,
  type HandoffFilter,
  planHandoffIngest,
} from "../compiler/handoff.js";
import { inspectSession, type SessionInspection } from "../compiler/inspect.js";
import { planCloseTask } from "../compiler/lifecycle.js";
import {
  type MaskableTurnClassifier,
  planStage1MaskBatch,
  type Stage1MaskSkipReason,
} from "../compiler/masking.js";
import {
  renderTurnGroupText,
  renderWorkingEntryText,
} from "../compiler/render.js";
import {
  resolveSourceTaskId,
  SESSION_SOURCE_TASK_ID,
} from "../compiler/source-task.js";
import type {
  CompactionFailedAdvisory,
  RequestAdvisory,
} from "../domain/advisories.js";
import { type BudgetConfig, DEFAULT_BUDGET_CONFIG } from "../domain/budget.js";
import { deepClone } from "../domain/clone.js";
import type { HandoffBundle, PinProvenance } from "../domain/entities.js";
import {
  assertApprovalMode,
  assertColdCacheMode,
  assertIdList,
  assertPinKind,
  assertProvenanceInput,
  assertRecordableTurnGroup,
  assertSessionIdSegment,
  assertTaskTitle,
} from "../domain/entry-validation.js";
import {
  InvariantViolationError,
  StaleConsolidationError,
} from "../domain/errors.js";
import type { BaseCanonicalEvent, CanonicalEvent } from "../domain/events.js";
import {
  type ArchiveRef,
  asCompactionId,
  asLessonId,
  asPinId,
  asProposalId,
  asRequestId,
  asTaskId,
  type LessonId,
  type PinId,
  type ProposalId,
  type RestoreId,
  type SessionId,
  type StubId,
  type TaskId,
  type TurnId,
} from "../domain/ids.js";
import {
  createStateSnapshot,
  type SessionStateSnapshot,
} from "../domain/snapshot.js";
import {
  type CanonicalSessionState,
  createInitialState,
  fold,
  foldAll,
} from "../domain/state.js";
import type {
  ApprovalMode,
  AtomicTurnGroup,
  ColdCacheMode,
  ControllerMode,
  HarnessHeader,
  TextBlock,
  UsageTelemetry,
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
import { loadResumeState } from "./resume-state.js";
import type {
  AddLessonOptions,
  ApproveProposalEdits,
  CloseTaskOptions,
  CloseTaskResult,
  CompactWorkingMaterialOptions,
  CompactWorkingMaterialResult,
  ConsolidatePinsOptions,
  ConsolidatePinsResult,
  IngestHandoffResult,
  IngestHandoffSessionOptions,
  OpenSessionOptions,
  PinParams,
  PrepareRequestOptions,
  PrepareRequestResult,
  ProposeDistilledPinParams,
  ProposeLessonOptions,
  ProposePinParams,
  ResumeSessionOptions,
  SessionDependencies,
  SupersedePinReplacement,
  UnpinOptions,
} from "./session-types.js";
import { TokenCache } from "./token-cache.js";

export type {
  AddLessonOptions,
  ApproveProposalEdits,
  CloseTaskOptions,
  CloseTaskResult,
  CompactWorkingMaterialOptions,
  CompactWorkingMaterialResult,
  ConsolidatePinsOptions,
  ConsolidatePinsResult,
  IngestHandoffResult,
  IngestHandoffSessionOptions,
  OpenSessionOptions,
  PinParams,
  PrepareRequestOptions,
  PrepareRequestResult,
  ProposeDistilledPinParams,
  ProposeLessonOptions,
  ProposePinParams,
  ResumeSessionOptions,
  SessionDependencies,
  SupersedePinReplacement,
  UnpinOptions,
} from "./session-types.js";

/** `SessionDependencies` with the runtime defaults resolved (internal). */
interface ResolvedSessionDependencies<TWireRequest> {
  readonly sessionId: SessionId;
  readonly store: SessionStore;
  readonly provider: ProviderAdapter<TWireRequest>;
  readonly summarizer: SummarizationPort;
  readonly governance: GovernancePort | undefined;
  readonly planMirror: PlanMirror | undefined;
  readonly clock: Clock;
  readonly idGenerator: IdGenerator;
  readonly tokenCache: TokenCache;
  readonly maskableTurnClassifier: MaskableTurnClassifier | undefined;
  readonly snapshotIntervalEvents: number | undefined;
}

/** One policy field of a `PolicyUpdated` event (internal). */
type PolicyPatch =
  | { readonly approvalMode: ApprovalMode }
  | { readonly coldCacheMode: ColdCacheMode }
  | { readonly controllerMode: ControllerMode };

/**
 * The caller-provenance fields lesson and plan proposals read (the public option types
 * accept a wider `Partial<PinProvenance>`; other fields are ignored).
 */
type SourceProvenanceInput = Partial<
  Pick<PinProvenance, "sourceTaskId" | "sourceTurnId">
>;

/** The caller-provenance fields pins and pin proposals read. */
type PinProvenanceInput = SourceProvenanceInput &
  Partial<Pick<PinProvenance, "toolCallId" | "excerptRange">>;

/**
 * `sourceTaskId` (the caller's, else `defaultTaskId`) plus the caller's `sourceTurnId`:
 * the provenance lesson and plan proposals record.
 */
function buildSourceProvenance(
  defaultTaskId: TaskId,
  provenance: SourceProvenanceInput | undefined,
): PinProvenance {
  return {
    sourceTaskId: provenance?.sourceTaskId ?? defaultTaskId,
    ...(provenance?.sourceTurnId !== undefined
      ? { sourceTurnId: provenance.sourceTurnId }
      : {}),
  };
}

/**
 * Pin provenance: `buildSourceProvenance` plus the caller's `toolCallId` and
 * `excerptRange`.
 */
function buildPinProvenance(
  defaultTaskId: TaskId,
  provenance: PinProvenanceInput | undefined,
): PinProvenance {
  return {
    ...buildSourceProvenance(defaultTaskId, provenance),
    ...(provenance?.toolCallId !== undefined
      ? { toolCallId: provenance.toolCallId }
      : {}),
    ...(provenance?.excerptRange !== undefined
      ? { excerptRange: deepClone(provenance.excerptRange) }
      : {}),
  };
}

/**
 * A summarizer error during automatic Stage 2 (internal: lets prepareRequest tell it apart
 * from invariant and store errors, which always reject).
 */
class Stage2SummarizerError extends Error {
  override readonly cause: unknown;
  constructor(cause: unknown) {
    super("Stage-2 summarizer failed");
    this.cause = cause;
  }
}

/** `compiled` with `advisory` appended to its advisories. */
function withAdvisory(
  compiled: CompileProjectionResult,
  advisory: RequestAdvisory,
): CompileProjectionResult {
  return { ...compiled, advisories: [...compiled.advisories, advisory] };
}

function compactionFailedAdvisory(
  compiled: Extract<CompileProjectionResult, { readonly status: "ready" }>,
  error: unknown,
  state: CanonicalSessionState,
): CompactionFailedAdvisory {
  const reason = error instanceof Error ? error.message : String(error);
  const zones = compiled.telemetry.zoneTokens;
  const workingTokens = zones.zone4WorkingMaterial + zones.pendingInput;
  const threshold = state.budget.compactionThreshold;
  return {
    kind: "CompactionFailedAdvisory",
    error: reason,
    workingTokens,
    compactionThreshold: threshold,
    message: `Automatic mid-task compaction failed (${reason}). The request fits the context window and was prepared uncompacted; Zone 4 (${workingTokens} tokens) stays above compactionThreshold (${threshold}) until compaction succeeds or the task closes.`,
  };
}

/** First pause of automatic threshold-only Stage 2 after a summarizer failure. */
const STAGE2_COOLDOWN_INITIAL_MS = 60_000;
/** Longest pause: the pause doubles on each consecutive failure up to this. */
const STAGE2_COOLDOWN_MAX_MS = 15 * 60_000;

/** The pause after the `failures`-th consecutive threshold-only Stage-2 failure. */
function stage2CooldownMs(failures: number): number {
  return Math.min(
    STAGE2_COOLDOWN_INITIAL_MS * 2 ** Math.min(failures - 1, 16),
    STAGE2_COOLDOWN_MAX_MS,
  );
}

/**
 * Automatic threshold-only Stage 2 paused after its summarizer failed (in memory only:
 * not persisted, no event).
 */
interface Stage2Cooldown {
  /** Consecutive threshold-only Stage-2 failures. */
  readonly failures: number;
  /** Clock time of the last failure; the pause runs from here. */
  readonly failedAt: number;
  readonly cooldownMs: number;
  /** The last failure's error, reported again while the pause lasts. */
  readonly lastError: unknown;
}

/** A compile blocked because working material overflows the context window. */
function isWorkingMaterialOverflow(compiled: CompileProjectionResult): boolean {
  return (
    compiled.status === "blocked" &&
    compiled.reason.kind === "BudgetConflict" &&
    compiled.reason.cause === "working_material_overflow"
  );
}

/**
 * What every handle of one session shares (the original and each `switchProvider`
 * handle): its folded state, its operation queue and its snapshot cursor.
 */
interface SharedSessionCore {
  state: CanonicalSessionState;
  opQueue: Promise<void>;
  lastSnapshotSeq: number;
  /** Failures to report with the next `prepareRequest` result. */
  pendingAdvisories: RequestAdvisory[];
  /** Living Plan revision whose PlanMirror write failed and is retried, if any. */
  mirrorFailedRevision: number | null;
  /** Operations between mirror retries (doubles after each failed retry). */
  mirrorRetryGap: number;
  /** Operations left before the next mirror retry. */
  mirrorRetryIn: number;
  /** Set after a threshold-only Stage-2 summarizer failure; cleared when Stage 2 succeeds. */
  stage2Cooldown: Stage2Cooldown | null;
}

export class ContextSession<TWireRequest = unknown> {
  private readonly core: SharedSessionCore;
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

  private get currentState(): CanonicalSessionState {
    return this.core.state;
  }

  private set currentState(state: CanonicalSessionState) {
    this.core.state = state;
  }

  private get lastSnapshotSeq(): number {
    return this.core.lastSnapshotSeq;
  }

  private set lastSnapshotSeq(seq: number) {
    this.core.lastSnapshotSeq = seq;
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const step = async (): Promise<T> => {
      await this.retryMirrorUnlocked();
      return fn();
    };
    const run = this.core.opQueue.then(step, step);
    this.core.opQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private get tokenCacheKey(): string {
    return `${this.provider.id}:${this.provider.modelId}`;
  }

  private constructor(
    core: SharedSessionCore,
    deps: ResolvedSessionDependencies<TWireRequest>,
  ) {
    this.core = core;
    this.sessionId = deps.sessionId;
    this.store = deps.store;
    this.provider = deps.provider;
    this.summarizer = deps.summarizer;
    this.governance = deps.governance;
    this.planMirror = deps.planMirror;
    this.clock = deps.clock;
    this.idGenerator = deps.idGenerator;
    this.tokenCache = deps.tokenCache;
    this.maskableTurnClassifier = deps.maskableTurnClassifier;
    this.snapshotIntervalEvents = deps.snapshotIntervalEvents;
  }

  private static newCore(
    state: CanonicalSessionState,
    lastSnapshotSeq: number,
  ): SharedSessionCore {
    return {
      state,
      opQueue: Promise.resolve(),
      lastSnapshotSeq,
      pendingAdvisories: [],
      mirrorFailedRevision: null,
      mirrorRetryGap: 1,
      mirrorRetryIn: 0,
      stage2Cooldown: null,
    };
  }

  /** `options` with the runtime defaults (clock, id generator, token cache) filled in. */
  private static resolveDependencies<TWireRequest>(
    options: SessionDependencies<TWireRequest>,
  ): ResolvedSessionDependencies<TWireRequest> {
    return {
      sessionId: options.sessionId,
      store: options.store,
      provider: options.provider,
      summarizer: options.summarizer,
      governance: options.governance,
      planMirror: options.planMirror,
      clock: options.clock ?? defaultClock,
      idGenerator: options.idGenerator ?? createDefaultIdGenerator(),
      tokenCache: options.tokenCache ?? new TokenCache(),
      maskableTurnClassifier: options.maskableTurnClassifier,
      snapshotIntervalEvents: options.snapshotIntervalEvents,
    };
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
    const deps = ContextSession.resolveDependencies(options);
    const { clock, idGenerator } = deps;
    const budget: BudgetConfig = {
      ...DEFAULT_BUDGET_CONFIG,
      ...options.budget,
    };
    const approvalMode = options.approvalMode ?? "strict";
    const coldCacheMode = options.coldCacheMode ?? "advisory";
    assertSessionIdSegment(options.sessionId);
    assertApprovalMode(approvalMode);
    assertColdCacheMode(coldCacheMode);
    assertTaskTitle(options.initialTaskTitle, "initialTaskTitle");
    const now = clock.now();
    const startInitialTask = options.startInitialTask ?? true;
    const initialTaskId = startInitialTask
      ? asTaskId(idGenerator.next("task"))
      : SESSION_SOURCE_TASK_ID;

    const events: CanonicalEvent[] = [
      {
        ...makeEventBase(idGenerator, 1, now),
        type: "SessionOpened",
        sessionId: options.sessionId,
        approvalMode,
        coldCacheMode,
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
        ...makeEventBase(idGenerator, 2, now),
        type: "TaskStarted",
        taskId: initialTaskId,
        ...(options.initialTaskTitle !== undefined
          ? { title: options.initialTaskTitle }
          : {}),
      });
    }

    const state = foldAll(events, createInitialState());
    await options.store.appendEvents(options.sessionId, 0, events);

    const session = new ContextSession(ContextSession.newCore(state, 0), deps);
    await session.maybeAutoSnapshotUnlocked();
    await session.mirrorPlanUnlocked();
    return session;
  }

  static async resume<TWireRequest>(
    options: ResumeSessionOptions<TWireRequest>,
  ): Promise<ContextSession<TWireRequest>> {
    ContextSession.validateSnapshotInterval(options.snapshotIntervalEvents);
    const { state, lastSnapshotSeq } = await loadResumeState(
      options.store,
      options.sessionId,
    );

    return new ContextSession(
      ContextSession.newCore(state, lastSnapshotSeq),
      ContextSession.resolveDependencies(options),
    );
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

  /**
   * Writes the committed Living Plan to the PlanMirror, if any. Best-effort: the plan is
   * already committed, so a failed write never rejects the operation. It is reported
   * once per revision (`PlanMirrorWriteFailedAdvisory`, with the next `prepareRequest`,
   * unless a retry succeeds first) and retried before later operations: the next one,
   * then with doubling gaps (1, 2, 4, … operations) while it keeps failing.
   */
  private async mirrorPlanUnlocked(): Promise<void> {
    const plan = this.currentState.livingPlan;
    if (this.planMirror === undefined || plan === null) {
      return;
    }
    const core = this.core;
    try {
      await this.planMirror.write(plan);
    } catch (error) {
      if (core.mirrorFailedRevision === plan.revision) {
        core.mirrorRetryGap *= 2; // a retry failed: back off
      } else {
        const reason = error instanceof Error ? error.message : String(error);
        core.pendingAdvisories.push({
          kind: "PlanMirrorWriteFailedAdvisory",
          revision: plan.revision,
          error: reason,
          message: `Living Plan revision ${plan.revision} is committed but was not written to the PlanMirror (${reason}). The write is retried with later operations.`,
        });
        core.mirrorRetryGap = 1;
      }
      core.mirrorFailedRevision = plan.revision;
      core.mirrorRetryIn = core.mirrorRetryGap;
      return;
    }
    // Written: earlier failures are resolved, so they are no longer reported.
    core.mirrorFailedRevision = null;
    core.pendingAdvisories = core.pendingAdvisories.filter(
      (a) =>
        a.kind !== "PlanMirrorWriteFailedAdvisory" ||
        a.revision > plan.revision,
    );
  }

  /** Retries a failed PlanMirror write (the latest committed plan) when it is due. */
  private async retryMirrorUnlocked(): Promise<void> {
    if (this.core.mirrorFailedRevision === null) {
      return;
    }
    this.core.mirrorRetryIn -= 1;
    if (this.core.mirrorRetryIn <= 0) {
      await this.mirrorPlanUnlocked();
    }
  }

  /** The reported failures not yet handed to a `prepareRequest` result (and clears them). */
  private takePendingAdvisories(): readonly RequestAdvisory[] {
    return this.core.pendingAdvisories.splice(0);
  }

  get state(): CanonicalSessionState {
    return this.currentState;
  }

  inspect(): SessionInspection {
    return inspectSession(this.currentState);
  }

  async updateBudget(patch: Partial<BudgetConfig>): Promise<BudgetConfig> {
    patch = { ...patch };
    return this.enqueue(async () => {
      const nextBudget: BudgetConfig = {
        ...this.currentState.budget,
        ...patch,
      };
      const event: CanonicalEvent = {
        ...this.nextEventBase(),
        type: "BudgetUpdated",
        budget: nextBudget,
      };
      await this.commitEventsUnlocked([event]);
      return this.currentState.budget;
    });
  }

  async setApprovalMode(approvalMode: ApprovalMode): Promise<void> {
    return this.enqueue(() => {
      assertApprovalMode(approvalMode);
      return this.commitPolicyUpdateUnlocked({ approvalMode });
    });
  }

  async setColdCacheMode(coldCacheMode: ColdCacheMode): Promise<void> {
    return this.enqueue(() => {
      assertColdCacheMode(coldCacheMode);
      return this.commitPolicyUpdateUnlocked({ coldCacheMode });
    });
  }

  async setControllerMode(controllerMode: ControllerMode): Promise<void> {
    return this.enqueue(() =>
      this.commitPolicyUpdateUnlocked({ controllerMode }),
    );
  }

  private async commitPolicyUpdateUnlocked(policy: PolicyPatch): Promise<void> {
    const event: CanonicalEvent = {
      ...this.nextEventBase(),
      type: "PolicyUpdated",
      ...policy,
    };
    await this.commitEventsUnlocked([event]);
  }

  /**
   * A handle on the same session that prepares requests for `nextProvider`. Both handles
   * share one state and one operation queue, so either stays usable and their operations
   * run one at a time in call order (a switch never copies a state an in-flight operation
   * is about to replace). `GovernancePort` callbacks run outside the queue, so they may
   * call either handle.
   */
  switchProvider<TNextWire>(
    nextProvider: ProviderAdapter<TNextWire>,
  ): ContextSession<TNextWire> {
    return new ContextSession<TNextWire>(this.core, {
      sessionId: this.sessionId,
      store: this.store,
      provider: nextProvider,
      summarizer: this.summarizer,
      governance: this.governance,
      planMirror: this.planMirror,
      clock: this.clock,
      idGenerator: this.idGenerator,
      tokenCache: this.tokenCache,
      maskableTurnClassifier: this.maskableTurnClassifier,
      snapshotIntervalEvents: this.snapshotIntervalEvents,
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

  /** Envelope for the next event (draws its event id, then reads the clock unless given `timestamp`). */
  private nextEventBase(timestamp?: number): BaseCanonicalEvent {
    return nextEventBase(
      this.currentState,
      this.idGenerator,
      timestamp ?? this.clock,
    );
  }

  private currentSourceTaskId(): TaskId {
    return resolveSourceTaskId(this.currentState, SESSION_SOURCE_TASK_ID);
  }

  /**
   * Counts every text a pass needs (through the shared `TokenCache`) into a map owned by
   * that pass, so LRU eviction by another session sharing the cache (or by this pass
   * needing more texts than the cache holds) can't remove a count before it is read.
   */
  private async countForPass(
    texts: Iterable<string>,
    counts: Map<string, number> = new Map(),
  ): Promise<Map<string, number>> {
    for (const text of texts) {
      if (counts.has(text)) continue;
      counts.set(
        text,
        await this.tokenCache.count(this.tokenCacheKey, text, (t) =>
          this.provider.countTokens(t),
        ),
      );
    }
    return counts;
  }

  /** Synchronous lookup over a pass's counts (the cache is only a fallback). */
  private passLookup(
    counts: ReadonlyMap<string, number>,
  ): (text: string) => number {
    const cacheLookup = this.tokenCache.createSyncLookup(this.tokenCacheKey);
    return (text) => counts.get(text) ?? cacheLookup(text);
  }

  private async primeForCompilation(
    harnessHeader: HarnessHeader,
    pendingInput?: readonly TextBlock[],
  ): Promise<ReadonlyMap<string, number>> {
    return this.countForPass(
      collectCompilationCountTexts(
        this.currentState,
        harnessHeader,
        pendingInput,
        this.replayTexts(),
      ),
    );
  }

  /**
   * The adapter's `replayTexts` (texts it may send with a recorded turn beyond its
   * rendered text), bound, or `undefined` when it has none (review 2026-12-24 R3-03).
   */
  private replayTexts():
    | ((turn: AtomicTurnGroup) => readonly string[])
    | undefined {
    const provider = this.provider;
    return provider.replayTexts !== undefined
      ? (turn) => provider.replayTexts?.(turn) ?? []
      : undefined;
  }

  private async primeForStage1Masking(
    maskableTurnClassifier?: MaskableTurnClassifier,
  ): Promise<ReadonlyMap<string, number>> {
    const counts = collectStage1CountTexts(
      this.currentState,
      maskableTurnClassifier,
    );
    if (counts === null) return new Map();

    const pass = await this.countForPass(counts.rawTexts);
    if (counts.placeholderCount === 0) return pass;

    return this.countForPass(
      counts.placeholderTexts(this.passLookup(pass)),
      pass,
    );
  }

  private compileFromPrimedCache(
    harnessHeader: HarnessHeader,
    pendingInput: readonly TextBlock[] | undefined,
    now: number,
    acknowledgeColdCache: boolean,
    counts: ReadonlyMap<string, number>,
  ): CompileProjectionResult {
    const replayTexts = this.replayTexts();
    return compileProjection({
      state: this.currentState,
      harnessHeader,
      ...(pendingInput !== undefined ? { pendingInput } : {}),
      capabilities: this.provider.capabilities,
      modelId: this.provider.modelId,
      now,
      countTokens: this.passLookup(counts),
      acknowledgeColdCache,
      ...(replayTexts !== undefined ? { replayTexts } : {}),
    });
  }

  async prepareRequest(
    harnessHeader: HarnessHeader,
    pendingInput?: readonly TextBlock[],
    options: PrepareRequestOptions = {},
  ): Promise<PrepareRequestResult<TWireRequest>> {
    harnessHeader = deepClone(harnessHeader);
    pendingInput =
      pendingInput !== undefined ? deepClone(pendingInput) : undefined;
    options = { ...options };
    const result = await this.enqueue(() =>
      this.prepareRequestUnlocked(harnessHeader, pendingInput, options),
    );
    // Outside the queue, so the callback may call back into the session (either handle).
    if (
      result.status === "blocked" &&
      result.reason.kind === "BudgetConflict"
    ) {
      await this.governance?.presentBudgetConflict?.(result.reason);
    }
    // Taken last: if anything above throws, the failures stay for the next request.
    return {
      ...result,
      advisories: [...result.advisories, ...this.takePendingAdvisories()],
    };
  }

  private async prepareRequestUnlocked(
    harnessHeader: HarnessHeader,
    pendingInput: readonly TextBlock[] | undefined,
    options: PrepareRequestOptions,
  ): Promise<PrepareRequestResult<TWireRequest>> {
    const now = this.clock.now();
    const acknowledgeColdCache = options.acknowledgeColdCache ?? false;
    const autoCompact = options.autoCompact ?? true;

    const counts = await this.primeForCompilation(harnessHeader, pendingInput);
    let compiled = this.compileFromPrimedCache(
      harnessHeader,
      pendingInput,
      now,
      acknowledgeColdCache,
      counts,
    );

    if (
      autoCompact &&
      (this.needsThresholdRelief(compiled) ||
        isWorkingMaterialOverflow(compiled))
    ) {
      compiled = await this.relieveWorkingPressureUnlocked(
        compiled,
        harnessHeader,
        pendingInput,
        acknowledgeColdCache,
        options.maskableTurnClassifier,
      );
    }

    if (compiled.status === "blocked") {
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
      ...this.nextEventBase(telemetryNow),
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
  }

  /**
   * prepareRequest's automatic relief when the compiled request needs compaction or
   * overflows: Stage 1 masking first (cache-economics guarded unless overflowing), then
   * Stage 2 compaction if still needed, recompiling after each stage that changed state.
   */
  private async relieveWorkingPressureUnlocked(
    compiled: CompileProjectionResult,
    harnessHeader: HarnessHeader,
    pendingInput: readonly TextBlock[] | undefined,
    acknowledgeColdCache: boolean,
    classifierOverride: MaskableTurnClassifier | undefined,
  ): Promise<CompileProjectionResult> {
    const isHardOverflow = isWorkingMaterialOverflow(compiled);
    const ratio = this.provider.capabilities.cacheWriteToReadRatio;
    const classifier = classifierOverride ?? this.maskableTurnClassifier;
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
      const now = this.clock.now();
      const counts = await this.primeForCompilation(
        harnessHeader,
        pendingInput,
      );
      compiled = this.compileFromPrimedCache(
        harnessHeader,
        pendingInput,
        now,
        acknowledgeColdCache,
        counts,
      );
    }

    // Threshold-only relief runs Stage 2 only when it can get Zone 4 under the threshold;
    // an overflowing request compacts whatever it can.
    const stillNeedsStage2 =
      (this.needsThresholdRelief(compiled) &&
        stage1.stage1SkipReason !== "cache_write_unamortized" &&
        (await this.stage2CanReachThreshold(compiled))) ||
      isWorkingMaterialOverflow(compiled);

    // After a threshold-only failure, threshold-only Stage 2 waits out its cooldown and
    // the request carries the last failure's advisory; an overflowing request still runs it.
    if (stillNeedsStage2 && compiled.status === "ready") {
      const cooldown = this.core.stage2Cooldown;
      if (cooldown !== null && this.isCoolingDown(cooldown)) {
        return withAdvisory(
          compiled,
          compactionFailedAdvisory(
            compiled,
            cooldown.lastError,
            this.currentState,
          ),
        );
      }
    }

    if (stillNeedsStage2) {
      let stage2: CompactWorkingMaterialResult;
      try {
        stage2 = await this.compactWorkingMaterialUnlocked(
          { runStage1: false, runStage2: true },
          { tagSummarizerErrors: true },
        );
      } catch (error) {
        if (!(error instanceof Stage2SummarizerError)) {
          throw error;
        }
        // Needed only for the threshold: the request fits, so send it uncompacted and
        // say why. An overflowing request can't be sent, so the error still rejects.
        if (compiled.status !== "ready") {
          throw error.cause;
        }
        const failures = (this.core.stage2Cooldown?.failures ?? 0) + 1;
        this.core.stage2Cooldown = {
          failures,
          failedAt: this.clock.now(),
          cooldownMs: stage2CooldownMs(failures),
          lastError: error.cause,
        };
        return withAdvisory(
          compiled,
          compactionFailedAdvisory(compiled, error.cause, this.currentState),
        );
      }
      if (stage2.stage2SpansCompacted > 0) {
        const now = this.clock.now();
        const counts = await this.primeForCompilation(
          harnessHeader,
          pendingInput,
        );
        compiled = this.compileFromPrimedCache(
          harnessHeader,
          pendingInput,
          now,
          acknowledgeColdCache,
          counts,
        );
      }
    }
    return compiled;
  }

  /** True while `cooldown` lasts by the session clock (a clock set back ends it). */
  private isCoolingDown(cooldown: Stage2Cooldown): boolean {
    const now = this.clock.now();
    return (
      now >= cooldown.failedAt && now < cooldown.failedAt + cooldown.cooldownMs
    );
  }

  /**
   * Threshold relief is due when Zone 4's recorded working material passes
   * `compactionThreshold`; pending input is left out because relief can't compact it.
   * Stage 2 then runs only if it can get under the threshold (`stage2CanReachThreshold`),
   * so a large message, pending or recorded, never compacts the small turns before it.
   */
  private needsThresholdRelief(compiled: CompileProjectionResult): boolean {
    return (
      compiled.status === "ready" &&
      compiled.telemetry.zoneTokens.zone4WorkingMaterial >
        this.currentState.budget.compactionThreshold
    );
  }

  /**
   * True when Stage 2 can get Zone 4's working material under `compactionThreshold`, in
   * the best case: every span it would compact is removed and replaced by an empty
   * summary entry (the real summary text only costs more). Entries Stage 2 keeps
   * (in-place pins, the most recent turns, pinned turns, restored spans) count in full.
   */
  private async stage2CanReachThreshold(
    compiled: CompileProjectionResult,
  ): Promise<boolean> {
    const spans = planStage2CompactionSpans(this.currentState);
    // Each span turn's replay texts (counted with it in Zone 4) go with it (R3-03).
    const replayTexts = this.replayTexts();
    const removedTexts = spans.flatMap((span) =>
      span.turns.flatMap((turn) => [
        renderTurnGroupText(turn),
        ...(replayTexts?.(turn) ?? []),
      ]),
    );
    // One summary entry per span; its id is not drawn yet, so a stand-in id.
    const summaryEnvelope = renderWorkingEntryText({
      kind: "compaction_summary",
      compactionId: asCompactionId("comp-0"),
      summaryText: "",
      provenanceTurnIds: [],
      epistemicStatus: "derived",
    });
    const counts = await this.countForPass([...removedTexts, summaryEnvelope]);
    const removed = removedTexts.reduce(
      (sum, text) => sum + (counts.get(text) ?? 0),
      0,
    );
    const added = spans.length * (counts.get(summaryEnvelope) ?? 0);
    return (
      compiled.telemetry.zoneTokens.zone4WorkingMaterial - removed + added <
      this.currentState.budget.compactionThreshold
    );
  }

  async startTask(title?: string): Promise<TaskId> {
    return this.enqueue(() => this.startTaskUnlocked(title));
  }

  private async startTaskUnlocked(title?: string): Promise<TaskId> {
    assertTaskTitle(title);
    const taskId = asTaskId(this.idGenerator.next("task"));
    const event: CanonicalEvent = {
      ...this.nextEventBase(),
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
    // Copied at the call: the host may keep mutating its objects while this waits in the
    // queue or on the store, and the copy is what gets validated, folded and stored.
    const group = deepClone(turnGroup);
    const usage =
      usageTelemetry !== undefined ? deepClone(usageTelemetry) : undefined;
    return this.enqueue(() => this.recordTurnUnlocked(group, usage));
  }

  /** `turnGroup` and `usageTelemetry` are the session's own copies (see `recordTurn`). */
  private async recordTurnUnlocked(
    turnGroup: AtomicTurnGroup,
    usageTelemetry?: UsageTelemetry,
  ): Promise<void> {
    assertRecordableTurnGroup(turnGroup);
    const taskId = await this.ensureActiveTaskUnlocked();
    const event: CanonicalEvent = {
      ...this.nextEventBase(),
      type: "TurnRecorded",
      taskId,
      turnGroup,
      ...(usageTelemetry !== undefined ? { usageTelemetry } : {}),
    };
    await this.commitEventsUnlocked([event]);
  }

  /** Same as `recordTurn` (named for recording the model's reply). */
  recordResponse(
    assistantTurn: AtomicTurnGroup,
    usageTelemetry?: UsageTelemetry,
  ): Promise<void> {
    return this.recordTurn(assistantTurn, usageTelemetry);
  }

  /**
   * Withdraws recorded turns of the active task (a host revert retracted them) by
   * committing one `TurnsWithdrawn` event. The turns leave the task's working material,
   * archive, restore and masks, but stay in `state.turns` (marked `withdrawn`) so their
   * ids are never recorded again.
   *
   * A restored span (`restore`) whose `turnIds` include a withdrawn turn is skipped whole
   * from then on: its content is one string and cannot be partly stripped, so it is no
   * longer rendered, counted, used as a compaction barrier or inspected. It stays in
   * `state.restoredSpans`; the turns that remain can be restored again.
   *
   * Withdrawing every turn of a task and then closing it gives a stub whose ArchiveRef
   * restores nothing ("has no recorded turns to restore"), the same as closing a task
   * that recorded no turns.
   *
   * Rejects (nothing persisted) when `turnIds` is not a non-empty list of unique,
   * non-empty ids, when no task is active, or when the fold refuses the event: a turn is
   * unknown, belongs to another task, is already withdrawn, or was replaced by a Stage-2
   * compaction summary. Runs in the operation queue like `recordTurn`.
   */
  async withdrawTurns(turnIds: readonly TurnId[]): Promise<void> {
    const ids: unknown = Array.isArray(turnIds) ? [...turnIds] : turnIds;
    return this.enqueue(() => this.withdrawTurnsUnlocked(ids));
  }

  /** `turnIds` is the session's own copy (see `withdrawTurns`). */
  private async withdrawTurnsUnlocked(turnIds: unknown): Promise<void> {
    assertIdList(turnIds, "turnIds");
    const ids = turnIds as readonly TurnId[];
    if (ids.length === 0) {
      throw new InvariantViolationError(
        "turnIds must list at least one turn id.",
      );
    }
    const seen = new Set<TurnId>();
    for (const id of ids) {
      if (seen.has(id)) {
        throw new InvariantViolationError(
          `turnIds lists "${id}" more than once.`,
        );
      }
      seen.add(id);
    }
    const taskId = this.currentState.activeTaskId;
    if (taskId === null) {
      throw new InvariantViolationError(
        "Cannot withdraw turns: no task is active.",
      );
    }
    const event: CanonicalEvent = {
      ...this.nextEventBase(),
      type: "TurnsWithdrawn",
      taskId,
      turnIds: ids,
    };
    await this.commitEventsUnlocked([event]);
  }

  async pin(params: PinParams): Promise<PinId> {
    params = deepClone(params);
    return this.enqueue(async () => {
      assertPinKind(params.kind);
      assertProvenanceInput(params.provenance);
      const pinId = asPinId(this.idGenerator.next("pin"));
      const createdTaskId = this.currentSourceTaskId();
      const placement =
        this.currentState.activeTaskId !== null ? "in-place" : "consolidated";

      const event: CanonicalEvent = {
        ...this.nextEventBase(),
        type: "PinCreated",
        pinId,
        kind: params.kind,
        content: params.content,
        placement,
        provenance: buildPinProvenance(createdTaskId, params.provenance),
        createdTaskId,
        ...(params.actor !== undefined ? { actor: params.actor } : {}),
      };
      await this.commitEventsUnlocked([event]);
      return pinId;
    });
  }

  async proposePin(params: ProposePinParams): Promise<ProposalId> {
    params = deepClone(params);
    return this.enqueue(() => this.proposePinUnlocked(params));
  }

  private async proposePinUnlocked(
    params: ProposePinParams,
  ): Promise<ProposalId> {
    assertPinKind(params.kind);
    assertProvenanceInput(params.provenance);
    const proposalId = asProposalId(this.idGenerator.next("prop"));
    const createdTaskId = this.currentSourceTaskId();

    const event: CanonicalEvent = {
      ...this.nextEventBase(),
      type: "ProposalCreated",
      proposalId,
      payload: {
        kind: "pin",
        pinKind: params.kind,
        content: params.content,
      },
      provenance: buildPinProvenance(createdTaskId, params.provenance),
      createdTaskId,
    };
    await this.commitEventsUnlocked([event]);
    return proposalId;
  }

  async proposeDistilledPin(
    params: ProposeDistilledPinParams,
  ): Promise<ProposalId> {
    params = deepClone(params);
    return this.enqueue(async () => {
      assertProvenanceInput(params.provenance);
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
    options = options !== undefined ? deepClone(options) : undefined;
    return this.enqueue(async () => {
      assertProvenanceInput(options?.provenance);
      if (options?.replacesLessonIds !== undefined) {
        assertIdList(options.replacesLessonIds, "replacesLessonIds");
      }
      const proposalId = asProposalId(this.idGenerator.next("prop"));
      const createdTaskId = this.currentSourceTaskId();

      const event: CanonicalEvent = {
        ...this.nextEventBase(),
        type: "ProposalCreated",
        proposalId,
        payload: {
          kind: "lesson",
          content,
          ...(options?.replacesLessonIds !== undefined
            ? { replacesLessonIds: [...options.replacesLessonIds] }
            : {}),
        },
        provenance: buildSourceProvenance(createdTaskId, options?.provenance),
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
    provenance = provenance !== undefined ? deepClone(provenance) : undefined;
    return this.enqueue(async () => {
      assertProvenanceInput(provenance);
      const proposalId = asProposalId(this.idGenerator.next("prop"));
      const createdTaskId = this.currentSourceTaskId();

      const event: CanonicalEvent = {
        ...this.nextEventBase(),
        type: "ProposalCreated",
        proposalId,
        payload: {
          kind: "plan",
          content,
          reason,
        },
        provenance: buildSourceProvenance(createdTaskId, provenance),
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
    // Copied at the call, so the counted lesson text and the stored artifact agree.
    const ownEdits = edits !== undefined ? deepClone(edits) : undefined;
    return this.enqueue(async () => {
      const proposal = requirePendingProposal(this.currentState, proposalId);
      const lessonTokenCount =
        proposal.payload.kind === "lesson"
          ? await this.tokenCache.count(
              this.tokenCacheKey,
              approvedLessonContent(proposal.payload, ownEdits),
              (t) => this.provider.countTokens(t),
            )
          : undefined;
      const appliedArtifact = planApprovedArtifact({
        state: this.currentState,
        proposal,
        edits: ownEdits,
        idGenerator: this.idGenerator,
        ...(lessonTokenCount !== undefined ? { lessonTokenCount } : {}),
      });

      const event: CanonicalEvent = {
        ...this.nextEventBase(),
        type: "ProposalResolved",
        proposalId,
        decision: "approved",
        appliedArtifact,
      };
      await this.commitEventsUnlocked([event]);

      if (proposal.payload.kind === "plan") {
        await this.mirrorPlanUnlocked();
      }
    });
  }

  async rejectProposal(proposalId: ProposalId): Promise<void> {
    return this.enqueue(async () => {
      const event: CanonicalEvent = {
        ...this.nextEventBase(),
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
    options = options !== undefined ? { ...options } : undefined;
    return this.enqueue(async () => {
      const event: CanonicalEvent = {
        ...this.nextEventBase(),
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
    replacement = deepClone(replacement);
    return this.enqueue(async () => {
      assertPinKind(replacement.kind);
      assertProvenanceInput(replacement.provenance);
      const newPinId = asPinId(this.idGenerator.next("pin"));
      const createdTaskId = this.currentSourceTaskId();

      const event: CanonicalEvent = {
        ...this.nextEventBase(),
        type: "PinSuperseded",
        oldPinId,
        newPinId,
        newPinKind: replacement.kind,
        newContent: replacement.content,
        provenance: buildPinProvenance(createdTaskId, replacement.provenance),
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
        ...this.nextEventBase(),
        type: "PlanUpdated",
        content,
        reason,
        sourceTaskId: this.currentSourceTaskId(),
        ...(sourceTurnId !== undefined ? { sourceTurnId } : {}),
      };
      await this.commitEventsUnlocked([event]);
      await this.mirrorPlanUnlocked();
    });
  }

  async addLesson(
    content: string,
    options?: AddLessonOptions,
  ): Promise<LessonId> {
    options = options !== undefined ? deepClone(options) : undefined;
    return this.enqueue(async () => {
      const lessonId = asLessonId(this.idGenerator.next("lesson"));
      const tokenCount = await this.tokenCache.count(
        this.tokenCacheKey,
        content,
        (t) => this.provider.countTokens(t),
      );
      const event: CanonicalEvent = {
        ...this.nextEventBase(),
        type: "LessonAdded",
        lessonId,
        content,
        tokenCount,
        sourceTaskId: this.currentSourceTaskId(),
        ...(options?.provenance !== undefined
          ? { provenance: deepClone(options.provenance) }
          : {}),
        ...(options?.replacesLessonIds !== undefined
          ? { replacesLessonIds: [...options.replacesLessonIds] }
          : {}),
      };
      await this.commitEventsUnlocked([event]);
      return lessonId;
    });
  }

  async compactWorkingMaterial(
    options?: CompactWorkingMaterialOptions,
  ): Promise<CompactWorkingMaterialResult> {
    options = options !== undefined ? deepClone(options) : undefined;
    return this.enqueue(() => this.compactWorkingMaterialUnlocked(options));
  }

  private async compactWorkingMaterialUnlocked(
    options?: CompactWorkingMaterialOptions,
    internal: { readonly tagSummarizerErrors?: boolean } = {},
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
      const counts = await this.primeForStage1Masking(effectiveClassifier);
      const maskPlan = planStage1MaskBatch({
        state: this.currentState,
        countTokens: this.passLookup(counts),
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
          let result: Awaited<ReturnType<SummarizationPort["compactSpan"]>>;
          try {
            result = await this.summarizer.compactSpan({
              turns: span.turns,
              turnIds: span.turnIds,
            });
          } catch (error) {
            throw internal.tagSummarizerErrors === true
              ? new Stage2SummarizerError(error)
              : error;
          }
          const compactionEvent = buildCompactionEvent({
            state: workingState,
            span,
            summaryText: result.summary,
            idGenerator: this.idGenerator,
            now: this.clock.now(),
          });
          workingState = fold(workingState, compactionEvent);
          events.push(compactionEvent);
        }
        await this.commitEventsUnlocked(events);
        stage2SpansCompacted = events.length;
        // The summarizer works again: automatic Stage 2 needs no more pause.
        this.core.stage2Cooldown = null;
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
    options = { ...options };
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
    options = options !== undefined ? deepClone(options) : undefined;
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
    // Read at the call (the call may wait in the queue).
    const includeStubs = options?.includeStubs === true;
    const approved = options?.approved;
    if (approved !== undefined) {
      // Decided by the caller: draft and (if approved) commit in one queued step.
      return this.enqueue(async () => {
        const { draft, diff } =
          await this.draftConsolidationUnlocked(includeStubs);
        return approved
          ? this.commitConsolidationUnlocked(draft, diff)
          : { committed: false, diff };
      });
    }

    // Asking the person: draft in one queued step, ask outside the queue (so the callback
    // may call back into the session, and an unanswered prompt blocks nothing else), then
    // commit in another queued step. If the drafted sources changed meanwhile (another
    // operation, or an overlapping consolidatePins that committed first), the commit
    // rejects with StaleConsolidationError and commits nothing.
    const { draft, diff } = await this.enqueue(() =>
      this.draftConsolidationUnlocked(includeStubs),
    );
    // What the person is shown: a copy, so the callback can't change what is checked
    // and committed. The ids valid at draft time are kept privately.
    const shown = {
      pinIds: new Set<PinId>(diff.beforePins.map((p) => p.pinId)),
      stubIds: new Set<StubId>(diff.beforeStubs.map((st) => st.stubId)),
    };
    const isApproved =
      (await this.governance?.presentConsolidationDiff?.(deepClone(diff))) ??
      false;
    if (!isApproved) {
      return { committed: false, diff };
    }
    return this.enqueue(() => {
      this.assertConsolidationDraftCurrent(draft, shown);
      return this.commitConsolidationUnlocked(draft, diff);
    });
  }

  private async draftConsolidationUnlocked(includeStubs: boolean): Promise<{
    readonly draft: ConsolidationDraft;
    readonly diff: ConsolidationDiff;
  }> {
    const { activePins, activeStubs } = selectConsolidationSources(
      this.currentState,
      includeStubs,
    );
    const rawDraft = await this.summarizer.draftConsolidation({
      activePins,
      ...(activeStubs !== undefined ? { taskStubs: activeStubs } : {}),
    });
    const draft = normalizeConsolidationDraft(rawDraft, includeStubs);
    return { draft, diff: buildConsolidationDiff(this.currentState, draft) };
  }

  /**
   * Checks an approved draft against the state at commit. Every source pin and stub it
   * names must have been valid when it was drafted (`shown`: else an
   * InvariantViolationError, as on the `approved: true` path, so nothing the person was
   * not shown is merged); one that was valid then but not now throws
   * `StaleConsolidationError` (the state changed while the person decided).
   */
  private assertConsolidationDraftCurrent(
    draft: ConsolidationDraft,
    shown: {
      readonly pinIds: ReadonlySet<PinId>;
      readonly stubIds: ReadonlySet<StubId>;
    },
  ): void {
    const pinIds = [...new Set(draft.mergedPins.flatMap((m) => m.mergedFrom))];
    const stubIds = [...new Set(draft.rangeStub?.rolledUpStubIds ?? [])];
    for (const pinId of pinIds) {
      if (!shown.pinIds.has(pinId)) {
        throw new InvariantViolationError(
          `Cannot consolidate pin "${pinId}": it was not an active consolidated Zone 3 pin when the draft was made.`,
        );
      }
    }
    for (const stubId of stubIds) {
      if (!shown.stubIds.has(stubId)) {
        throw new InvariantViolationError(
          `Cannot roll up stub "${stubId}": it was not an active stub when the draft was made.`,
        );
      }
    }
    const stalePinIds = pinIds.filter((pinId) => {
      const pin = this.currentState.pins.get(pinId);
      return (
        pin === undefined ||
        pin.status !== "active" ||
        pin.placement !== "consolidated"
      );
    });
    const staleStubIds = stubIds.filter(
      (stubId) => this.currentState.stubs.get(stubId)?.status !== "active",
    );
    if (stalePinIds.length > 0 || staleStubIds.length > 0) {
      throw new StaleConsolidationError({ stalePinIds, staleStubIds });
    }
  }

  private async commitConsolidationUnlocked(
    draft: ConsolidationDraft,
    diff: ConsolidationDiff,
  ): Promise<ConsolidatePinsResult> {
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
  }

  exportHandoff(filter?: HandoffFilter): HandoffBundle {
    return exportHandoffPure(this.currentState, filter, this.clock.now());
  }

  async ingestHandoff(
    bundle: HandoffBundle,
    options?: IngestHandoffSessionOptions,
  ): Promise<IngestHandoffResult> {
    // Every caller object is copied when the call is made, here and in every other
    // queued method: it may wait in the queue, and what is used must be what was passed.
    bundle = deepClone(bundle);
    options = options !== undefined ? { ...options } : undefined;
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
