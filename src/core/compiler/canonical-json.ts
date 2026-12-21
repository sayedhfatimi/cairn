import { InvariantViolationError } from "../domain/errors.js";

// Canonical JSON: object keys sorted, non-JSON values as null (stable text for hashing).

function isNonJsonValue(value: unknown): boolean {
  return (
    value === undefined ||
    typeof value === "function" ||
    typeof value === "symbol"
  );
}

function canonicalStringifyInner(
  value: unknown,
  seen: WeakSet<object>,
): string {
  if (value === null || isNonJsonValue(value)) {
    return "null";
  }
  if (typeof value === "bigint") {
    return JSON.stringify(value.toString());
  }
  if (typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }

  const obj = value as object;
  if (seen.has(obj)) {
    throw new InvariantViolationError(
      "Cannot canonically stringify a circular object reference.",
    );
  }

  seen.add(obj);
  try {
    if (typeof (value as { toJSON?: unknown }).toJSON === "function") {
      const jsonVal = (value as { toJSON: () => unknown }).toJSON();
      if (jsonVal !== value) {
        return canonicalStringifyInner(jsonVal, seen);
      }
    }
    if (Array.isArray(value)) {
      return `[${value
        .map((item) =>
          isNonJsonValue(item) ? "null" : canonicalStringifyInner(item, seen),
        )
        .join(",")}]`;
    }
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const entries: string[] = [];
    for (const key of keys) {
      const val = record[key];
      if (!isNonJsonValue(val)) {
        entries.push(
          `${JSON.stringify(key)}:${canonicalStringifyInner(val, seen)}`,
        );
      }
    }
    return `{${entries.join(",")}}`;
  } finally {
    seen.delete(obj);
  }
}

export function canonicalStringify(value: unknown): string {
  return canonicalStringifyInner(value, new WeakSet<object>());
}
