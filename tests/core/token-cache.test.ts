import { describe, expect, test } from "bun:test";
import { TokenCache } from "../../src/core/application/token-cache.js";
import { InvariantViolationError } from "../../src/core/domain/errors.js";

describe("TokenCache (per-model content-addressed token counting)", () => {
  test("counts each distinct text at most once per modelId (sync and async counters)", async () => {
    const cache = new TokenCache();
    let syncCalls = 0;
    const syncCounter = (text: string): number => {
      syncCalls += 1;
      return Math.ceil(text.length / 4);
    };

    const a1 = await cache.count("claude-sonnet", "hello world!", syncCounter);
    const a2 = await cache.count("claude-sonnet", "hello world!", syncCounter);
    expect(a1).toBe(3);
    expect(a2).toBe(3);
    expect(syncCalls).toBe(1);

    // Switching model recomputes cleanly with the new model's counter
    let asyncCalls = 0;
    const asyncCounter = async (text: string): Promise<number> => {
      asyncCalls += 1;
      return text.length;
    };

    await cache.prime(
      "gpt-5",
      ["hello world!", "hello world!", "second block"],
      asyncCounter,
    );
    expect(asyncCalls).toBe(2);

    const lookupSonnet = cache.createSyncLookup("claude-sonnet");
    const lookupGpt = cache.createSyncLookup("gpt-5");
    expect(lookupSonnet("hello world!")).toBe(3);
    expect(lookupGpt("hello world!")).toBe(12);
    expect(lookupGpt("second block")).toBe(12);
  });

  test("throws InvariantViolationError on unprimed sync lookup without fallback", () => {
    const cache = new TokenCache();
    const lookup = cache.createSyncLookup("m1");
    expect(() => lookup("never counted")).toThrow(InvariantViolationError);
  });

  test("supports fallback sync counter and per-model clear()", async () => {
    const cache = new TokenCache();
    await cache.count("m1", "abcd", () => 1);
    await cache.count("m2", "abcd", () => 2);
    expect(cache.size()).toBe(2);
    expect(cache.size("m1")).toBe(1);

    cache.clear("m1");
    expect(cache.size("m1")).toBe(0);
    expect(cache.size("m2")).toBe(1);

    const lookupWithFallback = cache.createSyncLookup("m1", (t) => t.length);
    expect(lookupWithFallback("abcd")).toBe(4);
    expect(cache.size("m1")).toBe(1);
  });
});
