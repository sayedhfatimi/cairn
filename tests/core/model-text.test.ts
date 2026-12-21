import { describe, expect, test } from "bun:test";
import {
  DeterministicSummarizer,
  InMemorySessionStore,
  MockProviderAdapter,
} from "../../src/adapters/memory/index.js";
import {
  asSessionId,
  CAIRN_TOOL_NAMES,
  type CairnToolName,
  ContextSession,
  extractLegacyRestoreIds,
  FILTERED_ARCHIVE_LABEL,
  formatRestoreToolResult,
  isCairnRestoreToolName,
  isRestoredArchiveOutput,
  LEGACY_RESTORE_ID_TAG,
  PROVISIONAL_MARKER,
  type ProvisionalProposalWorkingEntry,
  RESTORE_TOOL_RESULT_LABEL,
  RESTORE_TOOL_RESULT_READ_ONLY_TAG,
  RESTORED_ARCHIVE_LABEL,
} from "../../src/core/index.js";

describe("model-visible text constants (core)", () => {
  test("tool names, in plugin registration order", () => {
    expect(CAIRN_TOOL_NAMES).toEqual({
      inspect: "cairn_inspect",
      proposePin: "cairn_propose_pin",
      proposeLesson: "cairn_propose_lesson",
      proposePlanUpdate: "cairn_propose_plan_update",
      restore: "cairn_restore",
      closeTask: "cairn_close_task",
      abandonTask: "cairn_abandon_task",
      pin: "cairn_pin",
      unpin: "cairn_unpin",
      supersedePin: "cairn_supersede_pin",
    });
    expect(Object.values(CAIRN_TOOL_NAMES)).toEqual([
      "cairn_inspect",
      "cairn_propose_pin",
      "cairn_propose_lesson",
      "cairn_propose_plan_update",
      "cairn_restore",
      "cairn_close_task",
      "cairn_abandon_task",
      "cairn_pin",
      "cairn_unpin",
      "cairn_supersede_pin",
    ]);
    const name: CairnToolName = "cairn_restore";
    expect(isCairnRestoreToolName(name)).toBe(true);
    expect(isCairnRestoreToolName(CAIRN_TOOL_NAMES.restore)).toBe(true);
  });

  test("provisional marker", () => {
    expect(PROVISIONAL_MARKER).toBe("[PROVISIONAL — UNAPPROVED]");
    const marker: ProvisionalProposalWorkingEntry["marker"] =
      PROVISIONAL_MARKER;
    expect(marker).toBe("[PROVISIONAL — UNAPPROVED]");
  });

  test("restore label constants", () => {
    expect(RESTORE_TOOL_RESULT_LABEL).toBe("Restored");
    expect(RESTORE_TOOL_RESULT_READ_ONLY_TAG).toBe("(read-only)");
    expect(LEGACY_RESTORE_ID_TAG).toBe("(restoreId=");
    expect(RESTORED_ARCHIVE_LABEL).toBe("[Restored Archive");
    expect(FILTERED_ARCHIVE_LABEL).toBe("[Filtered");
  });

  test("formatRestoreToolResult", () => {
    expect(formatRestoreToolResult("cairn://s/t1", "hello")).toBe(
      "Restored cairn://s/t1 (read-only):\nhello",
    );
    expect(formatRestoreToolResult("cairn://s/t1", "")).toBe(
      "Restored cairn://s/t1 (read-only):\n(empty)",
    );
    expect(formatRestoreToolResult("cairn://s/t1", "")).toEndWith("(empty)");
  });

  test("extractLegacyRestoreIds", () => {
    expect(
      extractLegacyRestoreIds(
        "Restored cairn://s/t/a (restoreId=r1) … Restored cairn://s/t/b (restoreId=r2)",
      ),
    ).toEqual(["r1", "r2"]);
    expect(
      extractLegacyRestoreIds("Restored cairn://s/t (read-only):\nx"),
    ).toEqual([]);
    // Called repeatedly: no lastIndex state leaks between calls.
    expect(
      extractLegacyRestoreIds("Restored cairn://s/t/a (restoreId=r9)"),
    ).toEqual(["r9"]);
    expect(
      extractLegacyRestoreIds("Restored cairn://s/t/a (restoreId=r9)"),
    ).toEqual(["r9"]);
  });

  test("isRestoredArchiveOutput recognises the four documented formats", () => {
    expect(
      isRestoredArchiveOutput("Restored cairn://sess/t1 (read-only):\nhello"),
    ).toBe(true);
    expect(
      isRestoredArchiveOutput(
        '{"content":"Restored cairn://sess/t1 (restoreId=r1):\\nhello"}',
      ),
    ).toBe(true);
    expect(
      isRestoredArchiveOutput('[Filtered cairn://sess/t1 by query="FOO"]\nL1'),
    ).toBe(true);
    expect(
      isRestoredArchiveOutput("[Restored Archive cairn://sess/t1]: x"),
    ).toBe(true);
    // Producers built from the label constants are recognised.
    expect(
      isRestoredArchiveOutput(formatRestoreToolResult("cairn://sess/t1", "x")),
    ).toBe(true);
    expect(
      isRestoredArchiveOutput(`${RESTORED_ARCHIVE_LABEL} cairn://sess/t1]: x`),
    ).toBe(true);
    expect(
      isRestoredArchiveOutput(
        `${FILTERED_ARCHIVE_LABEL} cairn://sess/t1 by query="x"`,
      ),
    ).toBe(true);
    expect(
      isRestoredArchiveOutput(
        `${RESTORE_TOOL_RESULT_LABEL} cairn://sess/t1 ${LEGACY_RESTORE_ID_TAG}r1)`,
      ),
    ).toBe(true);
    // `/cairn restore` output matches neither format.
    expect(
      isRestoredArchiveOutput(
        "Restored cairn://sess/t1 into Zone 4 (restoreId=r1)",
      ),
    ).toBe(false);
    const largeSourceFile = `${"// normal source line\n".repeat(40)}// Example: Restored cairn://sess/t1 (read-only)\n`;
    expect(isRestoredArchiveOutput(largeSourceFile)).toBe(false);
  });

  test("fold error text naming a tool is unchanged", async () => {
    const session = await ContextSession.open({
      sessionId: asSessionId("model-text-err"),
      store: new InMemorySessionStore(),
      provider: new MockProviderAdapter(),
      summarizer: new DeterministicSummarizer(),
      controllerMode: "autonomous",
    });
    const humanPin = await session.pin({ kind: "verbatim", content: "Human." });
    await expect(
      session.supersedePin(humanPin, {
        kind: "verbatim",
        content: "Model rewrite.",
        actor: "model_autonomous",
      }),
    ).rejects.toThrow(
      `Autonomous actor cannot supersede human-authored pin "${humanPin}". Use cairn_propose_pin to suggest an update.`,
    );
  });
});
