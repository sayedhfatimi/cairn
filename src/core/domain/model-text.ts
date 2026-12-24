/**
 * Model-visible text that cairn core and host harness plugins must agree on byte-for-byte:
 * tool names the core mentions in advisory/error text, the provisional-proposal marker,
 * and the restore-output formats Stage-1 masking recognises (`isRestoredArchiveOutput`).
 */

/** The model-callable cairn tools host plugins register, in their registration order. */
export const CAIRN_TOOL_NAMES = {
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
} as const;

export type CairnToolName =
  (typeof CAIRN_TOOL_NAMES)[keyof typeof CAIRN_TOOL_NAMES];

/** Prefix of every provisional (unapproved) proposal line in Zone 4. */
export const PROVISIONAL_MARKER = "[PROVISIONAL — UNAPPROVED]";

/**
 * The tool result text a host plugin records for a tool call that never got a result (the
 * run was aborted, or the call was skipped), so the exchange stays paired.
 */
export const ABORTED_TOOL_RESULT_TEXT =
  "Tool execution was aborted or skipped.";

// Restore-output formats recognised by `isRestoredArchiveOutput` (compiler/masking.ts).
// Its regex is written against these labels; a test pins that every producer built from
// them is recognised. Producers:
// - `Restored <ref> (read-only):\n<content>`: the plugins' `cairn_restore` tool result,
//   via `formatRestoreToolResult`.
// - `Restored <ref> (restoreId=<id>)`: legacy `cairn_restore` output (no current producer;
//   still found in old transcripts, see `extractLegacyRestoreIds`).
// - `[Restored Archive <ref>]:\n| <line>…`: Zone 4 restored spans (compiler render of
//   `restored_span` entries, the content fenced by `fenceLines`).
// - `[Filtered <ref> by query="…" — …]`: query-filtered archive reads
//   (compiler/lifecycle.ts).
// `/cairn restore`'s own `Restored <ref> into Zone 4 (restoreId=…` output matches none of them.

/** Leading word of `cairn_restore` tool results (current and legacy). */
export const RESTORE_TOOL_RESULT_LABEL = "Restored";
/** Tag after the ref in read-only `cairn_restore` tool results. */
export const RESTORE_TOOL_RESULT_READ_ONLY_TAG = "(read-only)";
/** Tag after the ref in legacy (pre-read-only) `cairn_restore` tool results. */
export const LEGACY_RESTORE_ID_TAG = "(restoreId=";
/** Leading label of a rendered Zone 4 restored span. */
export const RESTORED_ARCHIVE_LABEL = "[Restored Archive";
/** Leading label of a query-filtered archive read. */
export const FILTERED_ARCHIVE_LABEL = "[Filtered";

/**
 * The `cairn_restore` tool result text: `Restored <ref> (read-only):\n<content>`, with
 * `(empty)` when there is no content. Callers pass the trimmed ref.
 */
export function formatRestoreToolResult(ref: string, content: string): string {
  return `${RESTORE_TOOL_RESULT_LABEL} ${ref} ${RESTORE_TOOL_RESULT_READ_ONLY_TAG}:\n${content.length > 0 ? content : "(empty)"}`;
}

/** Extracts every `restoreId` from legacy `Restored <ref> (restoreId=<id>)` tool output. */
export function extractLegacyRestoreIds(text: string): string[] {
  const ids: string[] = [];
  const re = /Restored cairn:\/\/[^\s"'\\,})\]]+ \(restoreId=([^\s)]+)\)/g;
  let m: RegExpExecArray | null = re.exec(text);
  while (m !== null) {
    if (m[1] !== undefined) ids.push(m[1]);
    m = re.exec(text);
  }
  return ids;
}
