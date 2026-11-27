import { eq, sql } from "drizzle-orm";
import type { Clock } from "../clock";
import type { Db } from "../db/client";
import { simClock } from "../db/schema";
import { logger } from "../logger";

/** How long the cached offset may be used before a read looks at the database again. */
export const REFRESH_AFTER_MS = 1_000;

/** The one row of `sim_clock`. */
const ROW_ID = 1;

/**
 * The API's clock for the loan cycle: the base clock plus an offset kept in
 * Postgres. The offset is cached so `nowMs()` stays synchronous; it is loaded
 * at creation, reloaded after every advance, and reloaded in the background
 * when a read finds it older than a second (so another process's advance
 * shows up here).
 */
export interface SimClock extends Clock {
  /** The base clock alone, without the offset. */
  baseNowMs(): number;
  /** The cached offset in milliseconds. */
  offsetMs(): number;
  /** Reload the offset from the database; the cache never goes down. */
  refresh(): Promise<void>;
  /**
   * Add `ms` (a positive whole number) to the stored offset inside `tx` and
   * return the new offset. The cache moves on the next `refresh()`, which the
   * caller runs once `tx` has committed.
   */
  advance(tx: Db, ms: number): Promise<number>;
  /**
   * Raise the stored offset to `offsetMs` when it is lower (never lowers it)
   * inside `tx`, and return the stored offset. Like `advance`, but idempotent.
   */
  raiseTo(tx: Db, offsetMs: number): Promise<number>;
  /** Test only: forget the cached offset after the table was emptied. */
  resetForTests(): void;
}

/** The stored offset, or 0 when the row is missing. */
export async function readSimOffset(db: Db): Promise<number> {
  const [row] = await db
    .select({ offsetMs: simClock.offsetMs })
    .from(simClock)
    .where(eq(simClock.id, ROW_ID));
  return row?.offsetMs ?? 0;
}

export async function createSimClock(db: Db, base: Clock): Promise<SimClock> {
  let offsetMs = 0;
  let loadedAtMs = base.nowMs();

  async function refresh(): Promise<void> {
    loadedAtMs = base.nowMs();
    const stored = await readSimOffset(db);
    // The offset only grows, so an older read that finishes late changes nothing.
    offsetMs = Math.max(offsetMs, stored);
  }

  function checkOffset(value: number): void {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new RangeError("the simulated clock only moves forward");
    }
  }

  await refresh();

  return {
    nowMs() {
      const now = base.nowMs();
      if (now - loadedAtMs >= REFRESH_AFTER_MS) {
        loadedAtMs = now;
        // Keep serving the cached offset; a failed read retries a second later.
        refresh().catch((error: unknown) => {
          logger.warn("sim_clock_refresh_failed", {
            reason: error instanceof Error ? error.name : "unknown",
          });
        });
      }
      return now + offsetMs;
    },
    baseNowMs: () => base.nowMs(),
    offsetMs: () => offsetMs,
    refresh,
    async advance(tx, ms) {
      checkOffset(ms);
      const [row] = await tx
        .update(simClock)
        .set({
          offsetMs: sql`${simClock.offsetMs} + ${ms}`,
          updatedAt: sql`now()`,
        })
        .where(eq(simClock.id, ROW_ID))
        .returning({ offsetMs: simClock.offsetMs });
      if (!row) throw new Error("sim_clock row is missing");
      return row.offsetMs;
    },
    async raiseTo(tx, target) {
      checkOffset(target);
      const [row] = await tx
        .update(simClock)
        .set({
          offsetMs: sql`greatest(${simClock.offsetMs}, ${target})`,
          updatedAt: sql`now()`,
        })
        .where(eq(simClock.id, ROW_ID))
        .returning({ offsetMs: simClock.offsetMs });
      if (!row) throw new Error("sim_clock row is missing");
      return row.offsetMs;
    },
    resetForTests() {
      offsetMs = 0;
    },
  };
}

export interface ApiClock {
  /** What the API reads time from. */
  clock: Clock;
  /** The same clock when it is the simulated one: it carries the advance. */
  simClock?: SimClock;
}

/**
 * The clock the API runs on: the simulated one only when `enabled`
 * (`ALLOW_SIM_CLOCK`), otherwise `base` alone, so a leftover offset can never
 * shift deadlines in a deployment that does not allow it. A non-zero stored
 * offset that is being ignored is reported through `warn`.
 */
export async function createApiClock(
  db: Db,
  options: {
    enabled: boolean;
    base: Clock;
    warn: (event: string, fields: { offsetMs: number }) => void;
  },
): Promise<ApiClock> {
  const { enabled, base, warn } = options;
  if (enabled) {
    const sim = await createSimClock(db, base);
    return { clock: sim, simClock: sim };
  }
  const stored = await readSimOffset(db);
  if (stored !== 0) warn("sim_clock_offset_ignored", { offsetMs: stored });
  return { clock: base };
}
