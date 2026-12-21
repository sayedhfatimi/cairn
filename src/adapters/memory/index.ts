import {
  type BudgetConflict,
  type CanonicalEvent,
  type ColdCacheAction,
  type ColdCacheAdvisory,
  type ColdCacheConfirmation,
  type CompactSpanInput,
  type CompactSpanResult,
  ConcurrencyConflictError,
  type ConsolidationDiff,
  type ConsolidationDraft,
  type ConsolidationDraftInput,
  canonicalStringify,
  type DistillPinInput,
  type DistillPinResult,
  type GovernancePort,
  type LivingPlan,
  type LoadEventsOptions,
  type PlanMirror,
  type PrimaryCacheBreakpoint,
  type Proposal,
  type ProposalDecision,
  type ProviderAdapter,
  type ProviderCapabilities,
  type RequestProjection,
  type SessionId,
  type SessionStateSnapshot,
  type SessionStore,
  type SummarizationPort,
  type WorkingMaterialEntry,
} from "../../core/index.js";
import { estimateTokensByChars } from "../shared/wire.js";

export const MEMORY_ADAPTER_ID = "memory" as const;

/** Default `capabilities.maxContextWindow` when `maxContextWindow` is not set. */
const DEFAULT_MAX_CONTEXT_WINDOW = 100_000;

/** Default `capabilities.cacheTTLMs` when `cacheTTLMs` is not set. */
const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1_000;

/** MockProviderAdapter defaults for `id` and `modelId`. */
const DEFAULT_MOCK_PROVIDER_ID = "mock-provider";
const DEFAULT_MOCK_MODEL_ID = "mock-model-v1";

/** DeterministicSummarizer.distillPin cap: longer text is cut to 157 chars plus "...". */
const DETERMINISTIC_DISTILL_MAX_CHARS = 160;

export class InMemorySessionStore implements SessionStore {
  private readonly streams = new Map<SessionId, CanonicalEvent[]>();
  private readonly snapshots = new Map<SessionId, SessionStateSnapshot>();

  async exists(sessionId: SessionId): Promise<boolean> {
    return this.streams.has(sessionId);
  }

  async loadEvents(
    sessionId: SessionId,
    options?: LoadEventsOptions,
  ): Promise<readonly CanonicalEvent[]> {
    const existing = this.streams.get(sessionId);
    if (existing === undefined) {
      return [];
    }
    const afterSeq = options?.afterSeq;
    const filtered =
      afterSeq !== undefined
        ? existing.filter((e) => e.seq > afterSeq)
        : existing;
    return filtered.map((e) => structuredClone(e));
  }

  async appendEvents(
    sessionId: SessionId,
    expectedSeq: number,
    events: readonly CanonicalEvent[],
  ): Promise<void> {
    const current = this.streams.get(sessionId) ?? [];
    const actualSeq = current.length;
    if (actualSeq !== expectedSeq) {
      throw new ConcurrencyConflictError(sessionId, expectedSeq, actualSeq);
    }
    if (events.length === 0) {
      return;
    }
    const next = [...current, ...events.map((e) => structuredClone(e))];
    this.streams.set(sessionId, next);
  }

  async loadSnapshot(
    sessionId: SessionId,
  ): Promise<SessionStateSnapshot | null> {
    const snap = this.snapshots.get(sessionId);
    return snap !== undefined ? structuredClone(snap) : null;
  }

  async saveSnapshot(snapshot: SessionStateSnapshot): Promise<void> {
    const existing = this.snapshots.get(snapshot.sessionId);
    if (existing !== undefined && existing.seq > snapshot.seq) {
      return;
    }
    this.snapshots.set(snapshot.sessionId, structuredClone(snapshot));
  }

  clear(): void {
    this.streams.clear();
    this.snapshots.clear();
  }
}

export interface MockWireRequest {
  readonly modelId: string;
  readonly systemPrefixJson: string;
  readonly primaryCacheBreakpoint: PrimaryCacheBreakpoint;
  readonly workingMaterial: readonly WorkingMaterialEntry[];
  readonly prefixFingerprint: string;
}

export interface MockProviderOptions {
  readonly id?: string;
  readonly modelId?: string;
  readonly maxContextWindow?: number;
  readonly cacheTTLMs?: number;
  readonly supportsExplicitCacheBreakpoints?: boolean;
  readonly countTokens?: (text: string) => number | Promise<number>;
}

export class MockProviderAdapter implements ProviderAdapter<MockWireRequest> {
  readonly id: string;
  readonly modelId: string;
  readonly capabilities: ProviderCapabilities;
  private readonly counter: (text: string) => number | Promise<number>;
  countCalls = 0;

  constructor(options: MockProviderOptions = {}) {
    this.id = options.id ?? DEFAULT_MOCK_PROVIDER_ID;
    this.modelId = options.modelId ?? DEFAULT_MOCK_MODEL_ID;
    this.capabilities = {
      maxContextWindow: options.maxContextWindow ?? DEFAULT_MAX_CONTEXT_WINDOW,
      cacheTTLMs: options.cacheTTLMs ?? DEFAULT_CACHE_TTL_MS,
      supportsExplicitCacheBreakpoints:
        options.supportsExplicitCacheBreakpoints ?? true,
    };
    this.counter = options.countTokens ?? estimateTokensByChars;
  }

  countTokens(text: string): number | Promise<number> {
    this.countCalls += 1;
    return this.counter(text);
  }

  serialize(projection: RequestProjection): MockWireRequest {
    const systemPrefixJson = canonicalStringify({
      zone1: projection.zone1Header,
      zone2: projection.zone2LivingPlan,
      zone3:
        projection.zone3Survivors === null
          ? null
          : {
              activePins: projection.zone3Survivors.activePins.map((p) => ({
                pinId: p.pinId,
                kind: p.kind,
                content: p.content,
                ...(p.authority === "model_autonomous"
                  ? { authority: p.authority }
                  : {}),
              })),
              activeLessons: projection.zone3Survivors.activeLessons.map(
                (l) => ({
                  lessonId: l.lessonId,
                  content: l.content,
                }),
              ),
              taskStubs: projection.zone3Survivors.taskStubs.map((s) => ({
                stubId: s.stubId,
                outcome: s.outcome,
                summaryLine: s.summaryLine,
                archiveRefs: s.archiveRefs,
                ...(s.authority === "model_autonomous"
                  ? { authority: s.authority }
                  : {}),
              })),
            },
    });
    return {
      modelId: this.modelId,
      systemPrefixJson,
      primaryCacheBreakpoint: projection.primaryCacheBreakpoint,
      workingMaterial: projection.zone4WorkingMaterial,
      prefixFingerprint: projection.prefixFingerprint,
    };
  }
}

export interface DeterministicSummarizerOptions {
  readonly onCompactSpan?: (
    input: CompactSpanInput,
  ) => CompactSpanResult | Promise<CompactSpanResult>;
  readonly onDistillPin?: (
    input: DistillPinInput,
  ) => DistillPinResult | Promise<DistillPinResult>;
  readonly onDraftConsolidation?: (
    input: ConsolidationDraftInput,
  ) => ConsolidationDraft | Promise<ConsolidationDraft>;
}

export class DeterministicSummarizer implements SummarizationPort {
  /** Every call in order, discriminated by `op`. */
  readonly calls: (
    | { readonly op: "compactSpan"; readonly input: CompactSpanInput }
    | { readonly op: "distillPin"; readonly input: DistillPinInput }
    | {
        readonly op: "draftConsolidation";
        readonly input: ConsolidationDraftInput;
      }
  )[] = [];

  private readonly options: DeterministicSummarizerOptions;

  constructor(options: DeterministicSummarizerOptions = {}) {
    this.options = options;
  }

  async compactSpan(input: CompactSpanInput): Promise<CompactSpanResult> {
    this.calls.push({ op: "compactSpan", input });
    if (this.options.onCompactSpan !== undefined) {
      return await this.options.onCompactSpan(input);
    }
    return {
      summary: `Compacted ${input.turnIds.length} turn(s): ${input.turnIds.join(", ")}`,
    };
  }

  async distillPin(input: DistillPinInput): Promise<DistillPinResult> {
    this.calls.push({ op: "distillPin", input });
    if (this.options.onDistillPin !== undefined) {
      return await this.options.onDistillPin(input);
    }
    const trimmed = input.sourceText.trim();
    return {
      content:
        trimmed.length > DETERMINISTIC_DISTILL_MAX_CHARS
          ? `${trimmed.slice(0, DETERMINISTIC_DISTILL_MAX_CHARS - 3)}...`
          : trimmed,
    };
  }

  async draftConsolidation(
    input: ConsolidationDraftInput,
  ): Promise<ConsolidationDraft> {
    this.calls.push({ op: "draftConsolidation", input });
    if (this.options.onDraftConsolidation !== undefined) {
      return await this.options.onDraftConsolidation(input);
    }
    const mergedContent = input.activePins.map((p) => p.content).join(" | ");
    const mergedFrom = input.activePins.map((p) => p.pinId);
    const draft: ConsolidationDraft = {
      mergedPins: [{ content: mergedContent, mergedFrom }],
      ...(input.taskStubs !== undefined && input.taskStubs.length > 1
        ? {
            rangeStub: {
              summaryLine: `Rolled up ${input.taskStubs.length} tasks`,
              rolledUpStubIds: input.taskStubs.map((s) => s.stubId),
            },
          }
        : {}),
      rationale: `Consolidated ${input.activePins.length} pins`,
    };
    return draft;
  }
}

export interface ScriptedGovernanceOptions {
  readonly approveConsolidation?: boolean;
  readonly proposalDecisions?: (
    proposals: readonly Proposal[],
  ) => readonly ProposalDecision[];
  readonly coldCacheAction?: ColdCacheAction;
}

export class ScriptedGovernancePort implements GovernancePort {
  readonly presentedProposals: (readonly Proposal[])[] = [];
  readonly presentedDiffs: ConsolidationDiff[] = [];
  readonly presentedConflicts: BudgetConflict[] = [];
  readonly presentedColdCacheAdvisories: (
    | ColdCacheAdvisory
    | ColdCacheConfirmation
  )[] = [];

  private readonly options: ScriptedGovernanceOptions;

  constructor(options: ScriptedGovernanceOptions = {}) {
    this.options = options;
  }

  async presentProposals(
    proposals: readonly Proposal[],
  ): Promise<readonly ProposalDecision[]> {
    this.presentedProposals.push(proposals);
    if (this.options.proposalDecisions !== undefined) {
      return this.options.proposalDecisions(proposals);
    }
    return [];
  }

  async presentConsolidationDiff(diff: ConsolidationDiff): Promise<boolean> {
    this.presentedDiffs.push(diff);
    return this.options.approveConsolidation ?? false;
  }

  async presentBudgetConflict(conflict: BudgetConflict): Promise<void> {
    this.presentedConflicts.push(conflict);
  }

  async presentColdCacheAdvisory(
    advisory: ColdCacheAdvisory | ColdCacheConfirmation,
  ): Promise<ColdCacheAction> {
    this.presentedColdCacheAdvisories.push(advisory);
    return this.options.coldCacheAction ?? "proceed";
  }
}

export class InMemoryPlanMirror implements PlanMirror {
  private content: string | null;
  readonly writes: LivingPlan[] = [];

  constructor(initialContent: string | null = null) {
    this.content = initialContent;
  }

  async read(): Promise<string | null> {
    return this.content;
  }

  async write(plan: LivingPlan): Promise<void> {
    this.content = plan.content;
    this.writes.push(plan);
  }
}

export class ManualClock {
  private currentMs: number;

  constructor(startMs = 1_000) {
    this.currentMs = startMs;
  }

  now(): number {
    return this.currentMs;
  }

  advance(deltaMs: number): number {
    this.currentMs += deltaMs;
    return this.currentMs;
  }

  set(timestampMs: number): void {
    this.currentMs = timestampMs;
  }
}
