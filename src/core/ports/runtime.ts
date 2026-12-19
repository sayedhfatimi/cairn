export interface Clock {
  now(): number;
}

export interface IdGenerator {
  next(prefix: string): string;
}

export const defaultClock: Clock = {
  now: () => Date.now(),
};

export function createSequentialIdGenerator(startAt = 1): IdGenerator {
  let counter = startAt;
  return {
    next(prefix: string): string {
      const id = `${prefix}-${counter}`;
      counter += 1;
      return id;
    },
  };
}

export function createDefaultIdGenerator(): IdGenerator {
  let counter = 0;
  return {
    next(prefix: string): string {
      counter += 1;
      const timePart = Date.now().toString(36);
      const randPart = Math.floor(Math.random() * 0xffffffff)
        .toString(36)
        .padStart(7, "0");
      return `${prefix}-${timePart}-${counter.toString(36)}-${randPart}`;
    },
  };
}
