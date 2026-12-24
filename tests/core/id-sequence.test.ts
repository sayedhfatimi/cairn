import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CanonicalEvent } from "../../src/core/index.js";
import { runIdSequenceScript } from "./__fixtures__/id-sequence-script.js";

/**
 * Characterisation test for refactor pass 1 (Task 2B, Step 0).
 *
 * `createSequentialIdGenerator` keeps ONE counter across prefixes, so the order in which
 * each code path calls `idGenerator.next()` is behaviour: it decides every persisted id.
 * This runs a fixed command script through every `ContextSession` path that generates ids
 * and pins (a) every generated id per event, inline, and (b) the whole event log, byte for
 * byte, against a fixture written by the base code (`54a93c4`, cairn 0.9.0).
 * One deliberate change since: cairn 0.9.3 made `supersedePin` keep the caller's
 * `provenance.excerptRange`, so the script's `PinSuperseded` event now carries it.
 * Another since (owner, 2026-12-23, review R2-03): automatic Stage 2 now runs only when it
 * can bring Zone 4 under `compactionThreshold`, so the script uses a threshold of 350 and
 * longer tool-exchange preambles to keep both automatic Stage-2 passes below (seq 15,
 * 33–34); only those texts and the threshold changed in the fixtures, plus one counted
 * text (the empty summary entry Stage 2's estimate counts), so `countCalls` is 44.
 * Another (2026-12-24, review R3-01, owner answer B): the script restores a span and
 * then records x-3 with no request in between, so the span sorts after x-3 and Stage 2's
 * barrier moves with it: the seq-33/34 compactions now cover u-2 + x-3 and x-4 (they
 * covered u-2 and x-3 + x-4). Only those two events and their counted summaries changed.
 *
 * Set `CAIRN_UPDATE_ID_SEQUENCE=1` to rewrite the fixture (only for a deliberate behaviour
 * change; then run `biome format --write` on it so only the changed lines differ).
 */
const FIXTURE = join(
  import.meta.dir,
  "__fixtures__",
  "id-sequence-events.json",
);
const UPDATE = process.env.CAIRN_UPDATE_ID_SEQUENCE === "1";

const ID_FIELDS = [
  "taskId",
  "pinId",
  "newPinId",
  "proposalId",
  "lessonId",
  "requestId",
  "batchId",
  "compactionId",
  "restoreId",
  "stubId",
  "consolidationId",
  "ingestId",
] as const;

function generatedIds(event: CanonicalEvent): string {
  const record = event as unknown as Record<string, unknown>;
  const ids: string[] = [];
  for (const field of ID_FIELDS) {
    const value = record[field];
    if (typeof value === "string") ids.push(`${field}=${value}`);
  }
  const artifact = record.appliedArtifact as
    | Record<string, unknown>
    | undefined;
  for (const field of ["pinId", "lessonId"] as const) {
    const value = artifact?.[field];
    if (typeof value === "string") ids.push(`artifact.${field}=${value}`);
  }
  for (const pin of (record.mergedPins as { pinId: string }[] | undefined) ??
    []) {
    ids.push(`merged=${pin.pinId}`);
  }
  const rangeStub = record.rangeStub as { stubId: string } | undefined;
  if (rangeStub !== undefined) ids.push(`rangeStub=${rangeStub.stubId}`);
  const stub = record.stub as { stubId: string } | undefined;
  if (stub !== undefined) ids.push(`stub=${stub.stubId}`);
  for (const p of (record.proposals as { proposalId: string }[] | undefined) ??
    []) {
    ids.push(`prop=${p.proposalId}`);
  }
  return `${event.seq} ${event.type} ${event.eventId}${ids.length > 0 ? ` ${ids.join(" ")}` : ""}`;
}

describe("id sequence (refactor pass 1 characterisation)", () => {
  test("every generated id of the fixed command script", async () => {
    const { events } = await runIdSequenceScript();
    expect(events.map(generatedIds)).toEqual([
      "1 SessionOpened ev-2",
      "2 TaskStarted ev-3 taskId=task-1",
      "3 PinCreated ev-5 pinId=pin-4",
      "4 ProposalCreated ev-7 proposalId=prop-6",
      "5 ProposalCreated ev-9 proposalId=prop-8",
      "6 ProposalCreated ev-11 proposalId=prop-10",
      "7 ProposalCreated ev-13 proposalId=prop-12",
      "8 ProposalCreated ev-15 proposalId=prop-14",
      "9 TurnRecorded ev-16 taskId=task-1",
      "10 TurnRecorded ev-17 taskId=task-1",
      "11 TurnRecorded ev-18 taskId=task-1",
      "12 TurnRecorded ev-19 taskId=task-1",
      "13 TurnRecorded ev-20 taskId=task-1",
      "14 MaskBatchApplied ev-21 taskId=task-1 batchId=batch-22",
      "15 CompactionRecorded ev-23 taskId=task-1 compactionId=comp-24",
      "16 RequestPreparedTelemetry ev-25 requestId=req-26",
      "17 ProposalResolved ev-28 proposalId=prop-6 artifact.pinId=pin-27",
      "18 ProposalResolved ev-30 proposalId=prop-8 artifact.lessonId=lesson-29",
      "19 ProposalResolved ev-31 proposalId=prop-10",
      "20 ProposalResolved ev-33 proposalId=prop-14 artifact.pinId=pin-32",
      "21 ProposalResolved ev-34 proposalId=prop-12",
      "22 LessonAdded ev-36 lessonId=lesson-35",
      "23 PinCreated ev-38 pinId=pin-37",
      "24 PinSuperseded ev-40 newPinId=pin-39",
      "25 PinUnpinned ev-41 pinId=pin-4",
      "26 PlanUpdated ev-42",
      "27 TurnRecorded ev-43 taskId=task-1",
      "28 SpanRestored ev-44 taskId=task-1 restoreId=restore-45",
      "29 TurnRecorded ev-46 taskId=task-1",
      "30 TurnRecorded ev-47 taskId=task-1",
      "31 TurnRecorded ev-48 taskId=task-1",
      "32 MaskBatchApplied ev-49 taskId=task-1 batchId=batch-50",
      "33 CompactionRecorded ev-51 taskId=task-1 compactionId=comp-52",
      "34 CompactionRecorded ev-53 taskId=task-1 compactionId=comp-54",
      "35 RequestPreparedTelemetry ev-55 requestId=req-56",
      "36 TaskClosed ev-57 taskId=task-1 stubId=stub-58",
      "37 PinCreated ev-60 pinId=pin-59",
      "38 PinCreated ev-62 pinId=pin-61",
      "39 TaskStarted ev-64 taskId=task-63",
      "40 TurnRecorded ev-65 taskId=task-63",
      "41 TaskClosed ev-66 taskId=task-63 stubId=stub-67",
      "42 TaskStarted ev-69 taskId=task-68",
      "43 ConsolidationCommitted ev-72 consolidationId=cons-73 merged=pin-70 rangeStub=stub-71",
      "44 HandoffIngested ev-77 ingestId=ingest-78 stub=stub-79 prop=prop-74 prop=prop-75 prop=prop-76",
      "45 PolicyUpdated ev-80",
      "46 PolicyUpdated ev-81",
      "47 PolicyUpdated ev-82",
      "48 BudgetUpdated ev-83",
      "49 TaskClosed ev-84 taskId=task-68 stubId=stub-85",
      "50 TaskStarted ev-87 taskId=task-86",
    ]);
  });

  test("the whole event log is byte-identical to the base fixture", async () => {
    const { events } = await runIdSequenceScript();
    if (UPDATE) {
      writeFileSync(FIXTURE, `${JSON.stringify(events, null, 2)}\n`);
    }
    const expected = JSON.parse(readFileSync(FIXTURE, "utf8")) as unknown;
    expect(JSON.stringify(events)).toBe(JSON.stringify(expected));
  });

  test("countTokens call count of the fixed command script", async () => {
    const { countCalls, coldCountCalls } = await runIdSequenceScript();
    expect(countCalls).toBe(44);
    expect(coldCountCalls).toBe(21);
  });
});
