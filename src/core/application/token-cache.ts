import { sha256Hex } from "../compiler/fingerprint.js";
import { InvariantViolationError } from "../domain/errors.js";

export type TokenCounterFn = (text: string) => number | Promise<number>;

export class TokenCache {
  private readonly byModel = new Map<string, Map<string, number>>();

  private getModelMap(modelId: string): Map<string, number> {
    let modelMap = this.byModel.get(modelId);
    if (modelMap === undefined) {
      modelMap = new Map();
      this.byModel.set(modelId, modelMap);
    }
    return modelMap;
  }

  async count(
    modelId: string,
    text: string,
    counter: TokenCounterFn,
  ): Promise<number> {
    const modelMap = this.getModelMap(modelId);
    const key = sha256Hex(text);
    const cached = modelMap.get(key);
    if (cached !== undefined) {
      return cached;
    }
    const computed = await counter(text);
    if (!Number.isFinite(computed) || computed < 0) {
      throw new InvariantViolationError(
        `Token counter returned invalid token count ${computed} for model "${modelId}".`,
      );
    }
    modelMap.set(key, computed);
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
      if (modelMap.has(key) || seenKeys.has(key)) {
        continue;
      }
      seenKeys.add(key);
      const computed = await counter(text);
      if (!Number.isFinite(computed) || computed < 0) {
        throw new InvariantViolationError(
          `Token counter returned invalid token count ${computed} for model "${modelId}".`,
        );
      }
      modelMap.set(key, computed);
    }
  }

  createSyncLookup(
    modelId: string,
    fallbackCounter?: (text: string) => number,
  ): (text: string) => number {
    const modelMap = this.getModelMap(modelId);
    return (text: string): number => {
      const key = sha256Hex(text);
      const cached = modelMap.get(key);
      if (cached !== undefined) {
        return cached;
      }
      if (fallbackCounter !== undefined) {
        const computed = fallbackCounter(text);
        modelMap.set(key, computed);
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
    for (const map of this.byModel.values()) {
      total += map.size;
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
