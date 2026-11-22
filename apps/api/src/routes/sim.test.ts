import { eq } from "drizzle-orm";
import { createPublicClient, http } from "viem";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { auditLog } from "../db/schema";
import { createSimClock } from "../services/sim-clock";
import { ADMIN_DID, type TestApp, testApp, testConfig } from "../test/app";
import { TEST_NOW_MS } from "../test/auth";
import { type TestChain, testChain } from "../test/chain";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const WARUNG = "did:privy:warung";

interface Advanced {
  nowMs: number;
  offsetMs: number;
}

/** Off the local chain id, so the route does not try to reach a chain. */
const OFF_CHAIN = { ...testConfig.chain, chainId: 84532 };

describe("POST /admin/sim/advance", () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await testApp({ allowSimClock: true, chain: OFF_CHAIN });
  });
  afterAll(async () => {
    await t.close();
  });
  beforeEach(async () => {
    await t.reset();
  });

  const advance = (did: string | null, body: unknown) =>
    t.call(did, "POST", "/admin/sim/advance", body);

  it("moves the clock forward, persists it and returns both numbers", async () => {
    const response = await advance(ADMIN_DID, { days: 2, hours: 3 });
    expect(response.status).toBe(200);
    const offsetMs = 2 * DAY_MS + 3 * HOUR_MS;
    expect(await response.json()).toEqual({
      nowMs: TEST_NOW_MS + offsetMs,
      offsetMs,
    });
    expect(t.clock.nowMs()).toBe(TEST_NOW_MS + offsetMs);
    const fresh = await createSimClock(t.db, { nowMs: () => TEST_NOW_MS });
    expect(fresh.nowMs()).toBe(TEST_NOW_MS + offsetMs);
  });

  it("adds up over calls and accepts hours or days alone", async () => {
    await advance(ADMIN_DID, { hours: 5 });
    const response = await advance(ADMIN_DID, { days: 1 });
    expect(((await response.json()) as Advanced).offsetMs).toBe(
      5 * HOUR_MS + DAY_MS,
    );
  });

  it("rejects an advance of nothing, a negative one and out-of-range or unknown fields", async () => {
    const bodies = [
      {},
      { days: 0 },
      { days: 0, hours: 0 },
      { days: -1 },
      { hours: -3 },
      { days: 121 },
      { hours: 24 },
      { days: 1.5 },
      { days: "2" },
      { days: 1, minutes: 5 },
    ];
    for (const body of bodies) {
      const response = await advance(ADMIN_DID, body);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "INVALID_REQUEST" });
    }
    expect(t.clock.nowMs()).toBe(TEST_NOW_MS);
  });

  it("answers a non-admin and an anonymous caller as an unknown route", async () => {
    const stranger = await advance(WARUNG, { days: 1 });
    expect(stranger.status).toBe(404);
    expect(await stranger.json()).toEqual({ error: "NOT_FOUND" });
    expect((await advance(null, { days: 1 })).status).toBe(401);
    expect(t.clock.nowMs()).toBe(TEST_NOW_MS);
  });

  it("writes an audit row with the advance in milliseconds", async () => {
    await advance(ADMIN_DID, { days: 1, hours: 1 });
    const rows = await t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "sim.clock_advanced"));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.actorUserId).toBe(await t.userId(ADMIN_DID));
    expect(rows[0]?.meta).toEqual({ ms: DAY_MS + HOUR_MS });
  });
});

describe("POST /admin/sim/advance when the simulated clock is off", () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await testApp();
  });
  afterAll(async () => {
    await t.close();
  });

  it("answers 404 SIM_CLOCK_DISABLED to an admin and moves nothing", async () => {
    expect(testConfig.allowSimClock).toBe(false);
    const response = await t.call(ADMIN_DID, "POST", "/admin/sim/advance", {
      days: 1,
    });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "SIM_CLOCK_DISABLED" });
    expect(t.clock.nowMs()).toBe(TEST_NOW_MS);
    const rows = await t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "sim.clock_advanced"));
    expect(rows).toEqual([]);
  });

  it("still hides the route from a non-admin", async () => {
    const response = await t.call(WARUNG, "POST", "/admin/sim/advance", {
      days: 1,
    });
    expect(await response.json()).toEqual({ error: "NOT_FOUND" });
  });
});

const skip = process.env.LOKARTHA_SKIP_CHAIN === "1";

describe.skipIf(skip)("POST /admin/sim/advance on the local chain", () => {
  let chain: TestChain;
  let t: TestApp;
  beforeAll(async () => {
    chain = await testChain();
    t = await testApp({
      allowSimClock: true,
      chain: {
        ...testConfig.chain,
        rpcUrl: chain.rpcUrl,
        deployments: chain.deployments,
      },
    });
  });
  afterAll(async () => {
    await Promise.all([chain.stop(), t.close()]);
  });

  it("moves the block time by the advance", async () => {
    const client = createPublicClient({ transport: http(chain.rpcUrl) });
    const before = await client.getBlock();
    const response = await t.call(ADMIN_DID, "POST", "/admin/sim/advance", {
      days: 2,
    });
    expect(response.status).toBe(200);
    const after = await client.getBlock();
    expect(after.timestamp - before.timestamp).toBeGreaterThanOrEqual(172_800n);
    expect(after.number).toBeGreaterThan(before.number);
  });
});
