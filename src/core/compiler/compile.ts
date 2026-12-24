import type {
  BudgetConflict,
  ColdCacheAdvisory,
  ColdCacheConfirmation,
  ConsolidationSuggestedAdvisory,
  PrefixTelemetry,
  PrepareBlockReason,
  RequestAdvisory,
  Zone4PressureAdvisory,
  ZoneTokenBreakdown,
} from "../domain/advisories.js";
import { resolveZone4NudgeThreshold } from "../domain/budget.js";
import { InvariantViolationError } from "../domain/errors.js";
import type { TaskId, ToolCallId, TurnId } from "../domain/ids.js";
import {
  assertNoOrphanedToolBlocks,
  validateAtomicTurnGroup,
} from "../domain/invariants.js";
import { CAIRN_TOOL_NAMES } from "../domain/model-text.js";
import type {
  MaskedToolOverlay,
  MaskedTurnOverlay,
  PrimaryCacheBreakpoint,
  RequestProjection,
  WorkingMaterialEntry,
  Zone2LivingPlan,
  Zone3Survivors,
} from "../domain/projection.js";
import type { CanonicalSessionState } from "../domain/state.js";
import {
  type AtomicTurnGroup,
  CAIRN_SCHEMA_VERSION,
  type HarnessHeader,
  type TextBlock,
} from "../domain/types.js";
import type { ProviderCapabilities } from "../ports/provider-adapter.js";
import { computePrefixFingerprint } from "./fingerprint.js";
import {
  renderLessonLine,
  renderPinLine,
  renderStubLine,
  renderWorkingEntryText,
  renderZone1Text,
  renderZone2Text,
} from "./render.js";
import {
  selectActiveConsolidatedPins,
  selectActiveLessons,
  selectActiveStubs,
  sortedByCreatedSeq,
} from "./selectors.js";
import type { SyncTokenCounter } from "./token-counter.js";
import {
  applyStage1MasksForTurn,
  collectCompactedTurnIds,
  collectStage1Masks,
  compactionAnchorSeq,
  compactionSummaryEntry,
  inPlacePinEntry,
  isActiveInPlacePin,
  liveRestoredSpans,
  provisionalProposalEntry,
  restoredSpanEntry,
  type Stage1Masks,
  zone4EntryPositions,
} from "./working-view.js";

export {
  formatLessonForCounting,
  formatPinForCounting,
  formatStubForCounting,
  formatTurnGroupForCounting,
  formatWorkingEntryForCounting,
  formatZone1ForCounting,
  formatZone2ForCounting,
  renderLessonLine,
  renderPinLine,
  renderStubLine,
  renderTurnGroupText,
  renderWorkingEntryText,
  renderZone1Text,
  renderZone2Text,
} from "./render.js";

export interface CompileProjectionInput {
  readonly state: CanonicalSessionState;
  readonly harnessHeader: HarnessHeader;
  readonly pendingInput?: readonly TextBlock[];
  readonly capabilities: ProviderCapabilities;
  readonly modelId: string;
  readonly now: number;
  readonly countTokens: (text: string) => number;
  readonly acknowledgeColdCache?: boolean;
  /**
   * The texts the provider adapter may send with a recorded turn beyond its rendered text
   * (`ProviderAdapter.replayTexts`, e.g. replayed thinking). When given, each Zone 4 turn's
   * replay texts are counted with it (Zone 4 working material, so the threshold and the
   * overflow check see them); `ContextSession` passes its adapter's. Omitted: not counted.
   */
  readonly replayTexts?: (turn: AtomicTurnGroup) => readonly string[];
}

export type CompileProjectionResult =
  | {
      readonly status: "ready";
      readonly projection: RequestProjection;
      readonly telemetry: PrefixTelemetry;
      readonly advisories: readonly RequestAdvisory[];
      readonly needsCompaction: boolean;
    }
  | {
      readonly status: "blocked";
      readonly reason: PrepareBlockReason;
      readonly telemetry: PrefixTelemetry;
      readonly advisories: readonly RequestAdvisory[];
    };

function applyMaskOverlayToTurnGroup(
  group: AtomicTurnGroup,
  masks: Stage1Masks,
  turnId: TurnId,
): {
  readonly turnGroup: AtomicTurnGroup;
  readonly appliedOverlays: readonly MaskedToolOverlay[];
  readonly appliedUserTurnOverlay?: MaskedTurnOverlay;
} {
  const turnGroup = applyStage1MasksForTurn(group, masks, turnId);
  if (turnGroup === group) {
    return { turnGroup: group, appliedOverlays: [] };
  }
  const userTurnMask = masks.userTurnMasks.get(turnId);
  if (group.kind === "user_turn" && userTurnMask !== undefined) {
    return {
      turnGroup,
      appliedOverlays: [],
      appliedUserTurnOverlay: {
        placeholder: userTurnMask.placeholder,
        archiveRef: userTurnMask.archiveRef,
      },
    };
  }
  const appliedOverlays: MaskedToolOverlay[] = [];
  const toolMasks = masks.toolMasks.get(turnId);
  if (group.kind === "tool_exchange" && toolMasks !== undefined) {
    for (const result of group.toolResults) {
      const target = toolMasks.get(result.toolCallId);
      if (target !== undefined) {
        appliedOverlays.push({
          toolCallId: result.toolCallId,
          placeholder: target.placeholder,
          archiveRef: target.archiveRef,
        });
      }
    }
  }
  return { turnGroup, appliedOverlays };
}

function buildZone3(state: CanonicalSessionState): Zone3Survivors | null {
  const activePins = selectActiveConsolidatedPins(state);
  const activeLessons = selectActiveLessons(state);
  const taskStubs = selectActiveStubs(state);

  if (
    activePins.length === 0 &&
    activeLessons.length === 0 &&
    taskStubs.length === 0
  ) {
    return null;
  }

  return { activePins, activeLessons, taskStubs };
}

interface SortableZone4Entry {
  /** Position in Zone 4: a turn's seq, or an entry's (see `zone4EntryPositions`). */
  readonly sortSeq: number;
  /** Order among entries at one position: their `createdSeq` (0 for turns and summaries). */
  readonly tieSeq: number;
  readonly entry: WorkingMaterialEntry;
}

/** The active task's uncompacted turns, with Stage-1 masks applied (validated). */
function collectTurnEntries(
  state: CanonicalSessionState,
  activeTaskId: TaskId,
  entries: SortableZone4Entry[],
): void {
  const activeTask = state.tasks.get(activeTaskId);
  if (activeTask === undefined) return;
  const masks = collectStage1Masks(state, activeTaskId);
  const replacedTurnIds = collectCompactedTurnIds(state, activeTaskId);
  for (const turnId of activeTask.turnIds) {
    if (replacedTurnIds.has(turnId)) continue;
    const recorded = state.turns.get(turnId);
    if (recorded === undefined) continue;
    const { turnGroup, appliedOverlays, appliedUserTurnOverlay } =
      applyMaskOverlayToTurnGroup(recorded.turnGroup, masks, turnId);
    validateAtomicTurnGroup(turnGroup);
    entries.push({
      sortSeq: recorded.seq,
      tieSeq: 0,
      entry: {
        kind: "turn_group",
        turnId,
        turnGroup,
        ...(appliedOverlays.length > 0
          ? { maskedToolOutputs: appliedOverlays }
          : {}),
        ...(appliedUserTurnOverlay !== undefined
          ? { maskedUserTurn: appliedUserTurnOverlay }
          : {}),
      },
    });
  }
}

/** Every Zone 4 entry of the active task, each with the seq it sorts by. */
function collectActiveTaskEntries(
  state: CanonicalSessionState,
  activeTaskId: TaskId,
): SortableZone4Entry[] {
  const entries: SortableZone4Entry[] = [];
  const positionOf = zone4EntryPositions(state, activeTaskId);

  for (const compaction of state.compactions) {
    if (compaction.taskId !== activeTaskId) continue;
    entries.push({
      sortSeq: compactionAnchorSeq(state, compaction),
      tieSeq: 0,
      entry: compactionSummaryEntry(compaction),
    });
  }

  collectTurnEntries(state, activeTaskId, entries);

  for (const pin of state.pins.values()) {
    if (isActiveInPlacePin(pin, activeTaskId)) {
      entries.push({
        sortSeq: positionOf(pin.createdSeq),
        tieSeq: pin.createdSeq,
        entry: inPlacePinEntry(pin),
      });
    }
  }

  for (const restored of liveRestoredSpans(state, activeTaskId)) {
    entries.push({
      sortSeq: positionOf(restored.createdSeq),
      tieSeq: restored.createdSeq,
      entry: restoredSpanEntry(restored),
    });
  }

  if (state.approvalMode === "provisional") {
    for (const proposal of state.proposals.values()) {
      if (
        proposal.status === "proposed" &&
        proposal.createdTaskId === activeTaskId
      ) {
        entries.push({
          sortSeq: positionOf(proposal.createdSeq),
          tieSeq: proposal.createdSeq,
          entry: provisionalProposalEntry(proposal),
        });
      }
    }
  }

  return entries;
}

/** Structural post-condition: zero orphaned tool_use/tool_result across compiled Zone 4. */
function assertNoOrphanedZone4ToolBlocks(
  compiled: readonly WorkingMaterialEntry[],
): void {
  const toolBlocks: {
    readonly kind: string;
    readonly toolCallId: ToolCallId;
  }[] = [];
  for (const item of compiled) {
    if (item.kind === "turn_group" && item.turnGroup.kind === "tool_exchange") {
      for (const use of item.turnGroup.toolUses) {
        toolBlocks.push({ kind: "tool_use", toolCallId: use.toolCallId });
      }
      for (const result of item.turnGroup.toolResults) {
        toolBlocks.push({ kind: "tool_result", toolCallId: result.toolCallId });
      }
    }
  }
  assertNoOrphanedToolBlocks(toolBlocks);
}

function buildZone4(
  state: CanonicalSessionState,
  pendingInput?: readonly TextBlock[],
): readonly WorkingMaterialEntry[] {
  const entries =
    state.activeTaskId !== null
      ? collectActiveTaskEntries(state, state.activeTaskId)
      : [];

  entries.sort((a, b) => a.sortSeq - b.sortSeq || a.tieSeq - b.tieSeq);
  const compiled = entries.map((e) => e.entry);

  if (pendingInput !== undefined && pendingInput.length > 0) {
    compiled.push({
      kind: "pending_input",
      content: pendingInput,
    });
  }

  assertNoOrphanedZone4ToolBlocks(compiled);
  return compiled;
}

function assertValidCompileInput(
  capabilities: ProviderCapabilities,
  now: number,
): void {
  if (
    !Number.isFinite(capabilities.maxContextWindow) ||
    capabilities.maxContextWindow <= 0
  ) {
    throw new InvariantViolationError(
      `ProviderCapabilities.maxContextWindow must be a positive finite number (got ${String(capabilities.maxContextWindow)}).`,
    );
  }
  if (
    !Number.isFinite(capabilities.cacheTTLMs) ||
    capabilities.cacheTTLMs < 0
  ) {
    throw new InvariantViolationError(
      `ProviderCapabilities.cacheTTLMs must be a non-negative finite number (got ${String(capabilities.cacheTTLMs)}).`,
    );
  }
  if (!Number.isFinite(now)) {
    throw new InvariantViolationError(
      `compileProjection() requires a finite timestamp (got ${String(now)}).`,
    );
  }
}

interface ZoneTokenCounts {
  readonly zone1Tokens: number;
  readonly zone2Tokens: number;
  readonly zone3PinsTokens: number;
  readonly zone3LessonsTokens: number;
  readonly zone3StubsTokens: number;
  readonly zone4WithoutPendingTokens: number;
  readonly pendingInputTokens: number;
  readonly inPlacePinTokens: number;
}

/** Token accounting per zone (counts zones 1, 2, 3, then each Zone 4 entry, in that order). */
function countZoneTokens(
  harnessHeader: HarnessHeader,
  zone2LivingPlan: Zone2LivingPlan | null,
  zone3Survivors: Zone3Survivors | null,
  zone4WorkingMaterial: readonly WorkingMaterialEntry[],
  countTokens: SyncTokenCounter,
  replayTexts: ((turn: AtomicTurnGroup) => readonly string[]) | undefined,
): ZoneTokenCounts {
  const zone1Tokens = countTokens(renderZone1Text(harnessHeader));
  const zone2Tokens =
    zone2LivingPlan !== null
      ? countTokens(renderZone2Text(zone2LivingPlan))
      : 0;

  let zone3PinsTokens = 0;
  let zone3LessonsTokens = 0;
  let zone3StubsTokens = 0;
  if (zone3Survivors !== null) {
    for (const pin of zone3Survivors.activePins) {
      zone3PinsTokens += countTokens(renderPinLine(pin));
    }
    for (const lesson of zone3Survivors.activeLessons) {
      zone3LessonsTokens += countTokens(renderLessonLine(lesson));
    }
    for (const stub of zone3Survivors.taskStubs) {
      zone3StubsTokens += countTokens(renderStubLine(stub));
    }
  }

  let zone4WithoutPendingTokens = 0;
  let pendingInputTokens = 0;
  let inPlacePinTokens = 0;
  for (const entry of zone4WorkingMaterial) {
    let tokens = countTokens(renderWorkingEntryText(entry));
    if (entry.kind === "turn_group" && replayTexts !== undefined) {
      for (const text of replayTexts(entry.turnGroup)) {
        tokens += countTokens(text);
      }
    }
    if (entry.kind === "pending_input") {
      pendingInputTokens += tokens;
    } else {
      zone4WithoutPendingTokens += tokens;
      if (entry.kind === "in_place_pin") {
        inPlacePinTokens += tokens;
      }
    }
  }

  return {
    zone1Tokens,
    zone2Tokens,
    zone3PinsTokens,
    zone3LessonsTokens,
    zone3StubsTokens,
    zone4WithoutPendingTokens,
    pendingInputTokens,
    inPlacePinTokens,
  };
}

/** Soft cap advisory for Pins consolidation (Zone 3 plus in-place pin tokens over `pinsSoftCap`). */
function consolidationSuggestedAdvisory(
  state: CanonicalSessionState,
  zone3PinsTokens: number,
  inPlacePinTokens: number,
): ConsolidationSuggestedAdvisory | null {
  const activePinsCount = [...state.pins.values()].filter(
    (p) => p.status === "active",
  ).length;
  const totalActivePinTokens = zone3PinsTokens + inPlacePinTokens;
  if (!(totalActivePinTokens > state.budget.pinsSoftCap)) {
    return null;
  }
  return {
    kind: "ConsolidationSuggestedAdvisory",
    activePinCount: activePinsCount,
    activePinTokens: totalActivePinTokens,
    pinsSoftCap: state.budget.pinsSoftCap,
    message: `Active pins (${totalActivePinTokens} tokens across ${activePinsCount} pins) exceed pinsSoftCap (${state.budget.pinsSoftCap}). Consider running consolidatePins.`,
  };
}

/**
 * Opt-in Zone 4 pressure nudge for reversible/autonomous controller modes (never emitted
 * in default "human" mode; message stays deterministic for KV-cache stability).
 */
function zone4PressureAdvisory(
  state: CanonicalSessionState,
  zone4WorkingTotal: number,
): Zone4PressureAdvisory | null {
  const zone4NudgeThreshold = resolveZone4NudgeThreshold(state.budget);
  if (
    state.activeTaskId === null ||
    !(
      state.controllerMode === "reversible" ||
      state.controllerMode === "autonomous"
    ) ||
    !(zone4NudgeThreshold > 0) ||
    !(zone4WorkingTotal >= zone4NudgeThreshold)
  ) {
    return null;
  }
  const activeModelPinIds = sortedByCreatedSeq(
    state.pins.values(),
    (p) => p.status === "active" && p.authority === "model_autonomous",
  ).map((p) => p.pinId);
  const actionHint =
    state.controllerMode === "autonomous"
      ? `save durable cross-phase facts or contracts with ${CAIRN_TOOL_NAMES.pin} (or update/remove rolling status pins with ${CAIRN_TOOL_NAMES.supersedePin} / ${CAIRN_TOOL_NAMES.unpin} instead of stacking duplicates) and call ${CAIRN_TOOL_NAMES.closeTask} with a concise stub to prune working history losslessly`
      : `call ${CAIRN_TOOL_NAMES.closeTask} with a concise stub to prune working history losslessly`;
  return {
    kind: "Zone4PressureAdvisory",
    taskId: state.activeTaskId,
    workingTokens: zone4WorkingTotal,
    nudgeThreshold: zone4NudgeThreshold,
    compactionThreshold: state.budget.compactionThreshold,
    controllerMode: state.controllerMode,
    ...(activeModelPinIds.length > 0 ? { activeModelPinIds } : {}),
    message: `Context window management (${state.controllerMode} mode): Zone 4 working context has reached the ${zone4NudgeThreshold}-token threshold (compaction threshold: ${state.budget.compactionThreshold}). At the end of a self-contained phase or before starting a new phase, ${actionHint} (archived turns remain searchable via ${CAIRN_TOOL_NAMES.restore}).`,
  };
}

export function compileProjection(
  input: CompileProjectionInput,
): CompileProjectionResult {
  const {
    state,
    harnessHeader,
    pendingInput,
    capabilities,
    modelId,
    now,
    countTokens,
    acknowledgeColdCache = false,
    replayTexts,
  } = input;

  assertValidCompileInput(capabilities, now);

  const zone2LivingPlan: Zone2LivingPlan | null =
    state.livingPlan !== null
      ? {
          revision: state.livingPlan.revision,
          content: state.livingPlan.content,
        }
      : null;

  const zone3Survivors = buildZone3(state);
  const primaryCacheBreakpoint: PrimaryCacheBreakpoint = {
    afterZone: zone3Survivors !== null ? 3 : zone2LivingPlan !== null ? 2 : 1,
  };
  const zone4WorkingMaterial = buildZone4(state, pendingInput);

  const prefixFingerprint = computePrefixFingerprint(
    harnessHeader,
    zone2LivingPlan,
    zone3Survivors,
  );

  const projection: RequestProjection = {
    schemaVersion: CAIRN_SCHEMA_VERSION,
    zone1Header: harnessHeader,
    zone2LivingPlan,
    zone3Survivors,
    primaryCacheBreakpoint,
    zone4WorkingMaterial,
    prefixFingerprint,
  };

  const {
    zone1Tokens,
    zone2Tokens,
    zone3PinsTokens,
    zone3LessonsTokens,
    zone3StubsTokens,
    zone4WithoutPendingTokens,
    pendingInputTokens,
    inPlacePinTokens,
  } = countZoneTokens(
    harnessHeader,
    zone2LivingPlan,
    zone3Survivors,
    zone4WorkingMaterial,
    countTokens,
    replayTexts,
  );
  const zone3TotalTokens =
    zone3PinsTokens + zone3LessonsTokens + zone3StubsTokens;

  const protectedTokens = zone1Tokens + zone2Tokens + zone3TotalTokens;
  const totalInput =
    protectedTokens + zone4WithoutPendingTokens + pendingInputTokens;
  const availableWorkingHeadroom =
    capabilities.maxContextWindow -
    state.budget.outputReserve -
    protectedTokens;

  const breakdown: ZoneTokenBreakdown = {
    zone1Header: zone1Tokens,
    zone2LivingPlan: zone2Tokens,
    zone3Survivors: zone3TotalTokens,
    zone3Pins: zone3PinsTokens,
    zone3Lessons: zone3LessonsTokens,
    zone3Stubs: zone3StubsTokens,
    zone4WorkingMaterial: zone4WithoutPendingTokens,
    pendingInput: pendingInputTokens,
    totalInput,
    outputReserve: state.budget.outputReserve,
    maxContextWindow: capabilities.maxContextWindow,
    availableWorkingHeadroom,
  };

  const idleTimeMs =
    state.lastRequestAt !== null ? Math.max(0, now - state.lastRequestAt) : 0;
  const coldCacheDetected =
    state.lastRequestAt !== null &&
    idleTimeMs > capabilities.cacheTTLMs &&
    zone4WithoutPendingTokens >= state.budget.coldCacheThresholdTokens;

  const telemetry: PrefixTelemetry = {
    prefixFingerprint,
    modelId,
    zoneTokens: breakdown,
    lastRequestAt: state.lastRequestAt,
    coldCacheDetected,
  };

  const advisories: RequestAdvisory[] = [];

  // 1. Hard protected headroom guard (never silently evict Pins, Lessons, Stubs, or Living Plan)
  if (availableWorkingHeadroom < state.budget.minWorkingHeadroom) {
    const conflict: BudgetConflict = {
      kind: "BudgetConflict",
      cause: "protected_headroom_breached",
      breakdown,
      minWorkingHeadroom: state.budget.minWorkingHeadroom,
      inPlacePinTokens,
      message: `Protected zones (${protectedTokens} tokens) leave only ${availableWorkingHeadroom} tokens of working headroom, below minWorkingHeadroom (${state.budget.minWorkingHeadroom}). Unpin, consolidate, or adjust budget.`,
    };
    return { status: "blocked", reason: conflict, telemetry, advisories };
  }

  // 2. Cold-cache resume guardrail
  if (coldCacheDetected) {
    if (state.coldCacheMode === "confirm" && !acknowledgeColdCache) {
      const confirmation: ColdCacheConfirmation = {
        kind: "ColdCacheConfirmation",
        idleTimeMs,
        cacheTTLMs: capabilities.cacheTTLMs,
        staleWorkingTokens: zone4WithoutPendingTokens,
        message: `Session idle for ${idleTimeMs}ms (exceeds cacheTTL ${capabilities.cacheTTLMs}ms) with ${zone4WithoutPendingTokens} tokens of stale working material. Confirm before paying a cold-cache write, or close/compact the task first.`,
      };
      return { status: "blocked", reason: confirmation, telemetry, advisories };
    }
    if (state.coldCacheMode === "advisory") {
      const advisory: ColdCacheAdvisory = {
        kind: "ColdCacheAdvisory",
        idleTimeMs,
        cacheTTLMs: capabilities.cacheTTLMs,
        staleWorkingTokens: zone4WithoutPendingTokens,
        message: `Cold-cache resume detected (idle ${idleTimeMs}ms > cacheTTL ${capabilities.cacheTTLMs}ms) with ${zone4WithoutPendingTokens} tokens of active working material. Consider closing or compacting the task before continuing.`,
      };
      advisories.push(advisory);
    }
  }

  // 3. Soft cap advisory for Pins consolidation
  const consolidation = consolidationSuggestedAdvisory(
    state,
    zone3PinsTokens,
    inPlacePinTokens,
  );
  if (consolidation !== null) {
    advisories.push(consolidation);
  }

  // 3b. Opt-in Zone 4 pressure nudge for reversible/autonomous controller modes
  const pressure = zone4PressureAdvisory(
    state,
    zone4WithoutPendingTokens + pendingInputTokens,
  );
  if (pressure !== null) {
    advisories.push(pressure);
  }

  // 4. Working-material hard overflow check (never silently drop in-place pins or truncate)
  if (totalInput + state.budget.outputReserve > capabilities.maxContextWindow) {
    const conflict: BudgetConflict = {
      kind: "BudgetConflict",
      cause: "working_material_overflow",
      breakdown,
      minWorkingHeadroom: state.budget.minWorkingHeadroom,
      inPlacePinTokens,
      message: `Compiled request (${totalInput} input + ${state.budget.outputReserve} outputReserve) exceeds maxContextWindow (${capabilities.maxContextWindow}). Compact working material, close the task, or unpin in-place pins (${inPlacePinTokens} tokens).`,
    };
    return { status: "blocked", reason: conflict, telemetry, advisories };
  }

  const needsCompaction =
    zone4WithoutPendingTokens + pendingInputTokens >
    state.budget.compactionThreshold;

  return {
    status: "ready",
    projection,
    telemetry,
    advisories,
    needsCompaction,
  };
}
