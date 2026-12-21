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

export function sanitizeConsolidationDraft(
  parsed: unknown,
  input: ConsolidationDraftInput,
): ConsolidationDraft {
  const validPinIds = new Set<string>(input.activePins.map((p) => p.pinId));
  const validStubIds = new Set<string>(
    (input.taskStubs ?? []).map((s) => s.stubId),
  );
  const usedPinIds = new Set<string>();
  const mergedPins: DraftMergedPin[] = [];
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

    if (Array.isArray(obj.mergedPins)) {
      for (const item of obj.mergedPins) {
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
          if (
            typeof rawId === "string" &&
            validPinIds.has(rawId) &&
            !usedPinIds.has(rawId) &&
            !groupSeen.has(rawId)
          ) {
            groupSeen.add(rawId);
            groupIds.push(rawId as PinId);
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
    }

    if (obj.rangeStub !== null && typeof obj.rangeStub === "object") {
      const candidate = obj.rangeStub as {
        readonly summaryLine?: unknown;
        readonly rolledUpStubIds?: unknown;
      };
      if (
        typeof candidate.summaryLine === "string" &&
        candidate.summaryLine.trim().length > 0 &&
        Array.isArray(candidate.rolledUpStubIds)
      ) {
        const seenStubs = new Set<string>();
        const stubIds: StubId[] = [];
        for (const rawId of candidate.rolledUpStubIds) {
          if (
            typeof rawId === "string" &&
            validStubIds.has(rawId) &&
            !seenStubs.has(rawId)
          ) {
            seenStubs.add(rawId);
            stubIds.push(rawId as StubId);
          }
        }
        if (stubIds.length >= 2) {
          rangeStub = {
            summaryLine: candidate.summaryLine.trim(),
            rolledUpStubIds: stubIds,
          };
        }
      }
    }
  }

  return {
    mergedPins,
    ...(rangeStub !== undefined ? { rangeStub } : {}),
    ...(rationale !== undefined ? { rationale } : {}),
  };
}
