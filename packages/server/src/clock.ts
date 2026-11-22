export interface Clock {
  nowMs(): number;
}

export const systemClock: Clock = { nowMs: () => Date.now() };

/** A clock frozen at `ms` (epoch milliseconds), for tests. */
export function fixedClock(ms: number): Clock {
  return { nowMs: () => ms };
}
