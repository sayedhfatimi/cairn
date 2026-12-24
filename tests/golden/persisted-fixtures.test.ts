import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { copyFileSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JsonlSessionStore } from "../../src/adapters/jsonl/index.js";
import {
  DeterministicSummarizer,
  InMemorySessionStore,
  ManualClock,
  MockProviderAdapter,
} from "../../src/adapters/memory/index.js";
import {
  createSyncSqliteExecutor,
  SqliteSessionStore,
} from "../../src/adapters/sqlite/index.js";
import {
  asSessionId,
  asToolCallId,
  asTurnId,
  ContextSession,
  createInitialState,
  createStateSnapshot,
  DEFAULT_BUDGET_CONFIG,
  foldAll,
  type HandoffBundle,
  isValidStateSnapshot,
  restoreStateFromSnapshot,
  type SessionId,
  type SessionStateSnapshot,
  type SessionStore,
} from "../../src/core/index.js";
import { createSequentialIdGenerator } from "../../src/core/ports/runtime.js";
import {
  fixturePath,
  GOLDEN_HEADER,
  readJsonFixture,
  UPDATE_GOLDENS,
  writeJsonFixture,
} from "./fixture-projection.js";

/**
 * Data written by released versions must keep loading (Review Focus 2), and the current
 * code must keep writing the same bytes. The fixtures under `__fixtures__/` were produced
 * by cairn 0.8.1 (`1281899`) through `writeScenario`; every refactor must fold them to the
 * same committed state and re-running the scenario must reproduce them.
 *
 * Note: `golden-persisted.snapshot.json` is Biome-formatted (the store writes one compact
 * line); readers parse it as JSON, so the formatting does not matter for loading.
 *
 * One deliberate change, edited by hand (2026-12-24, review R3-01, owner answer B): `handoff-ingested-state.json`'s state holds `unsentZone4EntrySeq: 3` (the ingested
 * proposals wait for their round). The JSONL, snapshot and SQLite fixtures are unchanged.
 */
const SESSION_ID = asSessionId("golden-persisted");
const FIXED_CREATED_AT = 0;
const JSONL_FILE = `${SESSION_ID}.jsonl`;
const SNAPSHOT_FILE = `${SESSION_ID}.snapshot.json`;
const SQLITE_FILE = "golden-persisted.sqlite";
const HANDOFF_FILE = "handoff-bundle.json";

const tempDirs: string[] = [];
afterAll(async () => {
  await Promise.all(
    tempDirs.map((d) => rm(d, { recursive: true, force: true })),
  );
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "cairn-golden-"));
  tempDirs.push(dir);
  return dir;
}

/** A separate source session whose handoff the persisted session ingests. */
async function sourceHandoffBundle(): Promise<HandoffBundle> {
  const source = await ContextSession.open({
    sessionId: asSessionId("golden-source"),
    store: new InMemorySessionStore(),
    provider: new MockProviderAdapter(),
    summarizer: new DeterministicSummarizer(),
    clock: new ManualClock(500),
    idGenerator: createSequentialIdGenerator(1_000),
    initialPlan: { content: "Source plan", reason: "source kickoff" },
  });
  await source.pin({ kind: "verbatim", content: "Source contract." });
  await source.addLesson("Source lesson.");
  await source.closeTask({ outcome: "completed", stubLine: "Source done" });
  return source.exportHandoff({ summaryLine: "Source handoff" });
}

/**
 * The scenario that produced the committed fixtures. It is deterministic (ManualClock,
 * sequential ids), so re-running it must reproduce the fixtures byte-for-byte.
 */
async function writeScenario(store: SessionStore): Promise<HandoffBundle> {
  const clock = new ManualClock(1_000);
  const session = await ContextSession.open({
    sessionId: SESSION_ID,
    store,
    provider: new MockProviderAdapter(),
    summarizer: new DeterministicSummarizer(),
    clock,
    idGenerator: createSequentialIdGenerator(),
    controllerMode: "autonomous",
    budget: {
      ...DEFAULT_BUDGET_CONFIG,
      maskRecencyTurns: 1,
      minMaskTargetTokens: 10,
      minReclaimTokens: 10,
      compactionThreshold: 50,
      compactionKeepRecentTurns: 1,
    },
    initialPlan: { content: "1. Audit auth", reason: "kickoff" },
    initialTaskTitle: "Audit",
  });
  await session.pin({ kind: "verbatim", content: "Audience is checkout-api." });
  await session.addLesson("Prefer pure functions.");
  await session.recordTurn({
    kind: "user_turn",
    turnId: asTurnId("u-1"),
    content: [{ kind: "text", text: "Audit auth.ts please" }],
    timestamp: clock.advance(10),
  });
  await session.recordTurn({
    kind: "tool_exchange",
    turnId: asTurnId("x-1"),
    assistantPreamble: [{ kind: "text", text: "Reading" }],
    toolUses: [
      {
        kind: "tool_use",
        toolCallId: asToolCallId("tc-1"),
        name: "read_file",
        input: { path: "auth.ts" },
        providerMetadata: { thoughtSignature: "sig-1" },
      },
    ],
    toolResults: [
      {
        kind: "tool_result",
        toolCallId: asToolCallId("tc-1"),
        content: "A".repeat(400),
      },
    ],
    timestamp: clock.advance(10),
  });
  await session.recordResponse(
    {
      kind: "assistant_turn",
      turnId: asTurnId("a-1"),
      content: [{ kind: "text", text: "Audit done." }],
      timestamp: clock.advance(10),
    },
    { inputTokens: 100, outputTokens: 20, cacheReadTokens: 50 },
  );
  await session.recordTurn({
    kind: "user_turn",
    turnId: asTurnId("u-2"),
    content: [{ kind: "text", text: "Now check retries" }],
    timestamp: clock.advance(10),
  });
  await session.compactWorkingMaterial({ runStage2: false });
  await session.compactWorkingMaterial({ runStage1: false });
  await session.pin({
    kind: "distilled",
    content: "Rolling: retries pending.",
    actor: "model_autonomous",
  });
  const pinProposal = await session.proposePin({
    kind: "verbatim",
    content: "Retry budget is 3.",
  });
  await session.approveProposal(pinProposal);
  const approvedPinId = [...session.state.pins.values()].find(
    (p) => p.content === "Retry budget is 3.",
  )?.pinId;
  if (approvedPinId === undefined) throw new Error("approved pin missing");
  await session.unpin(approvedPinId, "superseded by plan");
  const modelPinId = [...session.state.pins.values()].find(
    (p) => p.content === "Rolling: retries pending.",
  )?.pinId;
  if (modelPinId === undefined) throw new Error("model pin missing");
  await session.supersedePin(modelPinId, {
    kind: "distilled",
    content: "Rolling: retries in progress.",
    reason: "status moved",
    actor: "model_autonomous",
  });
  const lessonProposal = await session.proposeLesson("Never swallow errors.");
  await session.rejectProposal(lessonProposal);
  await session.proposePlanUpdate("1. Audit auth\n2. Retries", "scope grew");
  await session.updatePlan("1. Audit auth\n2. Retries\n3. Ship", "approved");
  await session.closeTask({ outcome: "completed", stubLine: "Audited auth" });
  await session.saveSnapshot();

  await session.startTask("Retries");
  await session.recordTurn({
    kind: "user_turn",
    turnId: asTurnId("u-3"),
    content: [{ kind: "text", text: "Implement retries" }],
    timestamp: clock.advance(10),
  });
  const firstTask = session.state.taskOrder[0];
  if (firstTask === undefined) throw new Error("missing first task");
  await session.restore(
    `cairn://${SESSION_ID}/${firstTask}/x-1` as Parameters<
      typeof session.restore
    >[0],
  );
  const prepared = await session.prepareRequest(GOLDEN_HEADER, [
    { kind: "text", text: "continue" },
  ]);
  expect(prepared.status).toBe("ready");
  await session.closeTask({
    outcome: "abandoned",
    stubLine: "Retries parked",
    actor: "model_autonomous",
  });
  await session.consolidatePins({ approved: true, includeStubs: true });
  await session.ingestHandoff(await sourceHandoffBundle(), {
    includePlanProposal: true,
  });
  await session.setApprovalMode("provisional");
  await session.setColdCacheMode("confirm");
  await session.updateBudget({ zone4NudgeThreshold: 0 });
  return session.exportHandoff({ summaryLine: "Golden handoff" });
}

async function generateFixtures(): Promise<void> {
  const dir = await makeTempDir();
  const bundle = await writeScenario(new JsonlSessionStore({ directory: dir }));
  copyFileSync(join(dir, JSONL_FILE), fixturePath(JSONL_FILE));
  copyFileSync(join(dir, SNAPSHOT_FILE), fixturePath(SNAPSHOT_FILE));
  writeJsonFixture(HANDOFF_FILE, bundle);

  const dbPath = join(dir, SQLITE_FILE);
  const db = new Database(dbPath);
  await writeScenario(
    new SqliteSessionStore({ executor: createSyncSqliteExecutor(db) }),
  );
  db.close();
  copyFileSync(dbPath, fixturePath(SQLITE_FILE));
}

async function resumeState(store: SessionStore, sessionId: SessionId) {
  const session = await ContextSession.resume({
    sessionId,
    store,
    provider: new MockProviderAdapter(),
    summarizer: new DeterministicSummarizer(),
    clock: new ManualClock(999_999),
    idGenerator: createSequentialIdGenerator(),
  });
  return createStateSnapshot(session.state, FIXED_CREATED_AT);
}

function committedState(): SessionStateSnapshot {
  return readJsonFixture("persisted-state.json") as SessionStateSnapshot;
}

/**
 * Loads the store's snapshot checkpoint directly (resume() silently falls back to full replay
 * when a snapshot fails to load) and folds the tail through it.
 */
async function foldThroughSnapshot(
  store: SessionStore,
): Promise<SessionStateSnapshot> {
  if (store.loadSnapshot === undefined)
    throw new Error("store lacks snapshots");
  const snapshot = await store.loadSnapshot(SESSION_ID);
  expect(snapshot).not.toBeNull();
  if (snapshot === null) throw new Error("snapshot did not load");
  expect(isValidStateSnapshot(snapshot, SESSION_ID)).toBe(true);
  expect(snapshot.seq).toBeGreaterThan(1);
  const tail = await store.loadEvents(SESSION_ID, { afterSeq: snapshot.seq });
  expect(tail.length).toBeGreaterThan(0);
  return createStateSnapshot(
    foldAll(tail, restoreStateFromSnapshot(snapshot)),
    FIXED_CREATED_AT,
  );
}

interface SqliteDump {
  readonly events: unknown[];
  readonly snapshots: unknown[];
}

function dumpSqlite(dbPath: string): SqliteDump {
  const db = new Database(dbPath, { readonly: true });
  try {
    return {
      events: db
        .query(
          "SELECT session_id, seq, event_id, event_type, timestamp, payload_json FROM cairn_events ORDER BY session_id, seq",
        )
        .all(),
      snapshots: db
        .query(
          "SELECT session_id, seq, snapshot_version, created_at, payload_json FROM cairn_snapshots ORDER BY session_id",
        )
        .all(),
    };
  } finally {
    db.close();
  }
}

describe("golden: persisted data from released versions", () => {
  test("fixtures exist (regenerate only against the base with CAIRN_UPDATE_GOLDENS=1)", async () => {
    if (UPDATE_GOLDENS) {
      await generateFixtures();
    }
    expect(readJsonFixture(SNAPSHOT_FILE)).toBeDefined();
  });

  test("JSONL session + snapshot sidecar resumes to the committed state", async () => {
    const dir = await makeTempDir();
    copyFileSync(fixturePath(JSONL_FILE), join(dir, JSONL_FILE));
    copyFileSync(fixturePath(SNAPSHOT_FILE), join(dir, SNAPSHOT_FILE));
    const store = new JsonlSessionStore({ directory: dir });

    const resumed = await resumeState(store, SESSION_ID);
    if (UPDATE_GOLDENS) {
      writeJsonFixture("persisted-state.json", resumed);
    }
    expect(resumed).toEqual(committedState());

    // The committed snapshot sidecar itself must still decode and fold to the same state.
    expect(await foldThroughSnapshot(store)).toEqual(committedState());

    // Full replay (no snapshot) folds the same log to the same state.
    const events = await store.loadEvents(SESSION_ID);
    const replayed = createStateSnapshot(
      foldAll(events, createInitialState()),
      FIXED_CREATED_AT,
    );
    expect(replayed).toEqual(committedState());
  });

  test("JSONL session without its snapshot sidecar resumes to the same state", async () => {
    const dir = await makeTempDir();
    copyFileSync(fixturePath(JSONL_FILE), join(dir, JSONL_FILE));
    const resumed = await resumeState(
      new JsonlSessionStore({ directory: dir }),
      SESSION_ID,
    );
    expect(resumed).toEqual(committedState());
  });

  test("SQLite store (events + snapshot) resumes to the committed state", async () => {
    const dir = await makeTempDir();
    const dbPath = join(dir, SQLITE_FILE);
    copyFileSync(fixturePath(SQLITE_FILE), dbPath);
    const db = new Database(dbPath);
    try {
      const store = new SqliteSessionStore({
        executor: createSyncSqliteExecutor(db),
      });
      expect(await resumeState(store, SESSION_ID)).toEqual(committedState());
      expect(await foldThroughSnapshot(store)).toEqual(committedState());
    } finally {
      db.close();
    }
  });

  test("current code writes byte-identical JSONL, snapshot, SQLite rows and handoff bundle", async () => {
    const dir = await makeTempDir();
    const bundle = await writeScenario(
      new JsonlSessionStore({ directory: dir }),
    );
    expect(readFileSync(join(dir, JSONL_FILE), "utf8")).toBe(
      readFileSync(fixturePath(JSONL_FILE), "utf8"),
    );
    expect(
      JSON.stringify(
        JSON.parse(readFileSync(join(dir, SNAPSHOT_FILE), "utf8")),
      ),
    ).toBe(JSON.stringify(readJsonFixture(SNAPSHOT_FILE)));
    expect(JSON.stringify(bundle)).toBe(
      JSON.stringify(readJsonFixture(HANDOFF_FILE)),
    );

    const dbPath = join(dir, SQLITE_FILE);
    const db = new Database(dbPath);
    await writeScenario(
      new SqliteSessionStore({ executor: createSyncSqliteExecutor(db) }),
    );
    db.close();
    expect(dumpSqlite(dbPath)).toEqual(dumpSqlite(fixturePath(SQLITE_FILE)));
  });

  test("HandoffBundle ingests into a fresh session to the committed state", async () => {
    const bundle = readJsonFixture(HANDOFF_FILE) as HandoffBundle;
    const clock = new ManualClock(50_000);
    const target = await ContextSession.open({
      sessionId: asSessionId("golden-handoff-target"),
      store: new InMemorySessionStore(),
      provider: new MockProviderAdapter(),
      summarizer: new DeterministicSummarizer(),
      clock,
      idGenerator: createSequentialIdGenerator(),
    });
    const result = await target.ingestHandoff(bundle, {
      includePlanProposal: true,
    });
    const ingested = {
      result,
      state: createStateSnapshot(target.state, FIXED_CREATED_AT),
    };
    if (UPDATE_GOLDENS) {
      writeJsonFixture("handoff-ingested-state.json", ingested);
    }
    expect(ingested).toEqual(
      readJsonFixture("handoff-ingested-state.json") as typeof ingested,
    );
  });
});
