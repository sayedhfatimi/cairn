import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type ArchiveRef,
  asCompactionId,
  asLessonId,
  asPinId,
  asProposalId,
  asRestoreId,
  asStubId,
  asTaskId,
  asToolCallId,
  asTurnId,
  CAIRN_SCHEMA_VERSION,
  type HarnessHeader,
  type Lesson,
  type Pin,
  type RequestProjection,
  type TaskStub,
} from "../../src/core/index.js";

export const FIXTURES_DIR = join(import.meta.dir, "__fixtures__");

/** The released source (cairn 0.8.1) every golden fixture was generated from. */
export const GOLDEN_BASE_COMMIT = "1281899";

/**
 * Set `CAIRN_UPDATE_GOLDENS=1` to (re)write golden fixtures from the current code.
 * Golden fixtures are written once against the base and must stay unchanged by refactors,
 * so update mode refuses to run unless `src/` is identical to `GOLDEN_BASE_COMMIT`.
 * Always regenerate with the whole `tests/golden` directory (no `-t` filter).
 */
export const UPDATE_GOLDENS = process.env.CAIRN_UPDATE_GOLDENS === "1";

if (UPDATE_GOLDENS) {
  const diff = Bun.spawnSync(
    ["git", "diff", "--quiet", GOLDEN_BASE_COMMIT, "--", "src"],
    { cwd: join(import.meta.dir, "..", "..") },
  );
  if (diff.exitCode !== 0) {
    throw new Error(
      `CAIRN_UPDATE_GOLDENS=1 refused: src/ differs from ${GOLDEN_BASE_COMMIT}. Golden fixtures pin the released behaviour and must not be re-based on refactored code.`,
    );
  }
}

export function fixturePath(name: string): string {
  return join(FIXTURES_DIR, name);
}

export function readJsonFixture(name: string): unknown {
  return JSON.parse(readFileSync(fixturePath(name), "utf8"));
}

/** Writes a JSON fixture (pretty-printed; run `biome format --write` afterwards). */
export function writeJsonFixture(name: string, value: unknown): void {
  writeFileSync(fixturePath(name), `${JSON.stringify(value, null, 2)}\n`);
}

const archive = (ref: string): ArchiveRef => ref as ArchiveRef;

export const GOLDEN_HEADER: HarnessHeader = {
  systemPrompt: "You are a careful TypeScript engineer.",
  standingRules: ["Prefer pure functions.", "Never truncate tool output."],
  toolDefinitions: [
    {
      name: "read_file",
      description: "Read a file from disk",
      inputSchema: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
    },
    {
      name: "cairn_restore",
      description: "Restore archived context read-only",
      inputSchema: {
        type: "object",
        properties: { archiveRef: { type: "string" } },
        required: ["archiveRef"],
      },
    },
  ],
};

export const GOLDEN_PINS: readonly Pin[] = [
  {
    pinId: asPinId("pin-human"),
    kind: "verbatim",
    status: "active",
    placement: "consolidated",
    content: "JWT audience must equal checkout-api.",
    epistemicStatus: "authoritative",
    provenance: { sourceTaskId: asTaskId("task-1") },
    createdTaskId: asTaskId("task-1"),
    createdAt: 1_000,
    createdSeq: 3,
  },
  {
    pinId: asPinId("pin-model"),
    kind: "distilled",
    status: "active",
    placement: "consolidated",
    content: "Retry budget is 3 attempts with jitter.",
    epistemicStatus: "authoritative",
    authority: "model_autonomous",
    provenance: {
      sourceTaskId: asTaskId("task-1"),
      sourceTurnId: asTurnId("t-1"),
    },
    createdTaskId: asTaskId("task-1"),
    createdAt: 1_100,
    createdSeq: 4,
  },
];

export const GOLDEN_LESSONS: readonly Lesson[] = [
  {
    lessonId: asLessonId("lesson-1"),
    content: "tool_result blocks must precede trailing text.",
    tokenCount: 12,
    status: "active",
    epistemicStatus: "authoritative",
    sourceTaskId: asTaskId("task-1"),
    createdAt: 1_200,
    createdSeq: 5,
  },
];

export const GOLDEN_STUBS: readonly TaskStub[] = [
  {
    stubId: asStubId("stub-1"),
    taskId: asTaskId("task-1"),
    outcome: "completed",
    summaryLine: "Audited auth.ts",
    archiveRefs: [archive("cairn://sess-g/task-1")],
    status: "active",
    createdAt: 1_300,
    createdSeq: 6,
  },
  {
    stubId: asStubId("stub-2"),
    taskId: asTaskId("task-2"),
    outcome: "abandoned",
    summaryLine: "Dropped retry spike",
    archiveRefs: [
      archive("cairn://sess-g/task-2"),
      archive("cairn://sess-g/task-2/t-9"),
    ],
    status: "active",
    authority: "model_autonomous",
    createdAt: 1_400,
    createdSeq: 7,
  },
];

/** One fixed projection exercising every `WorkingMaterialEntry` kind and every Zone 1–3 shape. */
export const GOLDEN_PROJECTION: RequestProjection = {
  schemaVersion: CAIRN_SCHEMA_VERSION,
  zone1Header: GOLDEN_HEADER,
  zone2LivingPlan: {
    revision: 2,
    content: "1. Ship adapters\n2. Verify caching",
  },
  zone3Survivors: {
    activePins: GOLDEN_PINS,
    activeLessons: GOLDEN_LESSONS,
    taskStubs: GOLDEN_STUBS,
  },
  primaryCacheBreakpoint: { afterZone: 3 },
  zone4WorkingMaterial: [
    {
      kind: "compaction_summary",
      compactionId: asCompactionId("compact-1"),
      summaryText: "Read config and found two flags.",
      provenanceTurnIds: [asTurnId("t-0a"), asTurnId("t-0b")],
      epistemicStatus: "derived",
    },
    {
      kind: "turn_group",
      turnId: asTurnId("t-1"),
      turnGroup: {
        kind: "user_turn",
        turnId: asTurnId("t-1"),
        content: [
          { kind: "text", text: "Please audit auth.ts" },
          { kind: "text", text: "and the retry helper." },
        ],
        timestamp: 2_000,
      },
    },
    {
      kind: "turn_group",
      turnId: asTurnId("t-2"),
      turnGroup: {
        kind: "tool_exchange",
        turnId: asTurnId("t-2"),
        assistantPreamble: [{ kind: "text", text: "Reading both files." }],
        toolUses: [
          {
            kind: "tool_use",
            toolCallId: asToolCallId("tc-1"),
            name: "read_file",
            input: { path: "src/auth.ts" },
            providerMetadata: { thoughtSignature: "sig-abc" },
          },
          {
            kind: "tool_use",
            toolCallId: asToolCallId("tc-2"),
            name: "read_file",
            input: { path: "src/missing.ts" },
          },
        ],
        toolResults: [
          {
            kind: "tool_result",
            toolCallId: asToolCallId("tc-1"),
            content:
              "[Masked tool output (300 tok) — restore via cairn://sess-g/task-3/t-2/tc-1]",
          },
          {
            kind: "tool_result",
            toolCallId: asToolCallId("tc-2"),
            content: "ENOENT: no such file",
            isError: true,
          },
        ],
        timestamp: 2_100,
      },
      maskedToolOutputs: [
        {
          toolCallId: asToolCallId("tc-1"),
          placeholder:
            "[Masked tool output (300 tok) — restore via cairn://sess-g/task-3/t-2/tc-1]",
          archiveRef: archive("cairn://sess-g/task-3/t-2/tc-1"),
        },
      ],
    },
    {
      kind: "turn_group",
      turnId: asTurnId("t-3"),
      turnGroup: {
        kind: "assistant_turn",
        turnId: asTurnId("t-3"),
        content: [{ kind: "text", text: "auth.ts checks the audience." }],
        timestamp: 2_200,
      },
    },
    {
      kind: "turn_group",
      turnId: asTurnId("t-4"),
      turnGroup: {
        kind: "user_turn",
        turnId: asTurnId("t-4"),
        content: [
          {
            kind: "text",
            text: "[Masked subagent envelope (900 tok) — restore via cairn://sess-g/task-3/t-4]",
          },
        ],
        timestamp: 2_300,
      },
      maskedUserTurn: {
        placeholder:
          "[Masked subagent envelope (900 tok) — restore via cairn://sess-g/task-3/t-4]",
        archiveRef: archive("cairn://sess-g/task-3/t-4"),
      },
    },
    {
      kind: "restored_span",
      restoreId: asRestoreId("restore-1"),
      archiveRef: archive("cairn://sess-g/task-1"),
      sourceTaskId: asTaskId("task-1"),
      content: "user: Audit auth.ts\n---\nassistant: Done.",
    },
    {
      kind: "in_place_pin",
      pinId: asPinId("pin-inplace-human"),
      pinKind: "verbatim",
      content: "Do not change the public API.",
    },
    {
      kind: "in_place_pin",
      pinId: asPinId("pin-inplace-model"),
      pinKind: "distilled",
      content: "Rolling status: auth audited.",
      authority: "model_autonomous",
      sourceTurnId: asTurnId("t-3"),
    },
    {
      kind: "provisional_proposal",
      proposalId: asProposalId("prop-1"),
      proposalKind: "plan",
      marker: "[PROVISIONAL — UNAPPROVED]",
      content: "Add retries (reason: flaky upstream)",
    },
    {
      kind: "pending_input",
      content: [
        { kind: "text", text: "Now fix the retry helper." },
        { kind: "text", text: "Keep it small." },
      ],
    },
  ],
  prefixFingerprint: "sha256:golden-fixture",
};

/**
 * Minimal projection: system prompt only, no Zone 2/3, Zone 4 starting with an assistant turn
 * (forces the "[Session context resumed]" placeholder), an empty text block, a tool exchange
 * without preamble or thought signature, and a tool result whose id has no matching tool use
 * (Gemini's `unknown_tool` fallback name).
 */
export const GOLDEN_PROJECTION_MINIMAL: RequestProjection = {
  schemaVersion: CAIRN_SCHEMA_VERSION,
  zone1Header: { systemPrompt: "Minimal system prompt." },
  zone2LivingPlan: null,
  zone3Survivors: null,
  primaryCacheBreakpoint: { afterZone: 1 },
  zone4WorkingMaterial: [
    {
      kind: "turn_group",
      turnId: asTurnId("m-1"),
      turnGroup: {
        kind: "assistant_turn",
        turnId: asTurnId("m-1"),
        content: [{ kind: "text", text: "Resuming where we left off." }],
        timestamp: 1,
      },
    },
    {
      kind: "turn_group",
      turnId: asTurnId("m-2"),
      turnGroup: {
        kind: "user_turn",
        turnId: asTurnId("m-2"),
        content: [
          { kind: "text", text: "" },
          { kind: "text", text: "Continue." },
        ],
        timestamp: 2,
      },
    },
    {
      kind: "turn_group",
      turnId: asTurnId("m-3"),
      turnGroup: {
        kind: "tool_exchange",
        turnId: asTurnId("m-3"),
        toolUses: [
          {
            kind: "tool_use",
            toolCallId: asToolCallId("m-tc1"),
            name: "list_dir",
            input: undefined,
          },
          {
            kind: "tool_use",
            toolCallId: asToolCallId("m-tc2"),
            name: "grep",
            input: "raw-string-input",
          },
        ],
        toolResults: [
          {
            kind: "tool_result",
            toolCallId: asToolCallId("m-tc1"),
            content: "a.ts\nb.ts",
          },
          {
            kind: "tool_result",
            toolCallId: asToolCallId("m-orphan"),
            content: "orphan result",
          },
        ],
        timestamp: 3,
      },
    },
  ],
  prefixFingerprint: "sha256:golden-minimal",
};

/** Zone 2 without Zone 3 (breakpoint after Zone 2); header with rules but no tools; empty Zone 4. */
export const GOLDEN_PROJECTION_PLAN_ONLY: RequestProjection = {
  schemaVersion: CAIRN_SCHEMA_VERSION,
  zone1Header: {
    systemPrompt: "Plan-only system prompt.",
    standingRules: ["Rule A."],
  },
  zone2LivingPlan: { revision: 1, content: "Single step plan" },
  zone3Survivors: null,
  primaryCacheBreakpoint: { afterZone: 2 },
  zone4WorkingMaterial: [],
  prefixFingerprint: "sha256:golden-plan-only",
};

/** Partial Zone 3 (lessons only, no pins or stubs); header with tools but no rules; pending input only. */
export const GOLDEN_PROJECTION_LESSONS_ONLY: RequestProjection = {
  schemaVersion: CAIRN_SCHEMA_VERSION,
  zone1Header: {
    systemPrompt: "Lessons-only system prompt.",
    toolDefinitions: GOLDEN_HEADER.toolDefinitions ?? [],
  },
  zone2LivingPlan: null,
  zone3Survivors: {
    activePins: [],
    activeLessons: GOLDEN_LESSONS,
    taskStubs: [],
  },
  primaryCacheBreakpoint: { afterZone: 3 },
  zone4WorkingMaterial: [
    { kind: "pending_input", content: [{ kind: "text", text: "Go." }] },
  ],
  prefixFingerprint: "sha256:golden-lessons-only",
};
