import type {
  ConsolidationDraft,
  ConsolidationDraftInput,
  DraftMergedPin,
  DraftRangeStub,
  PinId,
  StubId,
} from "../../core/index.js";

export function stripOuterCodeFences(raw: string): string {
  const trimmed = raw.trim();
  const fenced = trimmed.match(
    /^```(?:json|markdown|md|text)?\s*\n([\s\S]*?)\n```$/i,
  );
  if (fenced?.[1] !== undefined) {
    return fenced[1].trim();
  }
  return trimmed;
}

/** The JSON value in a model reply (bare, fenced, or the outermost {...}), or `null`. */
export function extractJsonObject(raw: string): unknown {
  const cleaned = stripOuterCodeFences(raw);
  try {
    return JSON.parse(cleaned);
  } catch {
    const embeddedFence = raw.match(/```(?:json)?\s*\n([\s\S]*?)\n```/i);
    if (embeddedFence?.[1] !== undefined) {
      try {
        return JSON.parse(embeddedFence[1].trim());
      } catch {
        // Fall through to brace scan
      }
    }
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(cleaned.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

/**
 * Keeps only what the input allows from a model's draft: merged-pin groups of at least two
 * distinct input PinIds, each PinId used once across groups; a range stub of at least two
 * distinct input StubIds; trimmed non-empty text. Ids are returned as the input's own
 * branded ids. Any object (arrays included) is read; anything else yields an empty draft.
 */
export function sanitizeConsolidationDraft(
  parsed: unknown,
  input: ConsolidationDraftInput,
): ConsolidationDraft {
  let mergedPins: DraftMergedPin[] = [];
  let rangeStub: DraftRangeStub | undefined;
  let rationale: string | undefined;

  if (parsed !== null && typeof parsed === "object") {
    const obj = parsed as {
      readonly mergedPins?: unknown;
      readonly rangeStub?: unknown;
      readonly rationale?: unknown;
    };

    if (typeof obj.rationale === "string" && obj.rationale.trim().length > 0) {
      rationale = obj.rationale.trim();
    }
    mergedPins = sanitizeMergedPins(
      obj.mergedPins,
      new Map<string, PinId>(input.activePins.map((p) => [p.pinId, p.pinId])),
    );
    rangeStub = sanitizeRangeStub(
      obj.rangeStub,
      new Map<string, StubId>(
        (input.taskStubs ?? []).map((s) => [s.stubId, s.stubId]),
      ),
    );
  }

  return {
    mergedPins,
    ...(rangeStub !== undefined ? { rangeStub } : {}),
    ...(rationale !== undefined ? { rationale } : {}),
  };
}

function sanitizeMergedPins(
  raw: unknown,
  pinIdsByValue: ReadonlyMap<string, PinId>,
): DraftMergedPin[] {
  const mergedPins: DraftMergedPin[] = [];
  if (!Array.isArray(raw)) return mergedPins;
  const usedPinIds = new Set<string>();
  for (const item of raw) {
    if (item === null || typeof item !== "object") continue;
    const candidate = item as {
      readonly content?: unknown;
      readonly mergedFrom?: unknown;
    };
    if (
      typeof candidate.content !== "string" ||
      candidate.content.trim().length === 0 ||
      !Array.isArray(candidate.mergedFrom)
    ) {
      continue;
    }
    const groupIds: PinId[] = [];
    const groupSeen = new Set<string>();
    for (const rawId of candidate.mergedFrom) {
      const pinId =
        typeof rawId === "string" ? pinIdsByValue.get(rawId) : undefined;
      if (
        pinId !== undefined &&
        !usedPinIds.has(pinId) &&
        !groupSeen.has(pinId)
      ) {
        groupSeen.add(pinId);
        groupIds.push(pinId);
      }
    }
    if (groupIds.length >= 2) {
      for (const id of groupIds) {
        usedPinIds.add(id);
      }
      mergedPins.push({
        content: candidate.content.trim(),
        mergedFrom: groupIds,
      });
    }
  }
  return mergedPins;
}

function sanitizeRangeStub(
  raw: unknown,
  stubIdsByValue: ReadonlyMap<string, StubId>,
): DraftRangeStub | undefined {
  if (raw === null || typeof raw !== "object") return undefined;
  const candidate = raw as {
    readonly summaryLine?: unknown;
    readonly rolledUpStubIds?: unknown;
  };
  if (
    typeof candidate.summaryLine !== "string" ||
    candidate.summaryLine.trim().length === 0 ||
    !Array.isArray(candidate.rolledUpStubIds)
  ) {
    return undefined;
  }
  const seenStubs = new Set<string>();
  const stubIds: StubId[] = [];
  for (const rawId of candidate.rolledUpStubIds) {
    const stubId =
      typeof rawId === "string" ? stubIdsByValue.get(rawId) : undefined;
    if (stubId !== undefined && !seenStubs.has(stubId)) {
      seenStubs.add(stubId);
      stubIds.push(stubId);
    }
  }
  if (stubIds.length < 2) return undefined;
  return {
    summaryLine: candidate.summaryLine.trim(),
    rolledUpStubIds: stubIds,
  };
}
