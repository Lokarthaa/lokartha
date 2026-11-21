export interface LoginLimiter {
  /** True when `key` has used up its failures inside the window. */
  isBlocked(key: string): boolean;
  recordFailure(key: string): void;
  /** Seconds until the oldest counted failure leaves the window. */
  retryAfterS(key: string): number;
}

const SWEEP_THRESHOLD = 1_000;

/** In-memory sliding window: `limit` failures per `windowMs` per key. */
export function createLoginLimiter(options: {
  limit: number;
  windowMs: number;
  now: () => number;
}): LoginLimiter {
  const { limit, windowMs, now } = options;
  const failures = new Map<string, number[]>();

  function recent(key: string): number[] {
    const cutoff = now() - windowMs;
    const live = (failures.get(key) ?? []).filter((at) => at > cutoff);
    if (live.length > 0) {
      failures.set(key, live);
    } else {
      failures.delete(key);
    }
    return live;
  }

  function sweep(): void {
    for (const key of [...failures.keys()]) {
      recent(key);
    }
  }

  return {
    isBlocked: (key) => recent(key).length >= limit,
    recordFailure(key) {
      if (failures.size >= SWEEP_THRESHOLD) {
        sweep();
      }
      failures.set(key, [...recent(key), now()]);
    },
    retryAfterS(key) {
      const oldest = recent(key)[0];
      return oldest === undefined
        ? 0
        : Math.max(1, Math.ceil((oldest + windowMs - now()) / 1000));
    },
  };
}
