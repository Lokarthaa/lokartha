import { eq, sql } from "drizzle-orm";
import type { Clock } from "../clock";
import type { Db } from "../db/client";
import { simClock } from "../db/schema";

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
  /** Reload the offset from the database. */
  refresh(): Promise<void>;
  /**
   * Add `ms` (a positive whole number) to the stored offset inside `tx` and
   * return the new offset. The cache moves on the next `refresh()`, which the
   * caller runs once `tx` has committed.
   */
  advance(tx: Db, ms: number): Promise<number>;
}

export async function createSimClock(db: Db, base: Clock): Promise<SimClock> {
  let offsetMs = 0;
  let loadedAtMs = base.nowMs();
  let issued = 0;
  let applied = 0;

  async function refresh(): Promise<void> {
    const mine = ++issued;
    loadedAtMs = base.nowMs();
    const [row] = await db
      .select({ offsetMs: simClock.offsetMs })
      .from(simClock)
      .where(eq(simClock.id, ROW_ID));
    // A slower, older read must not overwrite a newer one.
    if (mine < applied) return;
    applied = mine;
    offsetMs = row?.offsetMs ?? 0;
  }

  await refresh();

  return {
    nowMs() {
      const now = base.nowMs();
      if (now - loadedAtMs >= REFRESH_AFTER_MS) {
        loadedAtMs = now;
        // Keep serving the cached offset; a failed read retries a second later.
        void refresh().catch(() => {});
      }
      return now + offsetMs;
    },
    refresh,
    async advance(tx, ms) {
      if (!Number.isSafeInteger(ms) || ms <= 0) {
        throw new RangeError("the simulated clock only moves forward");
      }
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
  };
}
