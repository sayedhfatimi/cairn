import type { Zone2LivingPlan, Zone3Survivors } from "../domain/projection.js";
import type { HarnessHeader } from "../domain/types.js";
import { canonicalStringify } from "./canonical-json.js";
import { sha256Hex } from "./sha256.js";

export function computePrefixFingerprint(
  zone1Header: HarnessHeader,
  zone2LivingPlan: Zone2LivingPlan | null,
  zone3Survivors: Zone3Survivors | null,
): string {
  const canonicalPrefix = {
    zone1: zone1Header,
    zone2: zone2LivingPlan,
    zone3:
      zone3Survivors === null
        ? null
        : {
            activePins: zone3Survivors.activePins.map((p) => ({
              pinId: p.pinId,
              kind: p.kind,
              content: p.content,
              ...(p.authority === "model_autonomous"
                ? { authority: p.authority }
                : {}),
            })),
            activeLessons: zone3Survivors.activeLessons.map((l) => ({
              lessonId: l.lessonId,
              content: l.content,
            })),
            taskStubs: zone3Survivors.taskStubs.map((s) => ({
              stubId: s.stubId,
              outcome: s.outcome,
              summaryLine: s.summaryLine,
              archiveRefs: s.archiveRefs,
              ...(s.authority === "model_autonomous"
                ? { authority: s.authority }
                : {}),
            })),
          },
  };
  return sha256Hex(canonicalStringify(canonicalPrefix));
}
