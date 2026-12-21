import { describe, expect, test } from "bun:test";
import { AnthropicMessagesAdapter } from "../../src/adapters/anthropic/index.js";
import { GeminiGenerateContentAdapter } from "../../src/adapters/gemini/index.js";
import { OpenAIResponsesAdapter } from "../../src/adapters/openai/index.js";
import { OpenAIChatCompletionsAdapter } from "../../src/adapters/openai-chat/index.js";
import type {
  ProviderAdapter,
  RequestProjection,
} from "../../src/core/index.js";
import {
  GOLDEN_PROJECTION,
  GOLDEN_PROJECTION_LESSONS_ONLY,
  GOLDEN_PROJECTION_MINIMAL,
  GOLDEN_PROJECTION_PLAN_ONLY,
  readJsonFixture,
  UPDATE_GOLDENS,
  writeJsonFixture,
} from "./fixture-projection.js";

/**
 * Golden wire-serialization tests (ADP-01/02/08/09 guard): every wire adapter's
 * `serialize()` output for a set of fixed projections must stay byte-identical
 * (same keys, same key order, same text) across refactors.
 */
const ADAPTERS: readonly {
  readonly name: string;
  readonly adapter: ProviderAdapter<unknown>;
}[] = [
  {
    name: "anthropic",
    adapter: new AnthropicMessagesAdapter({
      modelId: "claude-sonnet-5-5",
      maxTokens: 4_096,
    }),
  },
  {
    name: "openai-responses",
    adapter: new OpenAIResponsesAdapter({
      modelId: "gpt-5",
      maxOutputTokens: 2_048,
      promptCacheKey: "sess-g",
    }),
  },
  {
    name: "openai-chat",
    adapter: new OpenAIChatCompletionsAdapter({
      modelId: "gpt-4o",
      maxTokens: 1_024,
    }),
  },
  {
    name: "openai-chat-coalesced",
    adapter: new OpenAIChatCompletionsAdapter({
      modelId: "llama3",
      coalesceSystemMessages: true,
    }),
  },
  {
    name: "gemini",
    adapter: new GeminiGenerateContentAdapter({
      modelId: "gemini-2.5-pro",
      maxOutputTokens: 2_048,
    }),
  },
];

function serialize(
  adapter: ProviderAdapter<unknown>,
  projection: RequestProjection,
): string {
  return JSON.stringify(adapter.serialize(projection));
}

const PROJECTIONS: readonly {
  readonly name: string;
  readonly projection: RequestProjection;
}[] = [
  { name: "full", projection: GOLDEN_PROJECTION },
  { name: "minimal", projection: GOLDEN_PROJECTION_MINIMAL },
  { name: "plan-only", projection: GOLDEN_PROJECTION_PLAN_ONLY },
  { name: "lessons-only", projection: GOLDEN_PROJECTION_LESSONS_ONLY },
];

describe("golden: wire adapter serialize()", () => {
  for (const { name: projectionName, projection } of PROJECTIONS) {
    for (const { name, adapter } of ADAPTERS) {
      const fixture = `wire-${projectionName}-${name}.json`;
      test(`${name} serialize(${projectionName}) matches ${fixture} byte-for-byte`, () => {
        const actual = serialize(adapter, projection);
        if (UPDATE_GOLDENS) {
          writeJsonFixture(fixture, JSON.parse(actual));
        }
        // JSON.parse keeps key order, so re-stringifying the committed fixture gives the
        // exact compact wire bytes the adapter must still produce.
        const expected = JSON.stringify(readJsonFixture(fixture));
        expect(actual).toBe(expected);
      });
    }
  }
});
