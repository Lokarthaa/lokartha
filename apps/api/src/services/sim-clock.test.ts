import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { fixedClock } from "../clock";
import { type TestDb, testDb } from "../test/db";
import { createSimClock } from "./sim-clock";

const BASE_MS = Date.UTC(2026, 10, 1);
const DAY_MS = 86_400_000;

let t: TestDb;
beforeAll(async () => {
  t = await testDb();
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
});

describe("createSimClock", () => {
  it("starts at the base clock with no offset", async () => {
    const clock = await createSimClock(t.db, fixedClock(BASE_MS));
    expect(clock.nowMs()).toBe(BASE_MS);
  });

  it("moves forward by the advance once refreshed, and returns the offset", async () => {
    const clock = await createSimClock(t.db, fixedClock(BASE_MS));
    const offset = await t.db.transaction((tx) => clock.advance(tx, DAY_MS));
    expect(offset).toBe(DAY_MS);
    await clock.refresh();
    expect(clock.nowMs()).toBe(BASE_MS + DAY_MS);
    const next = await t.db.transaction((tx) => clock.advance(tx, 2 * DAY_MS));
    expect(next).toBe(3 * DAY_MS);
  });

  it("persists the offset: a fresh clock on the same database sees it", async () => {
    const first = await createSimClock(t.db, fixedClock(BASE_MS));
    await t.db.transaction((tx) => first.advance(tx, 5 * DAY_MS));
    const second = await createSimClock(t.db, fixedClock(BASE_MS));
    expect(second.nowMs()).toBe(BASE_MS + 5 * DAY_MS);
  });

  it("does not move when the advancing transaction rolls back", async () => {
    const clock = await createSimClock(t.db, fixedClock(BASE_MS));
    await expect(
      t.db.transaction(async (tx) => {
        await clock.advance(tx, DAY_MS);
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    await clock.refresh();
    expect(clock.nowMs()).toBe(BASE_MS);
  });

  it("refuses an advance that is zero, negative or not a whole number", async () => {
    const clock = await createSimClock(t.db, fixedClock(BASE_MS));
    for (const ms of [0, -DAY_MS, 1.5, Number.NaN]) {
      await expect(
        t.db.transaction((tx) => clock.advance(tx, ms)),
      ).rejects.toThrow();
    }
    await clock.refresh();
    expect(clock.nowMs()).toBe(BASE_MS);
  });

  it("picks up another process's advance within a second of base time", async () => {
    let now = BASE_MS;
    const clock = await createSimClock(t.db, { nowMs: () => now });
    const other = await createSimClock(t.db, fixedClock(BASE_MS));
    await t.db.transaction((tx) => other.advance(tx, DAY_MS));
    now += 1_001;
    // The stale read triggers a background refresh; the next read sees it.
    clock.nowMs();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(clock.nowMs()).toBe(now + DAY_MS);
  });

  it("cannot be set backwards even with a direct update", async () => {
    const clock = await createSimClock(t.db, fixedClock(BASE_MS));
    await t.db.transaction((tx) => clock.advance(tx, DAY_MS));
    await expect(
      t.db.execute(sql`update sim_clock set offset_ms = 0`),
    ).rejects.toThrow();
  });
});
