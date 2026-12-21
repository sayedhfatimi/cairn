import { describe, expect, test } from "bun:test";
import {
  CAIRN_SCHEMA_VERSION,
  DEFAULT_BUDGET_CONFIG,
  type HarnessCursorBase,
  hasValidNudgeAnchor,
  inferCacheWriteToReadRatio,
  isNonNegativeInt,
  KeyedMutex,
  ProjectionPassthroughAdapter,
  type ProviderAdapter,
  type RequestProjection,
  readNonNegativeInt,
  sanitizeBudgetPatch,
  sanitizeIdSegment,
  validateBudgetConfig,
} from "../../src/core/index.js";

describe("harness primitives (core)", () => {
  test("sanitizeIdSegment trims, replaces '/' and falls back when empty", () => {
    expect(sanitizeIdSegment(" a/b ")).toBe("a_b");
    expect(sanitizeIdSegment("a//b/")).toBe("a__b_");
    expect(sanitizeIdSegment("  ", "pi-session")).toBe("pi-session");
    expect(sanitizeIdSegment("")).toBe("id");
    expect(sanitizeIdSegment("/")).toBe("_");
  });

  test("sanitizeBudgetPatch keeps only valid known keys", () => {
    expect(
      sanitizeBudgetPatch({
        maskRecencyTurns: 2.5,
        outputReserve: -1,
        foo: 1,
        zone4NudgeThreshold: 0,
        lessonsCap: 10,
      }),
    ).toEqual({ zone4NudgeThreshold: 0, lessonsCap: 10 });
    expect(sanitizeBudgetPatch([])).toEqual({});
    expect(sanitizeBudgetPatch(null)).toEqual({});
    expect(sanitizeBudgetPatch(undefined)).toEqual({});
    expect(sanitizeBudgetPatch("x")).toEqual({});
    expect(sanitizeBudgetPatch(42)).toEqual({});
    expect(
      sanitizeBudgetPatch({
        compactionThreshold: Number.POSITIVE_INFINITY,
        minReclaimTokens: Number.NaN,
        pinsSoftCap: "100",
        compactionKeepRecentTurns: 3,
        coldCacheThresholdTokens: 0.5,
      }),
    ).toEqual({ compactionKeepRecentTurns: 3, coldCacheThresholdTokens: 0.5 });
  });

  test("sanitizeBudgetPatch output key order matches the plugins (defaults order, then optional keys)", () => {
    const all = sanitizeBudgetPatch({
      zone4NudgeThreshold: 1,
      ...DEFAULT_BUDGET_CONFIG,
    });
    expect(Object.keys(all)).toEqual([
      ...Object.keys(DEFAULT_BUDGET_CONFIG),
      "zone4NudgeThreshold",
    ]);
    // Prototype-inclusive read, as both plugins do (`obj[key]`).
    const inherited = Object.create({ lessonsCap: 7 }) as object;
    expect(sanitizeBudgetPatch(inherited)).toEqual({ lessonsCap: 7 });
  });

  test("validateBudgetConfig keeps its first-error order", () => {
    expect(() =>
      validateBudgetConfig({
        ...DEFAULT_BUDGET_CONFIG,
        compactionThreshold: -1,
        zone4NudgeThreshold: -1,
        minReclaimTokens: -1,
      }),
    ).toThrow(
      "BudgetConfig.compactionThreshold must be a non-negative finite number, got -1.",
    );
    expect(() =>
      validateBudgetConfig({
        ...DEFAULT_BUDGET_CONFIG,
        zone4NudgeThreshold: -1,
        minReclaimTokens: -1,
      }),
    ).toThrow(
      "BudgetConfig.zone4NudgeThreshold must be a non-negative finite number, got -1.",
    );
    expect(() =>
      validateBudgetConfig({
        ...DEFAULT_BUDGET_CONFIG,
        maskRecencyTurns: 1.5,
        compactionKeepRecentTurns: 1.5,
      }),
    ).toThrow(
      "BudgetConfig.maskRecencyTurns must be a non-negative integer, got 1.5.",
    );
    expect(() => validateBudgetConfig(DEFAULT_BUDGET_CONFIG)).not.toThrow();
  });

  test("inferCacheWriteToReadRatio multi-vendor table", () => {
    expect(inferCacheWriteToReadRatio("claude-sonnet-5-5")).toBe(25);
    expect(inferCacheWriteToReadRatio("anthropic/claude-3-7-sonnet")).toBe(
      12.5,
    );
    expect(inferCacheWriteToReadRatio("openai/gpt-5")).toBe(10);
    expect(inferCacheWriteToReadRatio("gemini-2.5-flash")).toBe(10);
    expect(inferCacheWriteToReadRatio("gpt-4o")).toBe(2);
    expect(inferCacheWriteToReadRatio("gemini-2.5-pro")).toBe(4);
    expect(inferCacheWriteToReadRatio("o3-mini")).toBe(10);
    expect(inferCacheWriteToReadRatio("gpt-4.1")).toBe(4);
  });

  test("ProjectionPassthroughAdapter defaults, literal id and identity serialize", () => {
    const adapter = new ProjectionPassthroughAdapter({
      id: "opencode",
      modelId: "anthropic/claude-sonnet-5-5",
    });
    const literalId: "opencode" = adapter.id;
    expect(literalId).toBe("opencode");
    const asPort: ProviderAdapter<RequestProjection> = adapter;
    expect(asPort.modelId).toBe("anthropic/claude-sonnet-5-5");
    expect(Object.keys(adapter.capabilities)).toEqual([
      "maxContextWindow",
      "cacheTTLMs",
      "supportsExplicitCacheBreakpoints",
      "cacheWriteToReadRatio",
    ]);
    expect(adapter.capabilities).toEqual({
      maxContextWindow: 200_000,
      cacheTTLMs: 300_000,
      supportsExplicitCacheBreakpoints: true,
      cacheWriteToReadRatio: 25,
    });
    expect(adapter.countTokens("")).toBe(1);
    expect(adapter.countTokens("abcde")).toBe(2);
    const p: RequestProjection = {
      schemaVersion: CAIRN_SCHEMA_VERSION,
      zone1Header: { systemPrompt: "s" },
      zone2LivingPlan: null,
      zone3Survivors: null,
      primaryCacheBreakpoint: { afterZone: 1 },
      zone4WorkingMaterial: [],
      prefixFingerprint: "f",
    };
    expect(adapter.serialize(p)).toBe(p);

    const custom = new ProjectionPassthroughAdapter({
      id: "pi",
      modelId: "gpt-4o",
      maxContextWindow: 128_000,
      cacheTTLMs: 0,
      supportsExplicitCacheBreakpoints: false,
      cacheWriteToReadRatio: 0,
    });
    expect(custom.capabilities).toEqual({
      maxContextWindow: 128_000,
      cacheTTLMs: 0,
      supportsExplicitCacheBreakpoints: false,
      cacheWriteToReadRatio: 0,
    });
  });

  test("cursor helpers", () => {
    expect(isNonNegativeInt(0)).toBe(true);
    expect(isNonNegativeInt(3)).toBe(true);
    expect(isNonNegativeInt(-1)).toBe(false);
    expect(isNonNegativeInt(1.5)).toBe(false);
    expect(isNonNegativeInt("1")).toBe(false);
    expect(isNonNegativeInt(Number.NaN)).toBe(false);
    expect(readNonNegativeInt(4, 0)).toBe(4);
    expect(readNonNegativeInt(-4, 7)).toBe(7);
    expect(readNonNegativeInt(undefined, 0)).toBe(0);

    const base: HarnessCursorBase = {
      activeTaskStartIndex: 0,
      syncedMessageCount: 0,
      lastObservedMessageCount: 0,
    };
    expect(hasValidNudgeAnchor(base)).toBe(false);
    expect(
      hasValidNudgeAnchor({
        nudgedTaskId: "task-1",
        nudgedMsgIndex: 0,
        nudgedMessage: "nudge",
      }),
    ).toBe(true);
    expect(
      hasValidNudgeAnchor({
        nudgedTaskId: "  ",
        nudgedMsgIndex: 0,
        nudgedMessage: "nudge",
      }),
    ).toBe(false);
    expect(
      hasValidNudgeAnchor({
        nudgedTaskId: "task-1",
        nudgedMsgIndex: 1.5,
        nudgedMessage: "nudge",
      }),
    ).toBe(false);
    expect(
      hasValidNudgeAnchor({
        nudgedTaskId: "task-1",
        nudgedMsgIndex: 2,
        nudgedMessage: " ",
      }),
    ).toBe(false);
  });

  test("KeyedMutex: FIFO per key, concurrent across keys, survives rejection, drains", async () => {
    const mutex = new KeyedMutex();
    const log: string[] = [];
    let releaseA1: () => void = () => {};
    const a1 = mutex.run("a", async () => {
      log.push("a1:start");
      await new Promise<void>((r) => {
        releaseA1 = r;
      });
      log.push("a1:end");
      return 1;
    });
    const a2 = mutex.run("a", async () => {
      log.push("a2");
      return 2;
    });
    const b1 = mutex.run("b", async () => {
      log.push("b1");
      return 3;
    });
    expect(await b1).toBe(3);
    expect(log).toEqual(["a1:start", "b1"]);
    releaseA1();
    expect(await a1).toBe(1);
    expect(await a2).toBe(2);
    expect(log).toEqual(["a1:start", "b1", "a1:end", "a2"]);

    const failing = mutex.run("c", async () => {
      throw new Error("boom");
    });
    const after = mutex.run("c", async () => "ok");
    await expect(failing).rejects.toThrow("boom");
    expect(await after).toBe("ok");

    const queues = (mutex as unknown as { queues: Map<string, unknown> })
      .queues;
    expect(queues.size).toBe(0);
  });
});
