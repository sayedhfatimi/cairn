/**
 * Internal helpers shared by the four wire adapters (Anthropic, OpenAI Responses,
 * OpenAI Chat, Gemini). Not part of the package's public `exports`: nothing here is
 * re-exported from an adapter entry point.
 *
 * Every text helper produces exactly the bytes the adapters emitted before it existed:
 * Zones 1–3 are the KV-cache prefix, so any change here is a cache bust.
 */
import {
  type HarnessHeader,
  renderLessonLine,
  renderPinLine,
  renderStubLine,
  type Zone3Survivors,
} from "../../core/index.js";

/** Zone 1 text: the system prompt, then the standing rules (one per line) when present. */
export function formatZone1HeaderText(header: HarnessHeader): string {
  const headerParts: string[] = [header.systemPrompt];
  if (header.standingRules !== undefined && header.standingRules.length > 0) {
    headerParts.push(header.standingRules.join("\n"));
  }
  return headerParts.join("\n\n");
}

/** Zone 3 text: the non-empty Active Pins / Lessons / Completed & Archived Tasks sections. */
export function formatZone3Section(survivors: Zone3Survivors): string {
  const sections: string[] = [];
  if (survivors.activePins.length > 0) {
    sections.push(
      `## Active Pins\n${survivors.activePins.map(renderPinLine).join("\n")}`,
    );
  }
  if (survivors.activeLessons.length > 0) {
    sections.push(
      `## Lessons\n${survivors.activeLessons.map(renderLessonLine).join("\n")}`,
    );
  }
  if (survivors.taskStubs.length > 0) {
    sections.push(
      `## Completed & Archived Tasks\n${survivors.taskStubs.map(renderStubLine).join("\n")}`,
    );
  }
  return sections.join("\n\n");
}

/**
 * Default token estimate when no tokenizer is supplied: one token per four characters,
 * rounded up (0 for the empty string).
 */
export function estimateTokensByChars(text: string): number {
  return Math.ceil(text.length / 4);
}
