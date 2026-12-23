import { describe, expect, test } from "bun:test";
import {
  createAnthropicSummarizer,
  createOpenAIChatSummarizer,
  type FetchLike,
  LlmSummarizer,
} from "../../src/adapters/summarizers/index.js";
import {
  asPinId,
  asStubId,
  type ConsolidationDraftInput,
  type Pin,
  type TaskStub,
} from "../../src/core/index.js";

/**
 * Characterisation tests for the summarizer internals the golden prompt/request tests do
 * not reach: consolidation-draft JSON extraction and sanitising (ADP-14/17), and the HTTP
 * error and body-reading paths of the fetch helper (ADP-13). Expected values are the base
 * code's (cairn 0.9.0) outputs and must stay identical across refactors.
 */
const pin = (id: string, content: string): Pin =>
  ({ pinId: asPinId(id), kind: "verbatim", content }) as unknown as Pin;
const stub = (id: string, summaryLine: string): TaskStub =>
  ({
    stubId: asStubId(id),
    outcome: "completed",
    summaryLine,
  }) as unknown as TaskStub;

const INPUT: ConsolidationDraftInput = {
  activePins: [pin("p1", "a"), pin("p2", "b"), pin("p3", "c"), pin("p4", "d")],
  taskStubs: [stub("s1", "x"), stub("s2", "y"), stub("s3", "z")],
} as unknown as ConsolidationDraftInput;

async function draftFor(reply: string): Promise<string> {
  const summarizer = new LlmSummarizer({ complete: async () => reply });
  return JSON.stringify(await summarizer.draftConsolidation(INPUT));
}

describe("summarizer characterisation", () => {
  test("consolidation drafts: extraction paths and sanitising rules", async () => {
    const good = {
      rationale: "  why  ",
      mergedPins: [
        null,
        "str",
        { content: "  ", mergedFrom: ["p1", "p2"] },
        { content: "m1", mergedFrom: "p1" },
        { content: " m2 ", mergedFrom: ["p1", "p1", "zz", 3, "p2"] },
        { content: "m3", mergedFrom: ["p2", "p3"] },
        { content: "m4", mergedFrom: ["p3", "p4", "p4"] },
      ],
      rangeStub: {
        summaryLine: " roll ",
        rolledUpStubIds: ["s1", "s1", "bad", "s3"],
      },
    };
    const results = [
      await draftFor(JSON.stringify(good)),
      await draftFor(`\`\`\`json\n${JSON.stringify(good)}\n\`\`\``),
      await draftFor(
        `Here you go:\n\`\`\`json\n${JSON.stringify({ mergedPins: [{ content: "e", mergedFrom: ["p1", "p4"] }] })}\n\`\`\`\nthanks`,
      ),
      await draftFor(`prefix {"rationale":"brace","mergedPins":[]} suffix`),
      await draftFor("no json here"),
      await draftFor("{ broken"),
      await draftFor("[1,2]"),
      await draftFor("null"),
      await draftFor(
        JSON.stringify({
          rationale: "   ",
          rangeStub: { summaryLine: "r", rolledUpStubIds: ["s1"] },
        }),
      ),
      await draftFor(
        JSON.stringify({
          rangeStub: ["s1", "s2"],
          mergedPins: { content: "x" },
        }),
      ),
      await draftFor(
        JSON.stringify({
          rangeStub: { summaryLine: "", rolledUpStubIds: ["s1", "s2"] },
        }),
      ),
    ];
    expect(results).toEqual([
      '{"mergedPins":[{"content":"m2","mergedFrom":["p1","p2"]},{"content":"m4","mergedFrom":["p3","p4"]}],"rangeStub":{"summaryLine":"roll","rolledUpStubIds":["s1","s3"]},"rationale":"why"}',
      '{"mergedPins":[{"content":"m2","mergedFrom":["p1","p2"]},{"content":"m4","mergedFrom":["p3","p4"]}],"rangeStub":{"summaryLine":"roll","rolledUpStubIds":["s1","s3"]},"rationale":"why"}',
      '{"mergedPins":[{"content":"e","mergedFrom":["p1","p4"]}]}',
      '{"mergedPins":[],"rationale":"brace"}',
      '{"mergedPins":[]}',
      '{"mergedPins":[]}',
      '{"mergedPins":[]}',
      '{"mergedPins":[]}',
      '{"mergedPins":[]}',
      '{"mergedPins":[]}',
      '{"mergedPins":[]}',
    ]);
  });

  test("fetch helper: error details, body reading and request init", async () => {
    type Reply = {
      readonly ok: boolean;
      readonly status: number;
      readonly text?: string;
      readonly json?: () => Promise<unknown>;
    };
    const inits: unknown[] = [];
    const fetchReturning =
      (reply: Reply): FetchLike =>
      async (_url, init) => {
        inits.push(init);
        return {
          ok: reply.ok,
          status: reply.status,
          json: reply.json ?? (async () => JSON.parse(reply.text ?? "")),
          ...(reply.text !== undefined
            ? { text: async () => reply.text as string }
            : {}),
        };
      };
    const outcome = async (reply: Reply): Promise<string> => {
      const s = createOpenAIChatSummarizer({
        modelId: "m",
        fetch: fetchReturning(reply),
      });
      try {
        return `ok:${(await s.distillPin({ sourceText: "src" })).content}`;
      } catch (err) {
        return `err:${(err as Error).message}`;
      }
    };
    const ok = (text: string) =>
      JSON.stringify({ choices: [{ message: { content: text } }] });

    const results = [
      await outcome({ ok: false, status: 500, text: '{"error":"boom"}' }),
      await outcome({
        ok: false,
        status: 429,
        text: '{"error":{"message":"slow down"}}',
      }),
      await outcome({ ok: false, status: 400, text: '{"error":{"code":1}}' }),
      await outcome({ ok: false, status: 400, text: '{"error":""}' }),
      await outcome({ ok: false, status: 502, text: `  ${"x".repeat(300)}  ` }),
      await outcome({ ok: false, status: 503, text: "   " }),
      await outcome({ ok: true, status: 200, text: "not json" }),
      await outcome({ ok: true, status: 204, text: "" }),
      await outcome({ ok: true, status: 200, text: ok("  distilled  ") }),
      await outcome({
        ok: true,
        status: 200,
        json: async () => JSON.parse(ok("via json")),
      }),
      await outcome({
        ok: false,
        status: 401,
        json: async () => ({ error: { message: "bad key" } }),
      }),
      await outcome({
        ok: true,
        status: 200,
        json: async () => {
          throw new Error("no body");
        },
      }),
      await outcome({ ok: true, status: 200, text: "null" }),
    ];
    expect(results).toEqual([
      "err:OpenAI Chat summarizer failed: boom",
      "err:OpenAI Chat summarizer failed: slow down",
      "err:OpenAI Chat summarizer failed: HTTP 400",
      "err:OpenAI Chat summarizer failed: HTTP 400",
      `err:OpenAI Chat summarizer failed: HTTP 502: ${"x".repeat(200)}`,
      "err:OpenAI Chat summarizer failed: HTTP 503",
      "err:OpenAI Chat summarizer returned invalid JSON (HTTP 200).",
      "err:OpenAI Chat summarizer returned invalid JSON (HTTP 204).",
      "ok:distilled",
      "ok:via json",
      "err:OpenAI Chat summarizer failed: bad key",
      "err:OpenAI Chat summarizer returned invalid JSON (HTTP 200).",
      "err:OpenAI Chat summarizer returned invalid JSON (HTTP 200).",
    ]);
    // Without timeoutMs the default timeout (R3-10) attaches an AbortSignal to every request.
    expect(
      inits.every(
        (i) => (i as { signal?: unknown }).signal instanceof AbortSignal,
      ),
    ).toBe(true);
  });

  test("header precedence: caller headers override auth except OpenAI Chat's authorization", async () => {
    const seen: Record<string, unknown>[] = [];
    const capture: FetchLike = async (_url, init) => {
      seen.push({ ...init?.headers });
      return {
        ok: true,
        status: 200,
        json: async () => ({}),
        text: async () =>
          JSON.stringify({
            content: [{ type: "text", text: "a" }],
            choices: [{ message: { content: "a" } }],
          }),
      };
    };
    await createAnthropicSummarizer({
      modelId: "m",
      apiKey: "k",
      headers: { "x-api-key": "override", "anthropic-version": "v9" },
      fetch: capture,
    }).distillPin({ sourceText: "s" });
    await createOpenAIChatSummarizer({
      modelId: "m",
      apiKey: "k",
      headers: { authorization: "Bearer caller", "x-a": "1" },
      fetch: capture,
    }).distillPin({ sourceText: "s" });
    expect(JSON.stringify(seen)).toBe(
      JSON.stringify([
        {
          "content-type": "application/json",
          "x-api-key": "override",
          "anthropic-version": "v9",
        },
        {
          "content-type": "application/json",
          authorization: "Bearer k",
          "x-a": "1",
        },
      ]),
    );
  });

  test("factories without a global fetch throw at creation", () => {
    const original = globalThis.fetch;
    // biome-ignore lint/suspicious/noExplicitAny: removing the global for this check only
    (globalThis as any).fetch = undefined;
    try {
      expect(() =>
        createAnthropicSummarizer({ modelId: "m", apiKey: "k" }),
      ).toThrow(
        "Global fetch is unavailable; pass a custom `fetch` implementation in summarizer options.",
      );
    } finally {
      globalThis.fetch = original;
    }
  });
});
