import { describe, expect, test } from "bun:test";
import { ANTHROPIC_ADAPTER_ID } from "../src/adapters/anthropic/index.js";
import { GEMINI_ADAPTER_ID } from "../src/adapters/gemini/index.js";
import { JSONL_ADAPTER_ID } from "../src/adapters/jsonl/index.js";
import { MEMORY_ADAPTER_ID } from "../src/adapters/memory/index.js";
import { OPENAI_ADAPTER_ID } from "../src/adapters/openai/index.js";
import { OPENAI_CHAT_ADAPTER_ID } from "../src/adapters/openai-chat/index.js";
import { SQLITE_ADAPTER_ID } from "../src/adapters/sqlite/index.js";
import { CAIRN_SCHEMA_VERSION } from "../src/core/index.js";
import * as root from "../src/index.js";

describe("cairn scaffold", () => {
  test("exports schema version and adapter entrypoints", () => {
    expect(CAIRN_SCHEMA_VERSION).toBe(1);
    expect(root.CAIRN_SCHEMA_VERSION).toBe(1);
    expect(MEMORY_ADAPTER_ID).toBe("memory");
    expect(JSONL_ADAPTER_ID).toBe("jsonl");
    expect(ANTHROPIC_ADAPTER_ID).toBe("anthropic");
    expect(OPENAI_ADAPTER_ID).toBe("openai");
    expect(GEMINI_ADAPTER_ID).toBe("gemini");
    expect(OPENAI_CHAT_ADAPTER_ID).toBe("openai-chat");
    expect(SQLITE_ADAPTER_ID).toBe("sqlite");
  });
});
