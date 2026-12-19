import type { RequestProjection } from "../compiler/projection.js";

export interface ProviderCapabilities {
  readonly maxContextWindow: number;
  readonly cacheTTLMs: number;
  readonly supportsExplicitCacheBreakpoints: boolean;
}

export interface ProviderAdapter<TWireRequest = unknown> {
  readonly id: string;
  readonly modelId: string;
  readonly capabilities: ProviderCapabilities;
  countTokens(text: string): number | Promise<number>;
  serialize(projection: RequestProjection): TWireRequest;
  validateWireRequest?(request: TWireRequest): readonly string[];
}
