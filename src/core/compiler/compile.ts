import {
  type BudgetConflict,
  type ColdCacheAdvisory,
  type ColdCacheConfirmation,
  type ConsolidationSuggestedAdvisory,
  type PrefixTelemetry,
  type PrepareBlockReason,
  type RequestAdvisory,
  resolveZone4NudgeThreshold,
  type Zone4PressureAdvisory,
  type ZoneTokenBreakdown,
} from "../domain/budget.js";
import type {
  Lesson,
  Pin,
  ProposalPayload,
  TaskStub,
} from "../domain/entities.js";
import { InvariantViolationError } from "../domain/errors.js";
import type { ToolCallId, TurnId } from "../domain/ids.js";
import {
  assertNoOrphanedToolBlocks,
  validateAtomicTurnGroup,
} from "../domain/invariants.js";
import {
  CAIRN_TOOL_NAMES,
  PROVISIONAL_MARKER,
  RESTORED_ARCHIVE_LABEL,
} from "../domain/model-text.js";
import type { CanonicalSessionState } from "../domain/state.js";
import {
  type AtomicTurnGroup,
  CAIRN_SCHEMA_VERSION,
  type HarnessHeader,
  type TextBlock,
} from "../domain/types.js";
import type { ProviderCapabilities } from "../ports/provider-adapter.js";
import { canonicalStringify, computePrefixFingerprint } from "./fingerprint.js";
import type {
  MaskedToolOverlay,
  MaskedTurnOverlay,
  PrimaryCacheBreakpoint,
  RequestProjection,
  WorkingMaterialEntry,
  Zone2LivingPlan,
  Zone3Survivors,
} from "./projection.js";

export interface CompileProjectionInput {
  readonly state: CanonicalSessionState;
  readonly harnessHeader: HarnessHeader;
  readonly pendingInput?: readonly TextBlock[];
  readonly capabilities: ProviderCapabilities;
  readonly modelId: string;
  readonly now: number;
  readonly countTokens: (text: string) => number;
  readonly acknowledgeColdCache?: boolean;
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

export function formatZone1ForCounting(header: HarnessHeader): string {
  const parts: string[] = [header.systemPrompt];
  if (header.standingRules !== undefined && header.standingRules.length > 0) {
    parts.push(header.standingRules.join("\n"));
  }
  if (
    header.toolDefinitions !== undefined &&
    header.toolDefinitions.length > 0
  ) {
    parts.push(canonicalStringify(header.toolDefinitions));
  }
  return parts.join("\n\n");
}

export function formatZone2ForCounting(plan: Zone2LivingPlan): string {
  return `[Living Plan rev ${plan.revision}]\n${plan.content}`;
}

export function formatPinForCounting(pin: Pin): string {
  const authorityTag = pin.authority === "model_autonomous" ? ", MODEL" : "";
  return `[Pin ${pin.pinId} (${pin.kind}${authorityTag})]: ${pin.content}`;
}

export function formatLessonForCounting(lesson: Lesson): string {
  return `[Lesson ${lesson.lessonId}]: ${lesson.content}`;
}

export function formatStubForCounting(stub: TaskStub): string {
  const refs = stub.archiveRefs.join(", ");
  const authorityTag = stub.authority === "model_autonomous" ? ", MODEL" : "";
  return `[Task Stub ${stub.stubId} (${stub.outcome}${authorityTag})]: ${stub.summaryLine} (archive: ${refs})`;
}

export function formatTurnGroupForCounting(group: AtomicTurnGroup): string {
  if (group.kind === "user_turn" || group.kind === "assistant_turn") {
    return group.content.map((b) => b.text).join("\n");
  }
  const parts: string[] = [];
  if (group.assistantPreamble !== undefined) {
    for (const block of group.assistantPreamble) {
      parts.push(block.text);
    }
  }
  for (const use of group.toolUses) {
    parts.push(
      `tool_use:${use.name}:${use.toolCallId}:${canonicalStringify(use.input)}`,
    );
  }
  for (const result of group.toolResults) {
    parts.push(`tool_result:${result.toolCallId}:${result.content}`);
  }
  return parts.join("\n");
}

export function formatWorkingEntryForCounting(
  entry: WorkingMaterialEntry,
): string {
  switch (entry.kind) {
    case "turn_group":
      return formatTurnGroupForCounting(entry.turnGroup);
    case "compaction_summary":
      return `[Mid-Task Summary (derived, unpinned) ${entry.compactionId}]: ${entry.summaryText}`;
    case "restored_span":
      return `${RESTORED_ARCHIVE_LABEL} ${entry.archiveRef}]: ${entry.content}`;
    case "in_place_pin": {
      const authorityTag =
        entry.authority === "model_autonomous" ? ", MODEL" : "";
      return `[Pinned (${entry.pinKind}${authorityTag}) ${entry.pinId}]: ${entry.content}`;
    }
    case "provisional_proposal":
      return `${entry.marker} [${entry.proposalKind} ${entry.proposalId}]: ${entry.content}`;
    case "pending_input":
      return entry.content.map((b) => b.text).join("\n");
  }
}

function formatProposalContent(payload: ProposalPayload): string {
  switch (payload.kind) {
    case "pin":
      return payload.content;
    case "lesson":
      return payload.content;
    case "plan":
      return `${payload.content} (reason: ${payload.reason})`;
  }
}

function applyMaskOverlayToTurnGroup(
  group: AtomicTurnGroup,
  toolOverlays: ReadonlyMap<ToolCallId, MaskedToolOverlay> | undefined,
  userTurnOverlay: MaskedTurnOverlay | undefined,
): {
  readonly turnGroup: AtomicTurnGroup;
  readonly appliedOverlays: readonly MaskedToolOverlay[];
  readonly appliedUserTurnOverlay?: MaskedTurnOverlay;
} {
  if (group.kind === "user_turn" && userTurnOverlay !== undefined) {
    return {
      turnGroup: {
        ...group,
        content: [{ kind: "text", text: userTurnOverlay.placeholder }],
      },
      appliedOverlays: [],
      appliedUserTurnOverlay: userTurnOverlay,
    };
  }

  if (
    group.kind !== "tool_exchange" ||
    toolOverlays === undefined ||
    toolOverlays.size === 0
  ) {
    return { turnGroup: group, appliedOverlays: [] };
  }

  const applied: MaskedToolOverlay[] = [];
  const nextResults = group.toolResults.map((result) => {
    const overlay = toolOverlays.get(result.toolCallId);
    if (overlay === undefined) {
      return result;
    }
    applied.push(overlay);
    return {
      ...result,
      content: overlay.placeholder,
    };
  });

  if (applied.length === 0) {
    return { turnGroup: group, appliedOverlays: [] };
  }

  return {
    turnGroup: {
      ...group,
      toolResults: nextResults,
    },
    appliedOverlays: applied,
  };
}

function buildZone3(state: CanonicalSessionState): Zone3Survivors | null {
  const activePins = [...state.pins.values()]
    .filter((p) => p.status === "active" && p.placement === "consolidated")
    .sort((a, b) => a.createdSeq - b.createdSeq);

  const activeLessons = [...state.lessons.values()]
    .filter((l) => l.status === "active")
    .sort((a, b) => a.createdSeq - b.createdSeq);

  const taskStubs = [...state.stubs.values()]
    .filter((s) => s.status === "active")
    .sort((a, b) => a.createdSeq - b.createdSeq);

  if (
    activePins.length === 0 &&
    activeLessons.length === 0 &&
    taskStubs.length === 0
  ) {
    return null;
  }

  return { activePins, activeLessons, taskStubs };
}

function buildZone4(
  state: CanonicalSessionState,
  pendingInput?: readonly TextBlock[],
): readonly WorkingMaterialEntry[] {
  const entries: {
    readonly sortSeq: number;
    readonly entry: WorkingMaterialEntry;
  }[] = [];

  const activeTaskId = state.activeTaskId;
  if (activeTaskId !== null) {
    const activeTask = state.tasks.get(activeTaskId);
    const masksByTurn = new Map<TurnId, Map<ToolCallId, MaskedToolOverlay>>();
    const userTurnMasks = new Map<TurnId, MaskedTurnOverlay>();
    for (const batch of state.maskBatches) {
      if (batch.taskId !== activeTaskId) continue;
      for (const target of batch.targets) {
        if (target.targetKind === "user_turn") {
          userTurnMasks.set(target.turnId, {
            placeholder: target.placeholder,
            archiveRef: target.archiveRef,
          });
          continue;
        }
        if (target.toolCallId === undefined) continue;
        let turnMasks = masksByTurn.get(target.turnId);
        if (turnMasks === undefined) {
          turnMasks = new Map();
          masksByTurn.set(target.turnId, turnMasks);
        }
        turnMasks.set(target.toolCallId, {
          toolCallId: target.toolCallId,
          placeholder: target.placeholder,
          archiveRef: target.archiveRef,
        });
      }
    }

    const replacedTurnIds = new Set<TurnId>();
    const activeCompactions = state.compactions.filter(
      (c) => c.taskId === activeTaskId,
    );
    for (const comp of activeCompactions) {
      for (const turnId of comp.replacedTurnIds) {
        replacedTurnIds.add(turnId);
      }
      let earliestSeq = comp.createdSeq;
      for (const turnId of comp.replacedTurnIds) {
        const rec = state.turns.get(turnId);
        if (rec !== undefined && rec.seq < earliestSeq) {
          earliestSeq = rec.seq;
        }
      }
      entries.push({
        sortSeq: earliestSeq,
        entry: {
          kind: "compaction_summary",
          compactionId: comp.compactionId,
          summaryText: comp.summaryText,
          provenanceTurnIds: comp.provenanceTurnIds,
          epistemicStatus: "derived",
        },
      });
    }

    if (activeTask !== undefined) {
      for (const turnId of activeTask.turnIds) {
        if (replacedTurnIds.has(turnId)) continue;
        const recorded = state.turns.get(turnId);
        if (recorded === undefined) continue;
        const { turnGroup, appliedOverlays, appliedUserTurnOverlay } =
          applyMaskOverlayToTurnGroup(
            recorded.turnGroup,
            masksByTurn.get(turnId),
            userTurnMasks.get(turnId),
          );
        validateAtomicTurnGroup(turnGroup);
        entries.push({
          sortSeq: recorded.seq,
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

    for (const pin of state.pins.values()) {
      if (
        pin.status === "active" &&
        pin.placement === "in-place" &&
        pin.createdTaskId === activeTaskId
      ) {
        entries.push({
          sortSeq: pin.createdSeq,
          entry: {
            kind: "in_place_pin",
            pinId: pin.pinId,
            pinKind: pin.kind,
            content: pin.content,
            ...(pin.authority !== undefined
              ? { authority: pin.authority }
              : {}),
            ...(pin.provenance.sourceTurnId !== undefined
              ? { sourceTurnId: pin.provenance.sourceTurnId }
              : {}),
          },
        });
      }
    }

    for (const restored of state.restoredSpans) {
      if (restored.taskId !== activeTaskId) continue;
      entries.push({
        sortSeq: restored.createdSeq,
        entry: {
          kind: "restored_span",
          restoreId: restored.restoreId,
          archiveRef: restored.archiveRef,
          sourceTaskId: restored.sourceTaskId,
          content: restored.content,
        },
      });
    }

    if (state.approvalMode === "provisional") {
      for (const proposal of state.proposals.values()) {
        if (
          proposal.status === "proposed" &&
          proposal.createdTaskId === activeTaskId
        ) {
          entries.push({
            sortSeq: proposal.createdSeq,
            entry: {
              kind: "provisional_proposal",
              proposalId: proposal.proposalId,
              proposalKind: proposal.kind,
              marker: PROVISIONAL_MARKER,
              content: formatProposalContent(proposal.payload),
            },
          });
        }
      }
    }
  }

  entries.sort((a, b) => a.sortSeq - b.sortSeq);
  const compiled = entries.map((e) => e.entry);

  if (pendingInput !== undefined && pendingInput.length > 0) {
    compiled.push({
      kind: "pending_input",
      content: pendingInput,
    });
  }

  // Structural post-condition: zero orphaned tool_use/tool_result across compiled Zone 4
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

  return compiled;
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
  } = input;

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

  // Token accounting per zone
  const zone1Tokens = countTokens(formatZone1ForCounting(harnessHeader));
  const zone2Tokens =
    zone2LivingPlan !== null
      ? countTokens(formatZone2ForCounting(zone2LivingPlan))
      : 0;

  let zone3PinsTokens = 0;
  let zone3LessonsTokens = 0;
  let zone3StubsTokens = 0;
  if (zone3Survivors !== null) {
    for (const pin of zone3Survivors.activePins) {
      zone3PinsTokens += countTokens(formatPinForCounting(pin));
    }
    for (const lesson of zone3Survivors.activeLessons) {
      zone3LessonsTokens += countTokens(formatLessonForCounting(lesson));
    }
    for (const stub of zone3Survivors.taskStubs) {
      zone3StubsTokens += countTokens(formatStubForCounting(stub));
    }
  }
  const zone3TotalTokens =
    zone3PinsTokens + zone3LessonsTokens + zone3StubsTokens;

  let zone4WithoutPendingTokens = 0;
  let pendingInputTokens = 0;
  let inPlacePinTokens = 0;
  for (const entry of zone4WorkingMaterial) {
    const tokens = countTokens(formatWorkingEntryForCounting(entry));
    if (entry.kind === "pending_input") {
      pendingInputTokens += tokens;
    } else {
      zone4WithoutPendingTokens += tokens;
      if (entry.kind === "in_place_pin") {
        inPlacePinTokens += tokens;
      }
    }
  }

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
  const activePinsCount = [...state.pins.values()].filter(
    (p) => p.status === "active",
  ).length;
  const totalActivePinTokens = zone3PinsTokens + inPlacePinTokens;
  if (totalActivePinTokens > state.budget.pinsSoftCap) {
    const advisory: ConsolidationSuggestedAdvisory = {
      kind: "ConsolidationSuggestedAdvisory",
      activePinCount: activePinsCount,
      activePinTokens: totalActivePinTokens,
      pinsSoftCap: state.budget.pinsSoftCap,
      message: `Active pins (${totalActivePinTokens} tokens across ${activePinsCount} pins) exceed pinsSoftCap (${state.budget.pinsSoftCap}). Consider running consolidatePins.`,
    };
    advisories.push(advisory);
  }

  // 3b. Opt-in Zone 4 pressure nudge for reversible/autonomous controller modes
  //     (never emitted in default "human" mode; message stays deterministic for KV-cache stability).
  const zone4WorkingTotal = zone4WithoutPendingTokens + pendingInputTokens;
  const zone4NudgeThreshold = resolveZone4NudgeThreshold(state.budget);
  if (
    state.activeTaskId !== null &&
    (state.controllerMode === "reversible" ||
      state.controllerMode === "autonomous") &&
    zone4NudgeThreshold > 0 &&
    zone4WorkingTotal >= zone4NudgeThreshold
  ) {
    const activeModelPinIds = [...state.pins.values()]
      .filter(
        (p) => p.status === "active" && p.authority === "model_autonomous",
      )
      .sort((a, b) => a.createdSeq - b.createdSeq)
      .map((p) => p.pinId);
    const actionHint =
      state.controllerMode === "autonomous"
        ? `save durable cross-phase facts or contracts with ${CAIRN_TOOL_NAMES.pin} (or update/remove rolling status pins with ${CAIRN_TOOL_NAMES.supersedePin} / ${CAIRN_TOOL_NAMES.unpin} instead of stacking duplicates) and call ${CAIRN_TOOL_NAMES.closeTask} with a concise stub to prune working history losslessly`
        : `call ${CAIRN_TOOL_NAMES.closeTask} with a concise stub to prune working history losslessly`;
    const advisory: Zone4PressureAdvisory = {
      kind: "Zone4PressureAdvisory",
      taskId: state.activeTaskId,
      workingTokens: zone4WorkingTotal,
      nudgeThreshold: zone4NudgeThreshold,
      compactionThreshold: state.budget.compactionThreshold,
      controllerMode: state.controllerMode,
      ...(activeModelPinIds.length > 0 ? { activeModelPinIds } : {}),
      message: `Context window management (${state.controllerMode} mode): Zone 4 working context has reached the ${zone4NudgeThreshold}-token threshold (compaction threshold: ${state.budget.compactionThreshold}). At the end of a self-contained phase or before starting a new phase, ${actionHint} (archived turns remain searchable via ${CAIRN_TOOL_NAMES.restore}).`,
    };
    advisories.push(advisory);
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
