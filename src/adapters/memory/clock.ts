export class ManualClock {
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
