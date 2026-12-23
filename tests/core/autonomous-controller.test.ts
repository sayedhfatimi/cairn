import { describe, expect, test } from "bun:test";
import { AnthropicMessagesAdapter } from "../../src/adapters/anthropic/index.js";
import { GeminiGenerateContentAdapter } from "../../src/adapters/gemini/index.js";
import { InMemorySessionStore } from "../../src/adapters/memory/index.js";
import { OpenAIResponsesAdapter } from "../../src/adapters/openai/index.js";
import { OpenAIChatCompletionsAdapter } from "../../src/adapters/openai-chat/index.js";
import {
  asBatchId,
  asEventId,
  asSessionId,
  asToolCallId,
  asTurnId,
  CAIRN_SCHEMA_VERSION,
  ContextSession,
  createInitialState,
  createSequentialIdGenerator,
  createStateSnapshot,
  DEFAULT_BUDGET_CONFIG,
  fold,
  formatPinForCounting,
  formatStubForCounting,
  formatWorkingEntryForCounting,
  InvariantViolationError,
  isValidStateSnapshot,
  makeArchiveRef,
  planStage2CompactionSpans,
  resolveZone4NudgeThreshold,
  restoreStateFromSnapshot,
  type SessionStateSnapshot,
  type SummarizationPort,
  type UserTurnGroup,
  type Zone4PressureAdvisory,
} from "../../src/core/index.js";

const mockSummarizer: SummarizationPort = {
  async compactSpan({ turnIds }) {
    return { summary: `Compacted ${turnIds.length} turns` };
  },
  async distillPin({ sourceText }) {
    return { content: sourceText.slice(0, 80) };
  },
  async draftConsolidation({ activePins }) {
    return {
      mergedPins: [
        {
          content: activePins.map((p) => p.content).join(" | "),
          mergedFrom: activePins.map((p) => p.pinId),
        },
      ],
    };
  },
};

function createFixedClock(start = 1_700_000_000_000) {
  let current = start;
  return {
    now() {
      current += 100;
      return current;
    },
  };
}

describe("cairn v0.7.0 autonomous controller modes & human-pin protection", () => {
  test("defaults controllerMode to human and enforces reversible vs autonomous boundaries", async () => {
    const store = new InMemorySessionStore();
    const provider = new AnthropicMessagesAdapter({
      modelId: "claude-sonnet-5-5",
    });
    const session = await ContextSession.open({
      sessionId: asSessionId("sess-ctrl-1"),
      store,
      provider,
      summarizer: mockSummarizer,
      clock: createFixedClock(),
      idGenerator: createSequentialIdGenerator(),
    });

    expect(session.state.controllerMode).toBe("human");
    expect(session.inspect().controllerMode).toBe("human");

    await session.recordTurn({
      kind: "user_turn",
      turnId: asTurnId("t1"),
      content: [{ kind: "text", text: "Investigate auth config" }],
      timestamp: 1000,
    });

    // Human mode blocks autonomous close AND autonomous pins
    await expect(
      session.closeTask({
        outcome: "completed",
        stubLine: "Model tried to close",
        actor: "model_autonomous",
      }),
    ).rejects.toBeInstanceOf(InvariantViolationError);

    await expect(
      session.pin({
        kind: "distilled",
        content: "Model pin attempt in human mode",
        actor: "model_autonomous",
      }),
    ).rejects.toBeInstanceOf(InvariantViolationError);

    // Switch to reversible mode: allows autonomous close, still blocks autonomous pin
    await session.setControllerMode("reversible");
    expect(session.state.controllerMode).toBe("reversible");
    expect(session.inspect().controllerMode).toBe("reversible");

    await expect(
      session.pin({
        kind: "distilled",
        content: "Model pin attempt in reversible mode",
        actor: "model_autonomous",
      }),
    ).rejects.toBeInstanceOf(InvariantViolationError);

    const closed = await session.closeTask({
      outcome: "completed",
      stubLine: "Auth config audited",
      actor: "model_autonomous",
    });
    const stub = session.state.stubs.get(closed.stubId);
    expect(stub?.authority).toBe("model_autonomous");
    if (stub === undefined) throw new Error("Expected stub");
    expect(formatStubForCounting(stub)).toContain("(completed, MODEL)");

    // Verify resume preserves controllerMode and stub authority
    const resumed = await ContextSession.resume({
      sessionId: asSessionId("sess-ctrl-1"),
      store,
      provider,
      summarizer: mockSummarizer,
    });
    expect(resumed.state.controllerMode).toBe("reversible");
    expect(resumed.state.stubs.get(closed.stubId)?.authority).toBe(
      "model_autonomous",
    );
  });

  test("autonomous mode tags [MODEL] pins and strictly protects human pins from model mutation", async () => {
    const store = new InMemorySessionStore();
    const anthropic = new AnthropicMessagesAdapter({
      modelId: "claude-sonnet-5-5",
    });
    const session = await ContextSession.open({
      sessionId: asSessionId("sess-ctrl-2"),
      store,
      provider: anthropic,
      summarizer: mockSummarizer,
      controllerMode: "autonomous",
      clock: createFixedClock(),
      idGenerator: createSequentialIdGenerator(),
    });

    expect(session.state.controllerMode).toBe("autonomous");

    const humanPinId = await session.pin({
      kind: "verbatim",
      content: "API base URL is https://api.internal.example",
    });
    const modelPinId = await session.pin({
      kind: "distilled",
      content: "Observed retry backoff is 250ms",
      actor: "model_autonomous",
    });

    const humanPin = session.state.pins.get(humanPinId);
    const modelPin = session.state.pins.get(modelPinId);
    expect(humanPin?.authority).toBeUndefined();
    expect(modelPin?.authority).toBe("model_autonomous");

    // In-place projection labels [MODEL] pin distinctly while keeping human pin unchanged
    const prepBeforeClose = await session.prepareRequest({
      systemPrompt: "Test harness",
    });
    expect(prepBeforeClose.status).toBe("ready");
    if (prepBeforeClose.status === "ready") {
      const inPlaceEntries =
        prepBeforeClose.projection.zone4WorkingMaterial.filter(
          (e) => e.kind === "in_place_pin",
        );
      expect(inPlaceEntries).toHaveLength(2);
      const formatted = inPlaceEntries.map(formatWorkingEntryForCounting);
      expect(formatted[0]).toContain(`[Pinned (verbatim) ${humanPinId}]`);
      expect(formatted[0]).not.toContain("MODEL");
      expect(formatted[1]).toContain(
        `[Pinned (distilled, MODEL) ${modelPinId}]`,
      );
    }

    // Hard fold() invariant: model_autonomous CANNOT unpin or supersede human pins
    await expect(
      session.unpin(humanPinId, "model wants it gone", {
        actor: "model_autonomous",
      }),
    ).rejects.toBeInstanceOf(InvariantViolationError);

    await expect(
      session.supersedePin(humanPinId, {
        kind: "distilled",
        content: "Model tries to overwrite human pin",
        actor: "model_autonomous",
      }),
    ).rejects.toBeInstanceOf(InvariantViolationError);

    // Model CAN supersede its own [MODEL] pin (preserving authority)
    const modelPinV2 = await session.supersedePin(modelPinId, {
      kind: "distilled",
      content: "Observed retry backoff is 500ms after config reload",
      actor: "model_autonomous",
    });
    expect(session.state.pins.get(modelPinId)?.status).toBe("superseded");
    expect(session.state.pins.get(modelPinV2)?.authority).toBe(
      "model_autonomous",
    );

    // Close task to promote both pins to Zone 3, then verify wire adapters render MODEL tag
    await session.closeTask({
      outcome: "completed",
      stubLine: "Initial survey done",
      actor: "model_autonomous",
    });
    await session.startTask("Task 2");

    // Still protected in Zone 3 too!
    await expect(
      session.unpin(humanPinId, "model tries Zone 3 unpin", {
        actor: "model_autonomous",
      }),
    ).rejects.toBeInstanceOf(InvariantViolationError);
    await expect(
      session.supersedePin(humanPinId, {
        kind: "distilled",
        content: "model tries Zone 3 supersede",
        actor: "model_autonomous",
      }),
    ).rejects.toBeInstanceOf(InvariantViolationError);

    const prepAfterClose = await session.prepareRequest({
      systemPrompt: "Test harness",
    });
    expect(prepAfterClose.status).toBe("ready");
    if (prepAfterClose.status === "ready") {
      const z3Pins = prepAfterClose.projection.zone3Survivors?.activePins ?? [];
      expect(z3Pins.map(formatPinForCounting)).toEqual([
        `[Pin ${humanPinId} (verbatim)]: API base URL is https://api.internal.example`,
        `[Pin ${modelPinV2} (distilled, MODEL)]: Observed retry backoff is 500ms after config reload`,
      ]);

      const openaiReq = new OpenAIResponsesAdapter({
        modelId: "gpt-5.4",
      }).serialize(prepAfterClose.projection);
      const geminiReq = new GeminiGenerateContentAdapter({
        modelId: "gemini-3-flash-preview",
      }).serialize(prepAfterClose.projection);
      expect(JSON.stringify(prepAfterClose.serialized.system)).toContain(
        "MODEL",
      );
      expect(JSON.stringify(openaiReq.input)).toContain("MODEL");
      // Gemini carries Zones 2–3 in its leading user content (R3-05).
      expect(JSON.stringify(geminiReq.contents[0])).toContain("MODEL");
    }

    // Model CAN unpin its own consolidated [MODEL] pin
    await session.unpin(modelPinV2, "no longer needed", {
      actor: "model_autonomous",
    });
    expect(session.state.pins.get(modelPinV2)?.status).toBe("unpinned");

    // Human can supersede another [MODEL] pin to take human ownership
    const modelPinV3 = await session.pin({
      kind: "distilled",
      content: "Model temporary note",
      actor: "model_autonomous",
    });
    const humanOwnedReplacement = await session.supersedePin(modelPinV3, {
      kind: "verbatim",
      content: "Human-verified canonical note",
    });
    expect(
      session.state.pins.get(humanOwnedReplacement)?.authority,
    ).toBeUndefined();
    await expect(
      session.unpin(humanOwnedReplacement, "model tries after human takeover", {
        actor: "model_autonomous",
      }),
    ).rejects.toBeInstanceOf(InvariantViolationError);
  });

  test("backward compatibility: legacy v0.6 events and snapshots default cleanly to human", () => {
    // Legacy event omitting controllerMode
    const legacyState = fold(createInitialState(), {
      eventId: asEventId("ev-1"),
      seq: 1,
      timestamp: 1000,
      schemaVersion: CAIRN_SCHEMA_VERSION,
      type: "SessionOpened",
      sessionId: asSessionId("legacy-sess"),
      approvalMode: "strict",
      coldCacheMode: "advisory",
      budget: DEFAULT_BUDGET_CONFIG,
    });
    expect(legacyState.controllerMode).toBe("human");

    const snap = createStateSnapshot(legacyState, 2000);
    // Simulate a v0.6 snapshot JSON without controllerMode
    const legacySnap = JSON.parse(JSON.stringify(snap)) as Record<
      string,
      unknown
    >;
    delete (legacySnap.state as Record<string, unknown>).controllerMode;
    expect(isValidStateSnapshot(legacySnap)).toBe(true);
    const restored = restoreStateFromSnapshot(
      legacySnap as unknown as SessionStateSnapshot,
    );
    expect(restored.controllerMode).toBe("human");

    // Reject invalid controllerMode on snapshot
    const badSnap = JSON.parse(JSON.stringify(snap)) as Record<string, unknown>;
    (badSnap.state as Record<string, unknown>).controllerMode = "godmode";
    expect(isValidStateSnapshot(badSnap)).toBe(false);
  });
});

describe("cairn v0.7.0 adapter-supplied maskableTurnClassifier (Stage-1 user_turn masking)", () => {
  const classifyBackgroundResult = (turn: UserTurnGroup) => {
    const text = turn.content.map((b) => b.text).join("\n");
    if (text.includes("<background-result>")) {
      return { label: "background-result" };
    }
    return false;
  };

  test("masks oversized classified synthetic user_turns while preserving human prompts and lossless restore", async () => {
    const store = new InMemorySessionStore();
    const provider = new AnthropicMessagesAdapter({
      modelId: "claude-sonnet-5-5",
    });
    const session = await ContextSession.open({
      sessionId: asSessionId("sess-mask-user"),
      store,
      provider,
      summarizer: mockSummarizer,
      budget: {
        maskRecencyTurns: 2,
        minMaskTargetTokens: 100,
        minReclaimTokens: 100,
        compactionKeepRecentTurns: 1,
      },
      clock: createFixedClock(),
      idGenerator: createSequentialIdGenerator(),
    });

    const hugeHumanPrompt = `Please inspect this large spec:\n${"H".repeat(2_000)}`;
    const hugeSyntheticBlock = `<background-result>\nSubagent sweep findings:\nKEY_SECRET_42=alpha-omega-99\n${"S".repeat(3_200)}\n</background-result>`;

    await session.recordTurn({
      kind: "user_turn",
      turnId: asTurnId("u-human"),
      content: [{ kind: "text", text: hugeHumanPrompt }],
      timestamp: 1000,
    });
    await session.recordTurn({
      kind: "user_turn",
      turnId: asTurnId("u-bg"),
      content: [{ kind: "text", text: hugeSyntheticBlock }],
      timestamp: 1001,
    });
    await session.recordResponse({
      kind: "assistant_turn",
      turnId: asTurnId("a-1"),
      content: [{ kind: "text", text: "Reviewed background result." }],
      timestamp: 1002,
    });
    await session.recordTurn({
      kind: "user_turn",
      turnId: asTurnId("u-recent"),
      content: [{ kind: "text", text: "Continue to step 2." }],
      timestamp: 1003,
    });

    const beforeTokens = session.inspect().activeTaskEstimatedTokens;

    // Without classifier: neither user_turn is masked
    const withoutClassifier = await session.compactWorkingMaterial({
      runStage1: true,
      runStage2: false,
    });
    expect(withoutClassifier.stage1MaskedCount).toBe(0);

    // With classifier + unamortized 25:1 cache write ratio and large suffix (if forced=false):
    // Here suffix is small (~15 tok) vs reclaimed (~800 tok), so even 25:1 amortizes cleanly!
    const withClassifier = await session.compactWorkingMaterial({
      runStage1: true,
      runStage2: false,
      maskableTurnClassifier: classifyBackgroundResult,
      cacheEconomics: {
        cacheWriteToReadRatio: 25,
        expectedRemainingTurns: 4,
      },
    });
    expect(withClassifier.stage1MaskedCount).toBe(1);
    expect(withClassifier.stage1ReclaimedTokens).toBeGreaterThan(600);

    const afterTokens = session.inspect().activeTaskEstimatedTokens;
    expect(afterTokens).toBeLessThan(beforeTokens - 500);

    // Projection replaces ONLY the classified synthetic user_turn, leaving human prompt verbatim
    const prepared = await session.prepareRequest({ systemPrompt: "System" });
    expect(prepared.status).toBe("ready");
    if (prepared.status === "ready") {
      const turnEntries = prepared.projection.zone4WorkingMaterial.filter(
        (e) => e.kind === "turn_group",
      );
      const humanEntry = turnEntries.find((e) => e.turnId === "u-human");
      const bgEntry = turnEntries.find((e) => e.turnId === "u-bg");
      expect(humanEntry?.maskedUserTurn).toBeUndefined();
      expect(
        humanEntry?.turnGroup.kind === "user_turn"
          ? humanEntry.turnGroup.content[0]?.text
          : "",
      ).toBe(hugeHumanPrompt);

      expect(bgEntry?.maskedUserTurn).toBeDefined();
      expect(bgEntry?.maskedUserTurn?.placeholder).toContain(
        "[Masked background-result (",
      );
      const ref = bgEntry?.maskedUserTurn?.archiveRef;
      const sid = session.state.sessionId;
      const tid = session.state.activeTaskId;
      if (ref === undefined || sid === null || tid === null) {
        throw new Error("Expected maskedUserTurn archiveRef");
      }
      expect(ref).toBe(makeArchiveRef(sid, tid, asTurnId("u-bg")));

      // Lossless read-only archive restore recovers the exact unmasked synthetic block
      const restored = session.readArchive(ref, { query: "KEY_SECRET_42" });
      expect(restored.content).toContain("KEY_SECRET_42=alpha-omega-99");
    }

    // Stage-2 compaction spans also receive the masked placeholder, not the raw 3.2KB block
    const stage2Spans = planStage2CompactionSpans(session.state);
    const bgInSpan = stage2Spans
      .flatMap((s) => s.turns)
      .find((t) => t.turnId === "u-bg");
    expect(bgInSpan?.kind).toBe("user_turn");
    if (bgInSpan?.kind === "user_turn") {
      expect(bgInSpan.content[0]?.text).toContain(
        "[Masked background-result (",
      );
    }

    // Snapshot round-trip validates and preserves user_turn MaskTargets cleanly
    const snap = createStateSnapshot(session.state, 5_000);
    expect(isValidStateSnapshot(snap)).toBe(true);
    const restoredState = restoreStateFromSnapshot(snap);
    expect(restoredState.maskBatches[0]?.targets[0]?.targetKind).toBe(
      "user_turn",
    );
    expect(
      restoredState.maskBatches[0]?.targets[0]?.toolCallId,
    ).toBeUndefined();
  });

  test("fold() rejects malformed user_turn MaskTarget with toolCallId or non-user_turn target", async () => {
    const store = new InMemorySessionStore();
    const provider = new AnthropicMessagesAdapter({
      modelId: "claude-sonnet-5-5",
    });
    const session = await ContextSession.open({
      sessionId: asSessionId("sess-mask-invalid"),
      store,
      provider,
      summarizer: mockSummarizer,
      clock: createFixedClock(),
      idGenerator: createSequentialIdGenerator(),
    });
    await session.recordTurn({
      kind: "user_turn",
      turnId: asTurnId("u1"),
      content: [{ kind: "text", text: "hello" }],
      timestamp: 1000,
    });
    const sid = session.state.sessionId;
    const taskId = session.state.activeTaskId;
    if (sid === null || taskId === null) {
      throw new Error("Expected active session and task");
    }

    expect(() =>
      fold(session.state, {
        eventId: asEventId("ev-bad-1"),
        seq: session.state.lastSeq + 1,
        timestamp: 2000,
        schemaVersion: CAIRN_SCHEMA_VERSION,
        type: "MaskBatchApplied",
        batchId: asBatchId("batch-1"),
        taskId,
        targets: [
          {
            turnId: asTurnId("u1"),
            targetKind: "user_turn",
            toolCallId: asToolCallId("tc-should-not-exist"),
            archiveRef: makeArchiveRef(sid, taskId, asTurnId("u1")),
            placeholder: "[Masked]",
            originalTokens: 100,
            reclaimedTokens: 80,
          },
        ],
      }),
    ).toThrow(InvariantViolationError);

    // Also rejects targetKind: null, invalid targetKind, empty placeholder, non-user_turn target, and missing toolCallId
    await session.recordResponse({
      kind: "assistant_turn",
      turnId: asTurnId("a1"),
      content: [{ kind: "text", text: "hi" }],
      timestamp: 1001,
    });

    const badTargets = [
      {
        turnId: asTurnId("u1"),
        targetKind: null as unknown as "user_turn",
        archiveRef: makeArchiveRef(sid, taskId, asTurnId("u1")),
        placeholder: "[Masked]",
        originalTokens: 100,
        reclaimedTokens: 80,
      },
      {
        turnId: asTurnId("u1"),
        targetKind: "bogus" as unknown as "user_turn",
        archiveRef: makeArchiveRef(sid, taskId, asTurnId("u1")),
        placeholder: "[Masked]",
        originalTokens: 100,
        reclaimedTokens: 80,
      },
      {
        turnId: asTurnId("u1"),
        targetKind: "user_turn" as const,
        archiveRef: makeArchiveRef(sid, taskId, asTurnId("u1")),
        placeholder: "   ",
        originalTokens: 100,
        reclaimedTokens: 80,
      },
      {
        turnId: asTurnId("a1"),
        targetKind: "user_turn" as const,
        archiveRef: makeArchiveRef(sid, taskId, asTurnId("a1")),
        placeholder: "[Masked]",
        originalTokens: 100,
        reclaimedTokens: 80,
      },
      {
        turnId: asTurnId("u1"),
        targetKind: "tool_result" as const,
        archiveRef: makeArchiveRef(sid, taskId, asTurnId("u1")),
        placeholder: "[Masked]",
        originalTokens: 100,
        reclaimedTokens: 80,
      },
    ];
    for (const [idx, target] of badTargets.entries()) {
      expect(() =>
        fold(session.state, {
          eventId: asEventId(`ev-bad-target-${idx}`),
          seq: session.state.lastSeq + 1,
          timestamp: 2000 + idx,
          schemaVersion: CAIRN_SCHEMA_VERSION,
          type: "MaskBatchApplied",
          batchId: asBatchId(`batch-bad-${idx}`),
          taskId,
          targets: [target],
        }),
      ).toThrow(InvariantViolationError);
    }
  });

  test("mode downgrade, explicit human actor, invalid actor/controllerMode, prefixFingerprint authority, OpenAIChatCompletionsAdapter, and prepareRequest autoCompact classifier", async () => {
    const store = new InMemorySessionStore();
    const provider = new AnthropicMessagesAdapter({
      modelId: "claude-sonnet-5-5",
    });
    const session = await ContextSession.open({
      sessionId: asSessionId("sess-boundary-audit"),
      store,
      provider,
      summarizer: mockSummarizer,
      controllerMode: "autonomous",
      clock: createFixedClock(),
      idGenerator: createSequentialIdGenerator(),
      budget: {
        compactionThreshold: 300,
        maskRecencyTurns: 1,
      },
      maskableTurnClassifier: classifyBackgroundResult,
    });

    // Model creates a MODEL pin; then downgrade to reversible and human -> cannot unpin/supersede!
    const modelPin = await session.pin({
      kind: "distilled",
      content: "Model finding A",
      actor: "model_autonomous",
    });
    const explicitHumanPin = await session.pin({
      kind: "verbatim",
      content: "Explicit human pin",
      actor: "human",
    });
    expect(session.state.pins.get(explicitHumanPin)?.authority).toBeUndefined();

    // Even in autonomous mode, explicit human pin is protected from model_autonomous
    await expect(
      session.unpin(explicitHumanPin, "nope", { actor: "model_autonomous" }),
    ).rejects.toThrow(InvariantViolationError);

    // Downgrade to reversible -> model cannot unpin or supersede its own MODEL pin
    await session.setControllerMode("reversible");
    await expect(
      session.unpin(modelPin, "nope", { actor: "model_autonomous" }),
    ).rejects.toThrow(InvariantViolationError);
    await expect(
      session.supersedePin(modelPin, {
        kind: "distilled",
        content: "Updated",
        reason: "r",
        actor: "model_autonomous",
      }),
    ).rejects.toThrow(InvariantViolationError);

    // Explicit actor: "human" CAN supersede MODEL pin in any mode (and takes human ownership)
    const promotedHumanPin = await session.supersedePin(modelPin, {
      kind: "distilled",
      content: "Human-owned refinement",
      reason: "Human took ownership",
      actor: "human",
    });
    expect(session.state.pins.get(promotedHumanPin)?.authority).toBeUndefined();

    // Invalid controllerMode rejected in fold()
    expect(() =>
      fold(createInitialState(), {
        eventId: asEventId("ev-bad-mode"),
        seq: 1,
        timestamp: 1000,
        schemaVersion: CAIRN_SCHEMA_VERSION,
        type: "SessionOpened",
        sessionId: asSessionId("sess-bad-mode"),
        approvalMode: "strict",
        coldCacheMode: "advisory",
        controllerMode: "root" as unknown as "autonomous",
        budget: DEFAULT_BUDGET_CONFIG,
      }),
    ).toThrow(InvariantViolationError);

    // Invalid actor rejected in fold()
    expect(() =>
      fold(session.state, {
        eventId: asEventId("ev-bad-actor"),
        seq: session.state.lastSeq + 1,
        timestamp: 2000,
        schemaVersion: CAIRN_SCHEMA_VERSION,
        type: "PinUnpinned",
        pinId: promotedHumanPin,
        reason: "bad",
        actor: "bot" as unknown as "human",
      }),
    ).toThrow(InvariantViolationError);

    // Prefix fingerprint differs when Zone 3 authority differs (human vs model_autonomous)
    await session.setControllerMode("autonomous");
    const mPin2 = await session.pin({
      kind: "distilled",
      content: "Shared text",
      actor: "model_autonomous",
    });
    await session.closeTask({
      outcome: "completed",
      stubLine: "Closed autonomously",
      actor: "model_autonomous",
    });
    await session.startTask("Task 2");

    // Verify all 4 wire adapters including OpenAIChatCompletionsAdapter validate cleanly and show MODEL
    const prepAnthropic = await session.prepareRequest({
      systemPrompt: "Sys",
    });
    expect(prepAnthropic.status).toBe("ready");
    if (prepAnthropic.status === "ready") {
      const chatAdapter = new OpenAIChatCompletionsAdapter({
        modelId: "gpt-5.4",
      });
      const chatWire = chatAdapter.serialize(prepAnthropic.projection);
      expect(chatAdapter.validateWireRequest?.(chatWire)).toEqual([]);
      const chatJson = JSON.stringify(chatWire);
      expect(chatJson).toContain(mPin2);
      expect(chatJson).toContain("MODEL");
      expect(chatJson).toContain("Closed autonomously");

      // Compare prefix fingerprint against an equivalent human-only Zone 3
      const store2 = new InMemorySessionStore();
      const humanSession = await ContextSession.open({
        sessionId: asSessionId("sess-human-fp"),
        store: store2,
        provider,
        summarizer: mockSummarizer,
        clock: createFixedClock(),
        idGenerator: createSequentialIdGenerator(),
      });
      await humanSession.pin({ kind: "distilled", content: "Shared text" });
      await humanSession.closeTask({
        outcome: "completed",
        stubLine: "Closed autonomously",
      });
      await humanSession.startTask("Task 2");
      const prepHuman = await humanSession.prepareRequest({
        systemPrompt: "Sys",
      });
      expect(prepHuman.status).toBe("ready");
      if (prepHuman.status === "ready") {
        expect(prepAnthropic.projection.prefixFingerprint).not.toBe(
          prepHuman.projection.prefixFingerprint,
        );
      }
    }

    // prepareRequest({ autoCompact: true }) uses session-level maskableTurnClassifier automatically!
    await session.recordTurn({
      kind: "user_turn",
      turnId: asTurnId("u-auto-bg"),
      content: [
        {
          kind: "text",
          text: `<background-result>\n${"AUTO_BG_ROW ".repeat(900)}\n</background-result>`,
        },
      ],
      timestamp: 3000,
    });
    await session.recordResponse({
      kind: "assistant_turn",
      turnId: asTurnId("a-auto-1"),
      content: [{ kind: "text", text: "Noted." }],
      timestamp: 3001,
    });
    await session.recordTurn({
      kind: "user_turn",
      turnId: asTurnId("u-auto-recent"),
      content: [{ kind: "text", text: "Next step." }],
      timestamp: 3002,
    });

    const openaiSession = session.switchProvider(
      new OpenAIResponsesAdapter({ modelId: "gpt-5.4" }),
    );
    const autoPrepared = await openaiSession.prepareRequest(
      { systemPrompt: "Sys" },
      undefined,
      { autoCompact: true },
    );
    expect(autoPrepared.status).toBe("ready");
    expect(openaiSession.state.maskBatches.length).toBeGreaterThanOrEqual(1);

    // Snapshot validation rejects malformed authority / stray toolCallId on user_turn
    const validSnap = createStateSnapshot(openaiSession.state, 9_000);
    expect(isValidStateSnapshot(validSnap)).toBe(true);
    const badSnap = structuredClone(validSnap) as unknown as {
      state: {
        pins: Array<readonly [string, { authority?: unknown }]>;
      };
    };
    const firstPin = badSnap.state.pins[0];
    if (firstPin !== undefined) {
      firstPin[1].authority = "invalid_actor";
    }
    expect(isValidStateSnapshot(badSnap)).toBe(false);
  });
});

describe("cairn Zone 4 pressure nudge advisory", () => {
  test("never emits in human mode, emits deterministic tailored nudges in reversible and autonomous modes, and respects explicit threshold/0 opt-out", async () => {
    expect(resolveZone4NudgeThreshold(DEFAULT_BUDGET_CONFIG)).toBe(36_000);
    expect(
      resolveZone4NudgeThreshold({
        compactionThreshold: 10_000,
      }),
    ).toBe(7_500);
    expect(
      resolveZone4NudgeThreshold({
        compactionThreshold: 48_000,
        zone4NudgeThreshold: 0,
      }),
    ).toBe(0);
    expect(
      resolveZone4NudgeThreshold({
        compactionThreshold: 48_000,
        zone4NudgeThreshold: 12_000,
      }),
    ).toBe(12_000);

    const provider = new AnthropicMessagesAdapter({
      modelId: "claude-sonnet-5-5",
    });

    // Rejects negative or NaN zone4NudgeThreshold
    await expect(
      ContextSession.open({
        sessionId: asSessionId("sess-nudge-invalid"),
        store: new InMemorySessionStore(),
        provider,
        summarizer: mockSummarizer,
        budget: { zone4NudgeThreshold: -1 },
      }),
    ).rejects.toBeInstanceOf(InvariantViolationError);

    const session = await ContextSession.open({
      sessionId: asSessionId("sess-nudge-modes"),
      store: new InMemorySessionStore(),
      provider,
      summarizer: mockSummarizer,
      controllerMode: "human",
      budget: { compactionThreshold: 400 }, // default 75% => 300 tokens
      clock: createFixedClock(),
      idGenerator: createSequentialIdGenerator(),
    });

    // Below 300-token threshold: no nudge in any mode
    await session.recordTurn({
      kind: "user_turn",
      turnId: asTurnId("t-small"),
      content: [{ kind: "text", text: "Short prompt" }],
      timestamp: 1000,
    });
    await session.setControllerMode("autonomous");
    const belowPrep = await session.prepareRequest({ systemPrompt: "Sys" });
    expect(belowPrep.status).toBe("ready");
    expect(
      belowPrep.advisories.filter((a) => a.kind === "Zone4PressureAdvisory"),
    ).toHaveLength(0);

    // Cross 300-token threshold
    await session.recordTurn({
      kind: "user_turn",
      turnId: asTurnId("t-big-1"),
      content: [{ kind: "text", text: "X".repeat(1_400) }],
      timestamp: 1001,
    });

    // Human mode MUST NEVER emit Zone4PressureAdvisory
    await session.setControllerMode("human");
    const humanPrep = await session.prepareRequest({ systemPrompt: "Sys" });
    expect(humanPrep.status).toBe("ready");
    expect(
      humanPrep.advisories.filter((a) => a.kind === "Zone4PressureAdvisory"),
    ).toHaveLength(0);

    // Reversible mode emits cairn_close_task (NOT cairn_pin)
    await session.setControllerMode("reversible");
    const revPrep = await session.prepareRequest({ systemPrompt: "Sys" });
    expect(revPrep.status).toBe("ready");
    const revNudges = revPrep.advisories.filter(
      (a): a is Zone4PressureAdvisory => a.kind === "Zone4PressureAdvisory",
    );
    expect(revNudges).toHaveLength(1);
    expect(revNudges[0]?.controllerMode).toBe("reversible");
    expect(revNudges[0]?.nudgeThreshold).toBe(300);
    expect(revNudges[0]?.compactionThreshold).toBe(400);
    expect(revNudges[0]?.workingTokens).toBeGreaterThanOrEqual(300);
    expect(revNudges[0]?.taskId).toBe(session.state.activeTaskId ?? undefined);
    expect(revNudges[0]?.message).toContain("cairn_close_task");
    expect(revNudges[0]?.message).not.toContain("cairn_pin");

    // Autonomous mode emits cairn_pin + cairn_supersede_pin + cairn_unpin + cairn_close_task,
    // tracks activeModelPinIds (excluding human pins), and keeps message byte-identical
    // even as workingTokens grows across subsequent turns (KV-cache stability!)
    await session.setControllerMode("autonomous");
    await session.pin({
      kind: "verbatim",
      content: "Human invariant (excluded from activeModelPinIds)",
    });
    const mPinForNudge = await session.pin({
      kind: "distilled",
      content: "Rolling status snapshot v1",
      actor: "model_autonomous",
    });
    const autoPrep1 = await session.prepareRequest({ systemPrompt: "Sys" });
    const nudge1 = autoPrep1.advisories.find(
      (a): a is Zone4PressureAdvisory => a.kind === "Zone4PressureAdvisory",
    );
    expect(nudge1).toBeDefined();
    expect(nudge1?.message).toContain("cairn_pin");
    expect(nudge1?.message).toContain("cairn_supersede_pin");
    expect(nudge1?.message).toContain("cairn_unpin");
    expect(nudge1?.message).toContain("cairn_close_task");
    expect(nudge1?.activeModelPinIds).toEqual([mPinForNudge]);

    await session.recordTurn({
      kind: "user_turn",
      turnId: asTurnId("t-big-2"),
      content: [{ kind: "text", text: "Y".repeat(600) }],
      timestamp: 1002,
    });
    const autoPrep2 = await session.prepareRequest(
      { systemPrompt: "Sys" },
      undefined,
      { autoCompact: false },
    );
    const nudge2 = autoPrep2.advisories.find(
      (a): a is Zone4PressureAdvisory => a.kind === "Zone4PressureAdvisory",
    );
    expect(nudge2).toBeDefined();
    expect(nudge2?.workingTokens).toBeGreaterThan(nudge1?.workingTokens ?? 0);
    expect(nudge2?.message).toBe(nudge1?.message);

    // Closing the task without starting Task 2 leaves activeTaskId === null -> NEVER nudges even with large pendingInput
    await session.closeTask({
      outcome: "completed",
      stubLine: "Completed heavy phase",
      actor: "model_autonomous",
    });
    const noActiveTaskPrep = await session.prepareRequest(
      { systemPrompt: "Sys" },
      [{ kind: "text", text: "P".repeat(1_600) }],
      { autoCompact: false },
    );
    expect(
      noActiveTaskPrep.advisories.filter(
        (a) => a.kind === "Zone4PressureAdvisory",
      ),
    ).toHaveLength(0);

    // Starting Task 2 resets Zone 4 below threshold (no nudge)
    await session.startTask("Task 2");
    const task2Prep = await session.prepareRequest(
      { systemPrompt: "Sys" },
      undefined,
      { autoCompact: false },
    );
    expect(
      task2Prep.advisories.filter((a) => a.kind === "Zone4PressureAdvisory"),
    ).toHaveLength(0);

    // Explicit zone4NudgeThreshold: 0 disables nudges even in autonomous mode
    const disabledSession = await ContextSession.open({
      sessionId: asSessionId("sess-nudge-off"),
      store: new InMemorySessionStore(),
      provider,
      summarizer: mockSummarizer,
      controllerMode: "autonomous",
      budget: { compactionThreshold: 400, zone4NudgeThreshold: 0 },
      clock: createFixedClock(),
      idGenerator: createSequentialIdGenerator(),
    });
    await disabledSession.recordTurn({
      kind: "user_turn",
      turnId: asTurnId("t-big-off"),
      content: [{ kind: "text", text: "Z".repeat(2_000) }],
      timestamp: 1000,
    });
    const offPrep = await disabledSession.prepareRequest({
      systemPrompt: "Sys",
    });
    expect(
      offPrep.advisories.filter((a) => a.kind === "Zone4PressureAdvisory"),
    ).toHaveLength(0);

    // Snapshot round-trip preserves explicit zone4NudgeThreshold and rejects invalid values
    const snap = createStateSnapshot(disabledSession.state, 5_000);
    expect(isValidStateSnapshot(snap)).toBe(true);
    expect(restoreStateFromSnapshot(snap).budget.zone4NudgeThreshold).toBe(0);
    const badSnap = structuredClone(snap) as unknown as {
      state: { budget: { zone4NudgeThreshold?: unknown } };
    };
    badSnap.state.budget.zone4NudgeThreshold = -5;
    expect(isValidStateSnapshot(badSnap)).toBe(false);
  });
});
