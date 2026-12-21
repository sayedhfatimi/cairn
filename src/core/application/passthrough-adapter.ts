import type { RequestProjection } from "../compiler/projection.js";
import { inferCacheWriteToReadRatio } from "../domain/cache-pricing.js";
import type {
  ProviderAdapter,
  ProviderCapabilities,
} from "../ports/provider-adapter.js";

export interface ProjectionPassthroughAdapterOptions<
  TId extends string = string,
> {
  readonly id: TId;
  readonly modelId: string;
  /** Default `200_000`. */
  readonly maxContextWindow?: number;
  /** Default 5 minutes. */
  readonly cacheTTLMs?: number;
  /** Default `true`. */
  readonly supportsExplicitCacheBreakpoints?: boolean;
  /** Default `inferCacheWriteToReadRatio(modelId)`. */
  readonly cacheWriteToReadRatio?: number;
}

/**
 * `ProviderAdapter` for hosts that own wire serialization themselves: `serialize()`
 * returns the 4-zone `RequestProjection` unchanged and tokens are estimated at
 * ~4 characters per token (minimum 1).
 */
export class ProjectionPassthroughAdapter<TId extends string = string>
  implements ProviderAdapter<RequestProjection>
{
  readonly id: TId;
  readonly modelId: string;
  readonly capabilities: ProviderCapabilities;

  constructor(options: ProjectionPassthroughAdapterOptions<TId>) {
    this.id = options.id;
    this.modelId = options.modelId;
    this.capabilities = {
      maxContextWindow: options.maxContextWindow ?? 200_000,
      cacheTTLMs: options.cacheTTLMs ?? 5 * 60 * 1_000,
      supportsExplicitCacheBreakpoints:
        options.supportsExplicitCacheBreakpoints ?? true,
      cacheWriteToReadRatio:
        options.cacheWriteToReadRatio ??
        inferCacheWriteToReadRatio(options.modelId),
    };
  }

  countTokens(text: string): number {
    return Math.max(1, Math.ceil(text.length / 4));
  }

  serialize(projection: RequestProjection): RequestProjection {
    return projection;
  }
}
