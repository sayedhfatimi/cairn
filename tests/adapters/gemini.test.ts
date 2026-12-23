import { describe, expect, test } from "bun:test";
import { GeminiGenerateContentAdapter } from "../../src/adapters/gemini/index.js";
import {
  DeterministicSummarizer,
  InMemorySessionStore,
  ManualClock,
} from "../../src/adapters/memory/index.js";
import {
  asSessionId,
  asToolCallId,
  asTurnId,
  ContextSession,
  createSequentialIdGenerator,
  type HarnessHeader,
} from "../../src/core/index.js";

const HEADER: HarnessHeader = {
  systemPrompt: "You are a coding harness running on Gemini.",
  standingRules: ["Keep systemInstruction deterministic."],
  toolDefinitions: [
    {
      name: "read_file",
      description: "Read file",
      inputSchema: { type: "object", properties: { path: { type: "string" } } },
    },
  ],
};

describe("GeminiGenerateContentAdapter (cairn/adapters/gemini)", () => {
  test("serializes Zones 1–3 into stable systemInstruction.parts[], pairs functionCall/functionResponse 1-to-1, and preserves prefix byte-identity mid-task", async () => {
    const store = new InMemorySessionStore();
    const adapter = new GeminiGenerateContentAdapter({
      modelId: "gemini-2.5-pro",
      maxOutputTokens: 8_192,
    });
    const clock = new ManualClock(1_000);

    const session = await ContextSession.open({
      sessionId: asSessionId("gem-1"),
      store,
      provider: adapter,
      summarizer: new DeterministicSummarizer(),
      clock,
      idGenerator: createSequentialIdGenerator(),
    });

    await session.updatePlan("Ship Gemini adapter", "Phase 6");
    await session.pin({
      kind: "verbatim",
      content: "Keep systemInstruction parts ordered",
    });
    await session.closeTask({ outcome: "completed", stubLine: "Task 1 done" });
    await session.startTask("Task 2");

    const base = await session.prepareRequest(HEADER, [
      { kind: "text", text: "Begin Task 2" },
    ]);
    expect(base.status).toBe("ready");
    if (base.status !== "ready") return;

    // Zone 1 only: Zones 2–3 lead the user content (R3-05).
    expect(base.serialized.systemInstruction.parts).toHaveLength(1);
    expect(base.serialized.tools?.[0]?.functionDeclarations).toHaveLength(1);
    const baseSystemJson = JSON.stringify(base.serialized.systemInstruction);

    await session.recordTurn({
      kind: "tool_exchange",
      turnId: asTurnId("t2-tool"),
      toolUses: [
        {
          kind: "tool_use",
          toolCallId: asToolCallId("fc-1"),
          name: "read_file",
          input: { path: "main.ts" },
        },
      ],
      toolResults: [
        {
          kind: "tool_result",
          toolCallId: asToolCallId("fc-1"),
          content: "console.log('ok');",
        },
      ],
      timestamp: clock.advance(1_000),
    });
    await session.pin({ kind: "distilled", content: "Mid-task pin" });

    const next = await session.prepareRequest(HEADER, [
      { kind: "text", text: "Continue" },
    ]);
    expect(next.status).toBe("ready");
    if (next.status !== "ready") return;

    expect(JSON.stringify(next.serialized.systemInstruction)).toBe(
      baseSystemJson,
    );
    expect(adapter.validateWireRequest(next.serialized)).toEqual([]);

    // Live finding (Gemini 3.x): functionCall parts carry thoughtSignature (explicit from providerMetadata or fallback)
    const modelToolTurn = next.serialized.contents.find(
      (c) => c.role === "model" && c.parts.some((p) => "functionCall" in p),
    );
    expect(modelToolTurn).toBeDefined();
    const fcPart = modelToolTurn?.parts.find((p) => "functionCall" in p);
    expect(
      fcPart && "functionCall" in fcPart ? fcPart.thoughtSignature : undefined,
    ).toBe("skip_thought_signature_validator");
  });

  test("preserves opaque thoughtSignature from ToolUseBlock.providerMetadata when present", async () => {
    const store = new InMemorySessionStore();
    const adapter = new GeminiGenerateContentAdapter({
      modelId: "gemini-3.5-flash-lite",
    });
    const session = await ContextSession.open({
      sessionId: asSessionId("gem-sig"),
      store,
      provider: adapter,
      summarizer: new DeterministicSummarizer(),
      clock: new ManualClock(1_000),
      idGenerator: createSequentialIdGenerator(),
    });

    await session.recordTurn({
      kind: "tool_exchange",
      turnId: asTurnId("t-sig"),
      toolUses: [
        {
          kind: "tool_use",
          toolCallId: asToolCallId("fc-sig"),
          name: "read_file",
          input: { path: "a.ts" },
          providerMetadata: { thoughtSignature: "opaque-sig-abc123" },
        },
      ],
      toolResults: [
        {
          kind: "tool_result",
          toolCallId: asToolCallId("fc-sig"),
          content: "ok",
        },
      ],
      timestamp: 2_000,
    });

    const prep = await session.prepareRequest(HEADER, [
      { kind: "text", text: "Next" },
    ]);
    expect(prep.status).toBe("ready");
    if (prep.status !== "ready") return;

    const modelTurn = prep.serialized.contents.find(
      (c) => c.role === "model" && c.parts.some((p) => "functionCall" in p),
    );
    const fcPart = modelTurn?.parts.find((p) => "functionCall" in p);
    expect(
      fcPart && "functionCall" in fcPart ? fcPart.thoughtSignature : undefined,
    ).toBe("opaque-sig-abc123");
  });

  test("validateWireRequest catches orphaned functionCall and mismatched functionResponse name", () => {
    const adapter = new GeminiGenerateContentAdapter({
      modelId: "gemini-2.5-pro",
    });
    const errors = adapter.validateWireRequest({
      model: "gemini-2.5-pro",
      systemInstruction: { parts: [{ text: "sys" }] },
      contents: [
        {
          role: "model",
          parts: [
            { functionCall: { id: "c1", name: "read_file", args: {} } },
            { functionCall: { id: "c2", name: "grep", args: {} } },
          ],
        },
        {
          role: "user",
          parts: [
            {
              functionResponse: {
                id: "c1",
                name: "wrong_name",
                response: { output: "ok" },
              },
            },
          ],
        },
      ],
    });
    expect(errors).toHaveLength(3);
    expect(errors.some((e) => e.includes('role "user"'))).toBe(true);
    expect(errors.some((e) => e.includes('orphaned functionCall "c2"'))).toBe(
      true,
    );
    expect(errors.some((e) => e.includes('name "wrong_name"'))).toBe(true);
  });
});

describe("R3-05: Gemini keeps Zones 2–3 out of systemInstruction", () => {
  const text = (part: unknown): string =>
    (part as { readonly text?: string }).text ?? "";

  test("systemInstruction holds Zone 1 only and stays byte-identical across closeTask; Zones 2–3 lead the user content", async () => {
    const adapter = new GeminiGenerateContentAdapter({
      modelId: "gemini-3-pro",
    });
    const clock = new ManualClock(1_000);
    const session = await ContextSession.open({
      sessionId: asSessionId("gem-r3-05"),
      store: new InMemorySessionStore(),
      provider: adapter,
      summarizer: new DeterministicSummarizer(),
      clock,
      idGenerator: createSequentialIdGenerator(),
    });
    await session.updatePlan("Ship Gemini adapter", "R3-05");
    await session.pin({ kind: "verbatim", content: "Zone 1 never changes" });
    await session.closeTask({ outcome: "completed", stubLine: "Task 1 done" });
    await session.startTask("Task 2");

    const before = await session.prepareRequest(HEADER, [
      { kind: "text", text: "Begin Task 2" },
    ]);
    if (before.status !== "ready") throw new Error(before.status);
    const request = before.serialized;
    expect(request.systemInstruction).toEqual({
      parts: [
        {
          text: "You are a coding harness running on Gemini.\n\nKeep systemInstruction deterministic.",
        },
      ],
    });
    expect(request.contents[0]?.role).toBe("user");
    const lead = text(request.contents[0]?.parts[0]);
    expect(
      lead.startsWith("<cairn_session_context>\n\n[Living Plan rev 1]"),
    ).toBe(true);
    expect(lead).toContain("[Pin ");
    expect(lead).toContain("Zone 1 never changes");
    expect(lead.endsWith("\n\n</cairn_session_context>")).toBe(true);
    expect(text(request.contents[0]?.parts[1])).toBe("Begin Task 2");
    expect(adapter.validateWireRequest(request)).toEqual([]);

    // A task boundary rewrites Zone 3 but not systemInstruction or tools.
    await session.closeTask({ outcome: "completed", stubLine: "Task 2 done" });
    await session.startTask("Task 3");
    const after = await session.prepareRequest(HEADER, [
      { kind: "text", text: "Begin Task 3" },
    ]);
    if (after.status !== "ready") throw new Error(after.status);
    expect(JSON.stringify(after.serialized.systemInstruction)).toBe(
      JSON.stringify(request.systemInstruction),
    );
    expect(JSON.stringify(after.serialized.tools)).toBe(
      JSON.stringify(request.tools),
    );
    expect(text(after.serialized.contents[0]?.parts[0])).toContain(
      "Task 2 done",
    );
  });

  test("Zones 2–3 get their own user content when Zone 4 opens with the model or is empty", () => {
    const adapter = new GeminiGenerateContentAdapter({ modelId: "m" });
    const base = {
      schemaVersion: 1,
      zone1Header: { systemPrompt: "S" },
      zone2LivingPlan: { revision: 3, content: "Plan" },
      zone3Survivors: null,
      primaryCacheBreakpoint: { afterZone: 2 },
      prefixFingerprint: "sha256:g",
    };
    const empty = adapter.serialize({
      ...base,
      zone4WorkingMaterial: [],
    } as never);
    expect(empty.systemInstruction).toEqual({ parts: [{ text: "S" }] });
    expect(empty.contents).toEqual([
      {
        role: "user",
        parts: [
          {
            text: "<cairn_session_context>\n\n[Living Plan rev 3]\nPlan\n\n</cairn_session_context>",
          },
        ],
      },
    ]);
    const modelFirst = adapter.serialize({
      ...base,
      zone4WorkingMaterial: [
        {
          kind: "turn_group",
          turnId: asTurnId("a1"),
          turnGroup: {
            kind: "assistant_turn",
            turnId: asTurnId("a1"),
            content: [{ kind: "text", text: "Hi" }],
            timestamp: 1,
          },
        },
      ],
    } as never);
    expect(modelFirst.contents.map((c) => c.role)).toEqual(["user", "model"]);
    expect(text(modelFirst.contents[0]?.parts[0])).toContain("Plan");
    expect(modelFirst.contents[0]?.parts).toHaveLength(1);
  });
});
