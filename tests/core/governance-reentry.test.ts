/**
 * R2-05 (review 2026-12-22, audit correction 9, owner question B): governance callbacks
 * run outside the session's op queue, so a callback that calls back into the session
 * (either handle) neither hangs nor fails.
 */
import { describe, expect, test } from "bun:test";
import {
  DeterministicSummarizer,
  InMemorySessionStore,
  ManualClock,
  MockProviderAdapter,
} from "../../src/adapters/memory/index.js";
import { ContextSession } from "../../src/core/application/context-session.js";
import { DEFAULT_BUDGET_CONFIG } from "../../src/core/domain/budget.js";
import {
  InvariantViolationError,
  StaleConsolidationError,
} from "../../src/core/domain/errors.js";
import { asSessionId } from "../../src/core/domain/ids.js";
import type { HarnessHeader } from "../../src/core/domain/types.js";
import type { GovernancePort } from "../../src/core/ports/governance.js";
import { createSequentialIdGenerator } from "../../src/core/ports/runtime.js";

const HEADER: HarnessHeader = { systemPrompt: "Governance re-entry." };

function withinMs<T>(promise: Promise<T>, ms = 300): Promise<T | "hung"> {
  return Promise.race([
    promise,
    new Promise<"hung">((wake) => setTimeout(() => wake("hung"), ms)),
  ]);
}

async function openWith(
  governance: GovernancePort,
  maxContextWindow = 100_000,
) {
  return ContextSession.open({
    sessionId: asSessionId("sess-reentry"),
    store: new InMemorySessionStore(),
    provider: new MockProviderAdapter({ maxContextWindow }),
    summarizer: new DeterministicSummarizer(),
    governance,
    clock: new ManualClock(1_000),
    idGenerator: createSequentialIdGenerator(),
    budget: {
      ...DEFAULT_BUDGET_CONFIG,
      outputReserve: 500,
      minWorkingHeadroom: 2_500,
    },
  });
}

describe("R2-05: governance callbacks may call back into the session", () => {
  test("presentBudgetConflict can fix the budget through the session", async () => {
    let session: ContextSession | undefined;
    const governance: GovernancePort = {
      presentBudgetConflict: async () => {
        await session?.updateBudget({ minWorkingHeadroom: 1_000 });
        await session?.saveSnapshot();
      },
    };
    session = await openWith(governance, 4_000);
    await session.pin({ kind: "verbatim", content: "P".repeat(5_000) });
    await session.closeTask({ outcome: "completed" });
    await session.startTask();

    const blocked = await withinMs(session.prepareRequest(HEADER));
    expect(blocked === "hung" ? "hung" : blocked.status).toBe("blocked");
    expect(session.state.budget.minWorkingHeadroom).toBe(1_000);
    const ready = await withinMs(session.prepareRequest(HEADER));
    expect(ready === "hung" ? "hung" : ready.status).toBe("ready");
  });

  test("presentConsolidationDiff can read and write the session, and the commit re-checks the sources", async () => {
    let session: ContextSession | undefined;
    let unpinFirst = false;
    const governance: GovernancePort = {
      presentConsolidationDiff: async (diff) => {
        await session?.saveSnapshot();
        if (unpinFirst) {
          const first = diff.beforePins[0];
          if (first !== undefined) await session?.unpin(first.pinId);
        }
        return true;
      },
    };
    session = await openWith(governance);
    await session.pin({ kind: "verbatim", content: "A" });
    await session.pin({ kind: "verbatim", content: "B" });
    await session.closeTask({ outcome: "completed" });

    const result = await withinMs(session.consolidatePins());
    expect(result === "hung" ? "hung" : result.committed).toBe(true);

    // A source changed while the person was deciding: the commit refuses it.
    await session.pin({ kind: "verbatim", content: "C" });
    unpinFirst = true;
    const stale = await withinMs(
      session.consolidatePins().then(
        () => "committed",
        (error: unknown) => error,
      ),
    );
    expect(stale).toBeInstanceOf(StaleConsolidationError);
    expect(stale).not.toBeInstanceOf(InvariantViolationError);
    expect((stale as StaleConsolidationError).stalePinIds).toHaveLength(1);
  });

  test("a callback may call the other handle of a switched session", async () => {
    let original: ContextSession | undefined;
    const governance: GovernancePort = {
      presentBudgetConflict: async () => {
        await original?.updateBudget({ minWorkingHeadroom: 1_000 });
      },
    };
    original = await openWith(governance, 4_000);
    await original.pin({ kind: "verbatim", content: "P".repeat(5_000) });
    await original.closeTask({ outcome: "completed" });
    await original.startTask();
    const switched = original.switchProvider(
      new MockProviderAdapter({ maxContextWindow: 4_000, modelId: "other" }),
    );
    const blocked = await withinMs(switched.prepareRequest(HEADER));
    expect(blocked === "hung" ? "hung" : blocked.status).toBe("blocked");
  });
});

describe("R2-05: a throwing presentBudgetConflict keeps pending advisories", () => {
  test("a PlanMirror failure is still reported after the callback threw", async () => {
    let throwOnce = true;
    const session = await ContextSession.open({
      sessionId: asSessionId("sess-reentry-throw"),
      store: new InMemorySessionStore(),
      provider: new MockProviderAdapter({ maxContextWindow: 4_000 }),
      summarizer: new DeterministicSummarizer(),
      governance: {
        presentBudgetConflict: async () => {
          if (throwOnce) {
            throwOnce = false;
            throw new Error("UI channel closed");
          }
        },
      },
      planMirror: {
        read: async () => null,
        write: async () => {
          throw new Error("mirror down");
        },
      },
      clock: new ManualClock(1_000),
      idGenerator: createSequentialIdGenerator(),
      budget: {
        ...DEFAULT_BUDGET_CONFIG,
        outputReserve: 500,
        minWorkingHeadroom: 2_500,
      },
    });
    await session.updatePlan("P".repeat(5_000), "big plan");
    await expect(session.prepareRequest(HEADER)).rejects.toThrow(
      "UI channel closed",
    );
    const next = await session.prepareRequest(HEADER);
    expect(next.status).toBe("blocked");
    expect(next.advisories.map((a) => a.kind)).toContain(
      "PlanMirrorWriteFailedAdvisory",
    );
  });
});

describe("R2-05 (review L2): overlapping consolidatePins calls", () => {
  async function twoPinSession(
    governance: GovernancePort,
    onDraft?: (ids: string[]) => readonly string[],
  ) {
    const summarizer = new DeterministicSummarizer({
      onDraftConsolidation: (input) => {
        const ids = input.activePins.map((p) => p.pinId as string);
        return {
          mergedPins: [
            {
              content: input.activePins.map((p) => p.content).join(" + "),
              mergedFrom: (onDraft?.(ids) ?? ids) as never,
            },
          ],
        };
      },
    });
    const session = await ContextSession.open({
      sessionId: asSessionId("sess-overlap"),
      store: new InMemorySessionStore(),
      provider: new MockProviderAdapter(),
      summarizer,
      governance,
      clock: new ManualClock(1_000),
      idGenerator: createSequentialIdGenerator(),
    });
    await session.pin({ kind: "verbatim", content: "A" });
    await session.pin({ kind: "verbatim", content: "B" });
    await session.closeTask({ outcome: "completed" });
    return session;
  }

  test("both callbacks approve: the first commits, the second fails with StaleConsolidationError", async () => {
    const session = await twoPinSession({
      presentConsolidationDiff: async () => {
        await new Promise((wake) => setTimeout(wake, 5));
        return true;
      },
    });
    const [first, second] = await Promise.allSettled([
      session.consolidatePins(),
      session.consolidatePins(),
    ]);
    expect(first.status === "fulfilled" && first.value.committed).toBe(true);
    expect(second.status).toBe("rejected");
    const reason = second.status === "rejected" ? second.reason : undefined;
    expect(reason).toBeInstanceOf(StaleConsolidationError);
    expect(reason).not.toBeInstanceOf(InvariantViolationError);
    // Nothing of the second merge was committed.
    expect(
      [...session.state.pins.values()].filter((p) => p.status === "active"),
    ).toHaveLength(1);
  });

  test("an unanswered approval prompt does not block a later approved: true call", async () => {
    const session = await twoPinSession({
      presentConsolidationDiff: () => new Promise<boolean>(() => undefined),
    });
    void session.consolidatePins();
    const result = await withinMs(session.consolidatePins({ approved: true }));
    expect(result === "hung" ? "hung" : result.committed).toBe(true);
  });

  test("an id the summarizer invented is an InvariantViolationError, not a stale approval", async () => {
    const session = await twoPinSession(
      { presentConsolidationDiff: async () => true },
      (ids) => [...ids, "pin-ghost"],
    );
    const outcome = await session.consolidatePins().catch((e: unknown) => e);
    expect(outcome).toBeInstanceOf(InvariantViolationError);
  });

  test("guard (passes on the base too): consolidatePins reads its options when called", async () => {
    const session = await twoPinSession({});
    const options = { approved: false };
    const pending = session.consolidatePins(options);
    options.approved = true;
    expect((await pending).committed).toBe(false);
  });

  test("a source that only became valid after the draft is never merged", async () => {
    let session: ContextSession | undefined;
    let lateId = "";
    session = await twoPinSession(
      {
        presentConsolidationDiff: async () => {
          // While the person decides, the in-place pin is promoted to Zone 3.
          await session?.closeTask({ outcome: "completed" });
          return true;
        },
      },
      (ids) => [...ids, lateId],
    );
    await session.startTask();
    lateId = await session.pin({ kind: "verbatim", content: "in place" });
    const outcome = await session.consolidatePins().catch((e: unknown) => e);
    expect(outcome).toBeInstanceOf(InvariantViolationError);
    expect(session.state.pins.get(lateId as never)?.status).toBe("active");
  });

  test("a callback that edits the diff it was shown can't switch the stale check off", async () => {
    let session: ContextSession | undefined;
    session = await twoPinSession({
      presentConsolidationDiff: async (diff) => {
        (diff.beforePins as unknown[]).splice(0);
        const first = [...(session?.state.pins.values() ?? [])][0];
        if (first !== undefined) await session?.unpin(first.pinId);
        return true;
      },
    });
    const outcome = await session.consolidatePins().catch((e: unknown) => e);
    expect(outcome).toBeInstanceOf(StaleConsolidationError);
  });

  test("a stub to roll up that only became active after the draft is never rolled up", async () => {
    let session: ContextSession | undefined;
    let lateStub = "";
    const summarizer = new DeterministicSummarizer({
      onDraftConsolidation: (input) => ({
        mergedPins: [
          {
            content: "merged",
            mergedFrom: input.activePins.map((p) => p.pinId),
          },
        ],
        rangeStub: {
          summaryLine: "rolled",
          rolledUpStubIds: [
            ...(input.taskStubs ?? []).map((st) => st.stubId),
            lateStub as never,
          ],
        },
      }),
    });
    session = await ContextSession.open({
      sessionId: asSessionId("sess-late-stub"),
      store: new InMemorySessionStore(),
      provider: new MockProviderAdapter(),
      summarizer,
      governance: {
        presentConsolidationDiff: async () => {
          // While the person decides, a task closes and its stub appears.
          await session?.closeTask({ outcome: "completed" });
          return true;
        },
      },
      clock: new ManualClock(1_000),
      idGenerator: createSequentialIdGenerator(),
    });
    await session.pin({ kind: "verbatim", content: "A" });
    await session.closeTask({ outcome: "completed" });
    await session.startTask();
    // The stub id the next closeTask will draw (sequential ids: a guess, as a model might).
    lateStub = "stub-11";
    const outcome = await session
      .consolidatePins({ includeStubs: true })
      .catch((e: unknown) => e);
    // The guess was right: the stub exists, and it was not rolled up.
    expect(session.state.stubs.get(lateStub as never)?.status).toBe("active");
    expect(outcome).toBeInstanceOf(InvariantViolationError);
  });
});
