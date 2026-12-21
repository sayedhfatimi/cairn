/**
 * Internal helpers shared by the adapters for decoded JSON values. Not part of the
 * package's public `exports`: nothing here is re-exported from an adapter entry point.
 */

/** True for a non-null, non-array object (the shape of a decoded JSON object). */
export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
