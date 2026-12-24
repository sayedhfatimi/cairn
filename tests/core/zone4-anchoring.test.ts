/**
 * Review 2026-12-24 R3-01 (settled shape 5, owner answer B): a Zone 4 entry (in-place pin,
 * restored span, provisional proposal) that no request has carried yet, whose first
 * later-recorded turn is a tool exchange (the round that was open when it was made), sorts
 * right after that exchange. Every request's messages stay a prefix of the next request's.
 */
import { describe, expect, test } from "bun:test";
import {
  type AnthropicMessage,
  AnthropicMessagesAdapter,
  type AnthropicMessagesRequest,
  parseAnthropicResponse,
} from "../../src/adapters/anthropic/index.js";
import {
  DeterministicSummarizer,
  InMemorySessionStore,
  ManualClock,
} from "../../src/adapters/memory/index.js";
import {
  type ApprovalMode,
  asSessionId,
  asToolCallId,
  asTurnId,
  ContextSession,
  compileProjection,
  createSequentialIdGenerator,
  createStateSnapshot,
  DEFAULT_BUDGET_CONFIG,
  foldAll,
  type HarnessHeader,
  isValidStateSnapshot,
  makeArchiveRef,
  planStage2CompactionSpans,
  restoreStateFromSnapshot,
  type ToolExchangeGroup,
  type WorkingMaterialEntry,
} from "../../src/core/index.js";

const HEADER: HarnessHeader = { systemPrompt: "Anchoring harness." };
const SESSION = asSessionId("sess-anchor");

type Session = ContextSession<AnthropicMessagesRequest>;

async function openSession(
  options: {
    readonly approvalMode?: ApprovalMode;
    readonly compactionKeepRecentTurns?: number;
  } = {},
) {
  const clock = new ManualClock(1_000);
  const store = new InMemorySessionStore();
  const session = await ContextSession.open({
    sessionId: SESSION,
    store,
    provider: new AnthropicMessagesAdapter({ modelId: "claude-test" }),
    summarizer: new DeterministicSummarizer(),
    clock,
    idGenerator: createSequentialIdGenerator(),
    ...(options.approvalMode !== undefined
      ? { approvalMode: options.approvalMode }
      : {}),
    budget: {
      ...DEFAULT_BUDGET_CONFIG,
      compactionKeepRecentTurns: options.compactionKeepRecentTurns ?? 2,
    },
  });
  return { session, clock, store };
}

/** A tool round whose reply thought (signed `SIG-<n>`) before calling `name`. */
function round(n: number, name = "read_file"): ToolExchangeGroup {
  const callId = `call-${n}`;
  return parseAnthropicResponse(
    {
      stop_reason: "tool_use",
      content: [
        { type: "thinking", thinking: `think ${n}`, signature: `SIG-${n}` },
        { type: "tool_use", id: callId, name, input: { n } },
      ],
    },
    { turnId: asTurnId(`x-${n}`), timestamp: 10 + n },
  ).toToolExchange([
    {
      kind: "tool_result",
      toolCallId: asToolCallId(callId),
      content: `result ${n}`,
    },
  ]);
}

async function prompt(session: Session, clock: ManualClock, text: string) {
  await session.recordTurn({
    kind: "user_turn",
    turnId: asTurnId(`u-${text}`),
    content: [{ kind: "text", text }],
    timestamp: clock.advance(10),
  });
}

async function request(session: Session): Promise<AnthropicMessagesRequest> {
  const prepared = await session.prepareRequest(HEADER);
  if (prepared.status !== "ready") throw new Error("blocked");
  return prepared.serialized;
}

async function recordRound(session: Session, clock: ManualClock, n: number) {
  await session.recordTurn({ ...round(n), timestamp: clock.advance(10) });
}

/** Messages without cache markers (moving a marker is not a prefix edit). */
function unmarked(request: AnthropicMessagesRequest): string[] {
  return request.messages.map((message: AnthropicMessage) =>
    JSON.stringify({
      role: message.role,
      content: message.content.map((block) => {
        const { cache_control: _marker, ...rest } = block as {
          cache_control?: unknown;
        };
        return rest;
      }),
    }),
  );
}

function isPrefix(
  before: AnthropicMessagesRequest,
  after: AnthropicMessagesRequest,
): boolean {
  const a = unmarked(before);
  const b = unmarked(after);
  return a.length <= b.length && a.every((message, i) => message === b[i]);
}

function signatures(request: AnthropicMessagesRequest): string[] {
  return request.messages.flatMap((m) =>
    m.content.flatMap((b) =>
      b.type === "thinking" ? [(b as { signature: string }).signature] : [],
    ),
  );
}

function zone4Order(session: ContextSession<unknown>): string[] {
  // Compiled without the adapter: counts don't decide the order.
  const compiled = compileProjection({
    state: session.state,
    harnessHeader: HEADER,
    capabilities: {
      maxContextWindow: 10_000_000,
      cacheTTLMs: 1_000_000,
      supportsExplicitCacheBreakpoints: true,
    },
    modelId: "m",
    now: 1_000_000,
    countTokens: (text) => Math.ceil(text.length / 4),
  });
  if (compiled.status !== "ready") throw new Error("blocked");
  return compiled.projection.zone4WorkingMaterial.map(describeEntry);
}

function describeEntry(entry: WorkingMaterialEntry): string {
  switch (entry.kind) {
    case "turn_group":
      return entry.turnId;
    case "in_place_pin":
      return `pin:${entry.content}`;
    case "restored_span":
      return "restored";
    case "provisional_proposal":
      return `proposal:${entry.content}`;
    case "compaction_summary":
      return "summary";
    case "pending_input":
      return "pending";
  }
}

describe("R3-01: a tool-created Zone 4 entry sorts after the exchange that made it", () => {
  test("R3's pin scenario: the round keeps its thinking and the requests stay prefixes", async () => {
    const { session, clock } = await openSession();
    await prompt(session, clock, "P");
    const first = await request(session);
    // The reply thinks and calls a pin tool; the tool pins before the exchange is recorded.
    await session.pin({ kind: "verbatim", content: "pinned by tool" });
    await recordRound(session, clock, 1);
    const second = await request(session);
    expect(signatures(second)).toEqual(["SIG-1"]);
    expect(isPrefix(first, second)).toBe(true);
    expect(zone4Order(session)).toEqual(["u-P", "x-1", "pin:pinned by tool"]);
    await recordRound(session, clock, 2);
    const third = await request(session);
    expect(isPrefix(second, third)).toBe(true);
    expect(signatures(third)).toEqual(["SIG-1", "SIG-2"]);
  });

  test("a tool-created restore keeps the prefix", async () => {
    const { session, clock } = await openSession();
    await prompt(session, clock, "old work");
    await session.closeTask({ outcome: "completed", stubLine: "old" });
    const oldTask = [...session.state.tasks.keys()][0];
    await session.startTask("new");
    await prompt(session, clock, "P");
    const first = await request(session);
    await session.restore(makeArchiveRef(SESSION, oldTask as never));
    await recordRound(session, clock, 1);
    const second = await request(session);
    expect(isPrefix(first, second)).toBe(true);
    expect(signatures(second)).toEqual(["SIG-1"]);
    expect(zone4Order(session)).toEqual(["u-P", "x-1", "restored"]);
  });

  test("a provisional proposal made by a tool keeps the prefix", async () => {
    const { session, clock } = await openSession({
      approvalMode: "provisional",
    });
    await prompt(session, clock, "P");
    const first = await request(session);
    await session.proposePin({ kind: "verbatim", content: "proposed" });
    await recordRound(session, clock, 1);
    const second = await request(session);
    expect(isPrefix(first, second)).toBe(true);
    expect(signatures(second)).toEqual(["SIG-1"]);
    expect(zone4Order(session)).toEqual(["u-P", "x-1", "proposal:proposed"]);
  });

  test("entries made in one round keep their creation order after the exchange", async () => {
    const { session, clock } = await openSession({
      approvalMode: "provisional",
    });
    await prompt(session, clock, "P");
    await request(session);
    await session.pin({ kind: "verbatim", content: "A" });
    await session.proposePin({ kind: "verbatim", content: "B" });
    await session.pin({ kind: "verbatim", content: "C" });
    await recordRound(session, clock, 1);
    expect(zone4Order(session)).toEqual([
      "u-P",
      "x-1",
      "pin:A",
      "proposal:B",
      "pin:C",
    ]);
  });

  test("a human pin made between two tool steps and sent before the next exchange stays where it was sent", async () => {
    const { session, clock } = await openSession();
    await prompt(session, clock, "P");
    await request(session);
    await recordRound(session, clock, 1);
    // No round open: the human pins, and the next request carries the pin after x-1.
    await session.pin({ kind: "verbatim", content: "HUMAN PIN" });
    const second = await request(session);
    await recordRound(session, clock, 2);
    const third = await request(session);
    expect(isPrefix(second, third)).toBe(true);
    expect(zone4Order(session)).toEqual(["u-P", "x-1", "pin:HUMAN PIN", "x-2"]);
  });

  test("a human pin before a user prompt keeps today's position", async () => {
    const { session, clock } = await openSession();
    await prompt(session, clock, "P");
    await request(session);
    await recordRound(session, clock, 1);
    await session.pin({ kind: "verbatim", content: "HUMAN PIN" });
    await prompt(session, clock, "Q");
    expect(zone4Order(session)).toEqual(["u-P", "x-1", "pin:HUMAN PIN", "u-Q"]);
  });

  test("the anchor survives a snapshot round-trip and replay; an older snapshot without it doesn't move", async () => {
    const { session, clock, store } = await openSession();
    await prompt(session, clock, "P");
    await request(session);
    await session.pin({ kind: "verbatim", content: "pinned by tool" });
    const snapshotBefore = createStateSnapshot(session.state, 0);
    expect(isValidStateSnapshot(snapshotBefore, SESSION)).toBe(true);
    await recordRound(session, clock, 1);
    const snapshot = createStateSnapshot(session.state, 0);
    expect(isValidStateSnapshot(snapshot, SESSION)).toBe(true);
    expect(restoreStateFromSnapshot(snapshot)).toEqual(session.state);

    const resumed = await ContextSession.resume({
      sessionId: SESSION,
      store,
      provider: new AnthropicMessagesAdapter({ modelId: "claude-test" }),
      summarizer: new DeterministicSummarizer(),
    });
    expect(resumed.state).toEqual(session.state);
    expect(zone4Order(resumed)).toEqual(["u-P", "x-1", "pin:pinned by tool"]);

    // A snapshot an older cairn wrote while the pin was pending has no anchor fields: the
    // pin then keeps its own seq.
    const legacy = JSON.parse(JSON.stringify(snapshotBefore));
    for (const key of Object.keys(legacy.state)) {
      if (/anchor|unsent/i.test(key)) delete legacy.state[key];
    }
    expect(isValidStateSnapshot(legacy, SESSION)).toBe(true);
    const legacyStore = new InMemorySessionStore();
    await legacyStore.appendEvents(
      SESSION,
      0,
      await store
        .loadEvents(SESSION, { afterSeq: 0 })
        .then((events) => events.filter((e) => e.seq <= snapshotBefore.seq)),
    );
    await legacyStore.saveSnapshot?.(legacy);
    const old = await ContextSession.resume({
      sessionId: SESSION,
      store: legacyStore,
      provider: new AnthropicMessagesAdapter({ modelId: "claude-test" }),
      summarizer: new DeterministicSummarizer(),
      clock,
    });
    await old.recordTurn({ ...round(1), timestamp: clock.advance(10) });
    expect(zone4Order(old)).toEqual(["u-P", "pin:pinned by tool", "x-1"]);
  });

  test("Stage 2 never compacts across an anchored entry", async () => {
    const { session, clock } = await openSession({
      compactionKeepRecentTurns: 1,
    });
    await prompt(session, clock, "P");
    await request(session);
    await session.pin({ kind: "verbatim", content: "pinned by tool" });
    await recordRound(session, clock, 1);
    for (const n of [2, 3, 4]) {
      await request(session);
      await recordRound(session, clock, n);
    }
    const spans = planStage2CompactionSpans(session.state).map((span) =>
      span.turnIds.map(String),
    );
    // The pin sits between x-1 and x-2: no span holds both.
    expect(spans).toEqual([
      ["u-P", "x-1"],
      ["x-2", "x-3"],
    ]);
  });

  test("a compaction summary anchored at the exchange stays before its anchored entries", async () => {
    const { session, clock } = await openSession({
      compactionKeepRecentTurns: 1,
    });
    await prompt(session, clock, "P");
    await request(session);
    await session.pin({ kind: "verbatim", content: "pinned by tool" });
    await recordRound(session, clock, 1);
    await request(session);
    await recordRound(session, clock, 2);
    await session.compactWorkingMaterial({ runStage1: false });
    const order = zone4Order(session);
    expect(order.indexOf("summary")).toBeLessThan(
      order.indexOf("pin:pinned by tool"),
    );
  });

  test("0.13 snapshots carry both new fields and round-trip equal to the live state and a full replay", async () => {
    const { session, clock, store } = await openSession();
    await prompt(session, clock, "P");
    await request(session);
    await session.pin({ kind: "verbatim", content: "first" });
    await recordRound(session, clock, 1);
    // A second entry waits (unsentZone4EntrySeq set) while x-1 holds zone4AnchorFromSeq.
    await session.pin({ kind: "verbatim", content: "second" });
    const live = session.state;
    expect(live.unsentZone4EntrySeq).not.toBeNull();
    expect(live.turns.get(asTurnId("x-1"))?.zone4AnchorFromSeq).toBeDefined();

    const snapshot = createStateSnapshot(live, 0);
    expect(snapshot.state.unsentZone4EntrySeq).toBe(
      live.unsentZone4EntrySeq as number,
    );
    expect(
      snapshot.state.turns.find(([id]) => id === "x-1")?.[1].zone4AnchorFromSeq,
    ).toBe(live.turns.get(asTurnId("x-1"))?.zone4AnchorFromSeq);
    expect(isValidStateSnapshot(snapshot, SESSION)).toBe(true);

    const restored = restoreStateFromSnapshot(
      JSON.parse(JSON.stringify(snapshot)),
    );
    const replayed = foldAll(await store.loadEvents(SESSION));
    expect(restored).toEqual(live);
    expect(replayed).toEqual(live);
    expect(createStateSnapshot(replayed, 0)).toEqual(snapshot);

    // Both continue identically: the next tool exchange anchors "second".
    const next = { ...round(2), timestamp: 99 };
    const event = {
      eventId: "ev-next",
      seq: live.lastSeq + 1,
      timestamp: 99,
      schemaVersion: 1,
      type: "TurnRecorded",
      taskId: live.activeTaskId,
      turnGroup: next,
    } as never;
    expect(foldAll([event], restored)).toEqual(foldAll([event], replayed));

    // Malformed values are refused.
    for (const bad of [0, -1, 1.5, "3"]) {
      const broken = JSON.parse(JSON.stringify(snapshot));
      broken.state.unsentZone4EntrySeq = bad;
      expect(isValidStateSnapshot(broken, SESSION)).toBe(false);
      const brokenTurn = JSON.parse(JSON.stringify(snapshot));
      for (const [, turn] of brokenTurn.state.turns) {
        if (turn.zone4AnchorFromSeq !== undefined)
          turn.zone4AnchorFromSeq = bad;
      }
      expect(isValidStateSnapshot(brokenTurn, SESSION)).toBe(false);
    }
  });

  test("in strict mode a proposal is no Zone 4 entry, so it anchors nothing (review L2)", async () => {
    const { session, clock } = await openSession();
    await prompt(session, clock, "P");
    await request(session);
    await session.proposePin({ kind: "verbatim", content: "proposed" });
    expect(session.state.unsentZone4EntrySeq ?? null).toBeNull();
    await recordRound(session, clock, 1);
    expect(
      session.state.turns.get(asTurnId("x-1"))?.zone4AnchorFromSeq,
    ).toBeUndefined();
  });

  test("a state without unsentZone4EntrySeq reads as none (the field is optional)", async () => {
    const { session, clock } = await openSession();
    await prompt(session, clock, "P");
    await request(session);
    const { unsentZone4EntrySeq: _omitted, ...withoutField } = session.state;
    const state = foldAll(
      [
        {
          eventId: "ev-x",
          seq: session.state.lastSeq + 1,
          timestamp: 50,
          schemaVersion: 1,
          type: "TurnRecorded",
          taskId: session.state.activeTaskId,
          turnGroup: { ...round(1), timestamp: 50 },
        } as never,
      ],
      withoutField,
    );
    expect(
      state.turns.get(asTurnId("x-1"))?.zone4AnchorFromSeq,
    ).toBeUndefined();
    expect(
      createStateSnapshot(state, 0).state.unsentZone4EntrySeq,
    ).toBeUndefined();
  });
});
