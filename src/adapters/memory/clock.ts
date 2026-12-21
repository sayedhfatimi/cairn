import type { Clock } from "../../core/index.js";

/** A Clock that only moves when told to (tests, deterministic fixtures). */
export class ManualClock implements Clock {
  private currentMs: number;

  constructor(startMs = 1_000) {
    this.currentMs = startMs;
  }

  now(): number {
    return this.currentMs;
  }

  advance(deltaMs: number): number {
    this.currentMs += deltaMs;
    return this.currentMs;
  }

  set(timestampMs: number): void {
    this.currentMs = timestampMs;
  }
}
