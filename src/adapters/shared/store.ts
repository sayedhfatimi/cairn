/**
 * Internal helpers shared by the adapters for decoded JSON values and by the session
 * stores. Not part of the package's public `exports`: nothing here is re-exported from an
 * adapter entry point.
 */
import {
  isValidStateSnapshot,
  type SessionId,
  type SessionStateSnapshot,
} from "../../core/index.js";

/** True for a non-null, non-array object (the shape of a decoded JSON object). */
export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Decodes a stored snapshot payload. A corrupt, truncated or foreign (other session,
 * invalid shape) snapshot yields `null`: it never blocks canonical event replay.
 */
export function parseSnapshotJson(
  raw: string,
  sessionId: SessionId,
): SessionStateSnapshot | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isValidStateSnapshot(parsed, sessionId) ? parsed : null;
  } catch {
    return null;
  }
}
