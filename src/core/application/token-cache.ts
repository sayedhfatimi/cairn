import { sha256Hex } from "../compiler/sha256.js";
import { InvariantViolationError } from "../domain/errors.js";

export type TokenCounterFn = (text: string) => number | Promise<number>;

export interface TokenCacheOptions {
  /** Maximum cached entries per model namespace before LRU eviction (default 10,000). */
  readonly maxEntriesPerModel?: number;
}

const DEFAULT_MAX_ENTRIES_PER_MODEL = 10_000;

export class TokenCache {
  private readonly byModel = new Map<string, Map<string, number>>();
  private readonly maxEntriesPerModel: number;

  constructor(options: TokenCacheOptions = {}) {
    const limit = options.maxEntriesPerModel ?? DEFAULT_MAX_ENTRIES_PER_MODEL;
    if (!Number.isInteger(limit) || limit < 1) {
      throw new InvariantViolationError(
        `TokenCache maxEntriesPerModel must be a positive integer (got ${String(limit)}).`,
      );
    }
    this.maxEntriesPerModel = limit;
  }

  private getModelMap(modelId: string): Map<string, number> {
    let modelMap = this.byModel.get(modelId);
    if (modelMap === undefined) {
      modelMap = new Map();
      this.byModel.set(modelId, modelMap);
    }
    return modelMap;
  }

  private setWithLru(
    modelMap: Map<string, number>,
    key: string,
    value: number,
  ): void {
    if (modelMap.has(key)) {
      modelMap.delete(key);
    } else if (modelMap.size >= this.maxEntriesPerModel) {
      const oldestKey = modelMap.keys().next().value;
      if (oldestKey !== undefined) {
        modelMap.delete(oldestKey);
      }
    }
    modelMap.set(key, value);
  }

  private getWithLru(
    modelMap: Map<string, number>,
    key: string,
  ): number | undefined {
    const cached = modelMap.get(key);
    if (cached !== undefined) {
      modelMap.delete(key);
      modelMap.set(key, cached);
    }
    return cached;
  }

  private assertValidCount(computed: number, modelId: string): void {
    if (!Number.isFinite(computed) || computed < 0) {
      throw new InvariantViolationError(
        `Token counter returned invalid token count ${computed} for model "${modelId}".`,
      );
    }
  }

  async count(
    modelId: string,
    text: string,
    counter: TokenCounterFn,
  ): Promise<number> {
    const modelMap = this.getModelMap(modelId);
    const key = sha256Hex(text);
    const cached = this.getWithLru(modelMap, key);
    if (cached !== undefined) {
      return cached;
    }
    const computed = await counter(text);
    this.assertValidCount(computed, modelId);
    this.setWithLru(modelMap, key, computed);
    return computed;
  }

  async prime(
    modelId: string,
    texts: Iterable<string>,
    counter: TokenCounterFn,
  ): Promise<void> {
    const modelMap = this.getModelMap(modelId);
    const seenKeys = new Set<string>();
    for (const text of texts) {
      const key = sha256Hex(text);
      if (modelMap.has(key)) {
        this.getWithLru(modelMap, key);
        continue;
      }
      if (seenKeys.has(key)) {
        continue;
      }
      seenKeys.add(key);
      const computed = await counter(text);
      this.assertValidCount(computed, modelId);
      this.setWithLru(modelMap, key, computed);
    }
  }

  createSyncLookup(
    modelId: string,
    fallbackCounter?: (text: string) => number,
  ): (text: string) => number {
    const modelMap = this.getModelMap(modelId);
    return (text: string): number => {
      const key = sha256Hex(text);
      const cached = this.getWithLru(modelMap, key);
      if (cached !== undefined) {
        return cached;
      }
      if (fallbackCounter !== undefined) {
        const computed = fallbackCounter(text);
        this.assertValidCount(computed, modelId);
        this.setWithLru(modelMap, key, computed);
        return computed;
      }
      throw new InvariantViolationError(
        `TokenCache miss for model "${modelId}": text was not primed before synchronous compilation.`,
      );
    };
  }

  size(modelId?: string): number {
    if (modelId !== undefined) {
      return this.byModel.get(modelId)?.size ?? 0;
    }
    let total = 0;
    for (const modelMap of this.byModel.values()) {
      total += modelMap.size;
    }
    return total;
  }

  clear(modelId?: string): void {
    if (modelId !== undefined) {
      this.byModel.delete(modelId);
      return;
    }
    this.byModel.clear();
  }
}
