import { sql } from "drizzle-orm";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { fixedClock } from "../clock";
import type { Db } from "../db/client";
import { simClock } from "../db/schema";
import { logger } from "../logger";
import { type TestDb, testDb } from "../test/db";
import { createApiClock, createSimClock } from "./sim-clock";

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
afterEach(() => {
  vi.restoreAllMocks();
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

describe("createSimClock refresh and raise", () => {
  it("adds two concurrent advances", async () => {
    const clock = await createSimClock(t.db, fixedClock(BASE_MS));
    await Promise.all([
      t.db.transaction((tx) => clock.advance(tx, DAY_MS)),
      t.db.transaction((tx) => clock.advance(tx, 2 * DAY_MS)),
    ]);
    await clock.refresh();
    expect(clock.offsetMs()).toBe(3 * DAY_MS);
  });

  it("never lets a refresh lower the cached offset", async () => {
    const clock = await createSimClock(t.db, fixedClock(BASE_MS));
    await t.db.transaction((tx) => clock.advance(tx, DAY_MS));
    await clock.refresh();
    // A stale read (here: the table reset behind its back) cannot move it back.
    await t.reset();
    await clock.refresh();
    expect(clock.offsetMs()).toBe(DAY_MS);
    clock.resetForTests();
    expect(clock.offsetMs()).toBe(0);
  });

  it("raises the offset to a target and never lowers it", async () => {
    const clock = await createSimClock(t.db, fixedClock(BASE_MS));
    expect(await t.db.transaction((tx) => clock.raiseTo(tx, 5 * DAY_MS))).toBe(
      5 * DAY_MS,
    );
    expect(await t.db.transaction((tx) => clock.raiseTo(tx, DAY_MS))).toBe(
      5 * DAY_MS,
    );
  });

  it("logs a failed background refresh and keeps serving the cached offset", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    let failing = false;
    const flaky = new Proxy(t.db, {
      get(target, property, receiver) {
        if (property === "select" && failing) {
          return () => {
            throw new Error("db down");
          };
        }
        return Reflect.get(target, property, receiver);
      },
    }) as Db;
    let now = BASE_MS;
    const clock = await createSimClock(flaky, { nowMs: () => now });
    await t.db.transaction((tx) => clock.advance(tx, DAY_MS));
    await clock.refresh();
    failing = true;
    now += 1_500;
    expect(clock.nowMs()).toBe(now + DAY_MS);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(warn).toHaveBeenCalledWith("sim_clock_refresh_failed", {
      reason: "Error",
    });
    expect(clock.nowMs()).toBe(now + DAY_MS);
  });
});

describe("createApiClock", () => {
  const seedOffset = async (): Promise<void> => {
    await t.admin.update(simClock).set({ offsetMs: 7 * DAY_MS });
  };

  it("ignores a stored offset when the simulated clock is off, and says so", async () => {
    await seedOffset();
    const warn = vi.fn();
    const base = fixedClock(BASE_MS);
    const api = await createApiClock(t.db, { enabled: false, base, warn });
    expect(api.simClock).toBeUndefined();
    expect(api.clock.nowMs()).toBe(BASE_MS);
    expect(warn).toHaveBeenCalledWith("sim_clock_offset_ignored", {
      offsetMs: 7 * DAY_MS,
    });
  });

  it("stays quiet when the simulated clock is off and the offset is zero", async () => {
    const warn = vi.fn();
    const api = await createApiClock(t.db, {
      enabled: false,
      base: fixedClock(BASE_MS),
      warn,
    });
    expect(api.clock.nowMs()).toBe(BASE_MS);
    expect(warn).not.toHaveBeenCalled();
  });

  it("applies the stored offset when the simulated clock is on", async () => {
    await seedOffset();
    const api = await createApiClock(t.db, {
      enabled: true,
      base: fixedClock(BASE_MS),
      warn: vi.fn(),
    });
    expect(api.simClock).toBe(api.clock);
    expect(api.clock.nowMs()).toBe(BASE_MS + 7 * DAY_MS);
  });
});
