import {
  canonicalStringify,
  type PrimaryCacheBreakpoint,
  type ProviderAdapter,
  type ProviderCapabilities,
  type RequestProjection,
  type WorkingMaterialEntry,
} from "../../core/index.js";
import { estimateTokensByChars } from "../shared/wire.js";

/** Default `capabilities.maxContextWindow` when `maxContextWindow` is not set. */
const DEFAULT_MAX_CONTEXT_WINDOW = 100_000;

/** Default `capabilities.cacheTTLMs` when `cacheTTLMs` is not set. */
const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1_000;

/** MockProviderAdapter defaults for `id` and `modelId`. */
const DEFAULT_MOCK_PROVIDER_ID = "mock-provider";
const DEFAULT_MOCK_MODEL_ID = "mock-model-v1";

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
