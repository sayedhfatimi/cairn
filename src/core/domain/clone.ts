/**
 * Pure ES2022 deep-clone helper for plain JSON-like domain records and arrays.
 * Avoids `structuredClone` so `src/core/**` stays strictly pure under `tsconfig.core.json` (`types: []`).
 */
export function deepClone<T>(
  value: T,
  seen = new WeakMap<object, unknown>(),
): T {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (value instanceof Date) {
    return new Date(value.getTime()) as unknown as T;
  }
  const existing = seen.get(value as object);
  if (existing !== undefined) {
    return existing as T;
  }
  if (Array.isArray(value)) {
    const copy: unknown[] = [];
    seen.set(value, copy);
    for (const item of value) {
      copy.push(deepClone(item, seen));
    }
    return copy as unknown as T;
  }
  const copy: Record<string, unknown> = {};
  seen.set(value as object, copy);
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    Object.defineProperty(copy, k, {
      value: deepClone(v, seen),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return copy as T;
}
