import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { SimAdvanced, SimClockRead, SimDayResult } from "@lokartha/shared";
import { eq } from "drizzle-orm";
import { createPublicClient, http, type PublicClient } from "viem";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { systemClock } from "../clock";
import { auditLog, simClock } from "../db/schema";
import { createSimClock, readSimOffset } from "../services/sim-clock";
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
    SimAdvanced.parse(await response.clone().json());
    expect(await response.json()).toEqual({
      nowMs: TEST_NOW_MS + offsetMs,
      offsetMs,
    });
    expect(t.clock.nowMs()).toBe(TEST_NOW_MS + offsetMs);
    const fresh = await createSimClock(t.db, { nowMs: () => TEST_NOW_MS });
    expect(fresh.nowMs()).toBe(TEST_NOW_MS + offsetMs);
  });

  it("keeps the clock read to admins", async () => {
    const stranger = await t.call(WARUNG, "GET", "/admin/sim/clock");
    expect(stranger.status).toBe(404);
    expect(await stranger.json()).toEqual({ error: "NOT_FOUND" });
    expect((await t.call(null, "GET", "/admin/sim/clock")).status).toBe(401);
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

  it("adds up two advances sent at the same time", async () => {
    const responses = await Promise.all([
      advance(ADMIN_DID, { days: 1 }),
      advance(ADMIN_DID, { hours: 5 }),
    ]);
    expect(responses.map((r) => r.status)).toEqual([200, 200]);
    const stored = await readSimOffset(t.db);
    expect(stored).toBe(DAY_MS + 5 * HOUR_MS);
    expect(t.clock.nowMs()).toBe(TEST_NOW_MS + stored);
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

  it("runs the day the clock is on, with nothing to sell and nothing to do", async () => {
    const response = await t.call(ADMIN_DID, "POST", "/admin/sim/day");
    expect(response.status).toBe(200);
    SimDayResult.parse(await response.clone().json());
    expect(await response.json()).toEqual({
      day: "2026-11-21",
      loans: 0,
      repaymentsQueued: 0,
      incomeCredited: 0,
      refunded: 0,
      casesUpdated: 0,
      notificationsWritten: 0,
      failed: [],
      reconciled: 0,
      alarmsOpened: 0,
      reconcileFailed: [],
    });
    const rows = await t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "sim.day_run"));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.meta).toEqual({
      day: "2026-11-21",
      loans: 0,
      repaymentsQueued: 0,
      incomeCredited: 0,
      refunded: 0,
      casesUpdated: 0,
      notificationsWritten: 0,
      failed: [],
      reconciled: 0,
      alarmsOpened: 0,
      reconcileFailed: [],
    });
  });

  it("runs the new day after an advance only when asked to", async () => {
    const plain = await advance(ADMIN_DID, { days: 1 });
    expect(Object.keys((await plain.json()) as object)).toEqual([
      "nowMs",
      "offsetMs",
    ]);
    // A span is walked a day at a time, the hours left over as a last step.
    const response = await t.call(
      ADMIN_DID,
      "POST",
      "/admin/sim/advance?runDay=true",
      { days: 2, hours: 5 },
    );
    expect(response.status).toBe(200);
    const { days, offsetMs } = (await response.json()) as Advanced & {
      days: { day: string }[];
    };
    expect(days.map((run) => run.day)).toEqual([
      "2026-11-23",
      "2026-11-24",
      "2026-11-24",
    ]);
    expect(offsetMs).toBe(DAY_MS + 2 * DAY_MS + 5 * HOUR_MS);
    expect(days[0]).toEqual({
      day: "2026-11-23",
      loans: 0,
      repaymentsQueued: 0,
      incomeCredited: 0,
      refunded: 0,
      casesUpdated: 0,
      notificationsWritten: 0,
      failed: [],
      reconciled: 0,
      alarmsOpened: 0,
      reconcileFailed: [],
    });
    const advances = await t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "sim.clock_advanced"));
    expect(
      advances.map((row) => (row.meta as { ms: number }).ms).sort(),
    ).toEqual([DAY_MS, DAY_MS, DAY_MS, 5 * HOUR_MS].sort());
    const rows = await t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "sim.day_run"));
    expect(rows).toHaveLength(3);

    const bad = await t.call(
      ADMIN_DID,
      "POST",
      "/admin/sim/advance?runDay=yes",
      { days: 1 },
    );
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: "INVALID_REQUEST" });
  });

  it("runs up to 31 days in one request and refuses 32", async () => {
    const run = (days: number): Promise<Response> =>
      t.call(ADMIN_DID, "POST", "/admin/sim/advance?runDay=true", { days });
    const tooMany = await run(32);
    expect(tooMany.status).toBe(400);
    expect(await tooMany.json()).toEqual({ error: "INVALID_REQUEST" });
    // The refused advance moved nothing.
    expect(
      await t.db
        .select()
        .from(auditLog)
        .where(eq(auditLog.action, "sim.clock_advanced")),
    ).toHaveLength(0);

    const month = await run(31);
    expect(month.status).toBe(200);
    expect(((await month.json()) as { days: unknown[] }).days).toHaveLength(31);
    // The plain advance is not capped this way.
    expect((await advance(ADMIN_DID, { days: 120 })).status).toBe(200);
  });

  it("hides the day from a non-admin and an anonymous caller", async () => {
    const stranger = await t.call(WARUNG, "POST", "/admin/sim/day");
    expect(stranger.status).toBe(404);
    expect(await stranger.json()).toEqual({ error: "NOT_FOUND" });
    expect((await t.call(null, "POST", "/admin/sim/day")).status).toBe(401);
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

  it("answers the clock read with 404 SIM_CLOCK_DISABLED to an admin", async () => {
    const response = await t.call(ADMIN_DID, "GET", "/admin/sim/clock");
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "SIM_CLOCK_DISABLED" });
  });

  it("runs no day either", async () => {
    const response = await t.call(ADMIN_DID, "POST", "/admin/sim/day");
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "SIM_CLOCK_DISABLED" });
    const rows = await t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "sim.day_run"));
    expect(rows).toEqual([]);
  });

  it("still hides the route from a non-admin", async () => {
    const response = await t.call(WARUNG, "POST", "/admin/sim/advance", {
      days: 1,
    });
    expect(await response.json()).toEqual({ error: "NOT_FOUND" });
  });
});

describe("/admin/sim/* when the API has no simulated clock", () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await testApp({}, TEST_NOW_MS, undefined, { simClock: false });
  });
  afterAll(async () => {
    await t.close();
  });

  it("tells an admin the clock is disabled, whatever the method", async () => {
    for (const [method, path] of [
      ["POST", "/admin/sim/advance"],
      ["POST", "/admin/sim/day"],
      ["GET", "/admin/sim/anything"],
    ] as const) {
      const response = await t.call(
        ADMIN_DID,
        method,
        path,
        method === "POST" ? { days: 1 } : undefined,
      );
      expect(response.status, `${method} ${path}`).toBe(404);
      expect(await response.json()).toEqual({ error: "SIM_CLOCK_DISABLED" });
    }
    // No advance was made, and none was run.
    expect(
      (await t.db.select().from(auditLog)).filter((row) =>
        row.action.startsWith("sim."),
      ),
    ).toEqual([]);
  });

  it("still answers a non-admin and an anonymous caller as it does elsewhere", async () => {
    const stranger = await t.call(WARUNG, "POST", "/admin/sim/day");
    expect(stranger.status).toBe(404);
    expect(await stranger.json()).toEqual({ error: "NOT_FOUND" });
    expect((await t.call(null, "POST", "/admin/sim/day")).status).toBe(401);
  });
});

const skip = process.env.LOKARTHA_SKIP_CHAIN === "1";
const TOLERANCE_MS = 2_500;

/** Forwards JSON-RPC to `target`; while `failing` holds a method, answers it with an HTTP 500. */
async function rpcProxy(initialTarget: string): Promise<{
  url: string;
  target: string;
  failing: Set<string>;
  close(): Promise<void>;
}> {
  const failing = new Set<string>();
  const state = { target: initialTarget };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      void (async () => {
        const body = Buffer.concat(chunks).toString("utf8");
        const { method } = JSON.parse(body) as { method: string };
        if (failing.has(method)) {
          res.statusCode = 500;
          res.end("down");
          return;
        }
        const upstream = await fetch(state.target, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
        });
        res.setHeader("content-type", "application/json");
        res.end(await upstream.text());
      })();
    });
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    get target() {
      return state.target;
    },
    set target(value: string) {
      state.target = value;
    },
    failing,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

describe.skipIf(skip)("POST /admin/sim/advance on the local chain", () => {
  // Each test gets a fresh chain: the block time only ever moves forward.
  let chain: TestChain | undefined;
  let proxy: Awaited<ReturnType<typeof rpcProxy>>;
  let t: TestApp;
  let client: PublicClient;
  beforeAll(async () => {
    proxy = await rpcProxy("http://127.0.0.1:1");
    // Real time as the base: anvil's block time follows the wall clock.
    t = await testApp(
      {
        allowSimClock: true,
        chain: { ...testConfig.chain, rpcUrl: proxy.url },
      },
      systemClock,
    );
  });
  afterAll(async () => {
    await Promise.all([chain?.stop(), proxy.close(), t.close()]);
  });
  beforeEach(async () => {
    await chain?.stop();
    chain = await testChain();
    proxy.target = chain.rpcUrl;
    proxy.failing.clear();
    client = createPublicClient({ transport: http(chain.rpcUrl) });
    // The saved chain state resumes at the time it was dumped; put the block
    // time back on the wall clock so each test starts in step.
    await rpc("evm_setTime", [Date.now()]);
    expect(Math.abs(await chainOffsetMs())).toBeLessThan(TOLERANCE_MS);
    await t.reset();
  });

  const advance = (body: unknown) =>
    t.call(ADMIN_DID, "POST", "/admin/sim/advance", body);

  /** How far ahead of the wall clock the chain's next block would be. */
  const chainOffsetMs = async (): Promise<number> => {
    const pending = await client.getBlock({ blockTag: "pending" });
    return Number(pending.timestamp) * 1000 - Date.now();
  };
  const rpc = (method: string, params: unknown[]): Promise<unknown> =>
    (
      client.request as (a: {
        method: string;
        params: unknown[];
      }) => Promise<unknown>
    )({ method, params });

  const clockRead = () => t.call(ADMIN_DID, "GET", "/admin/sim/clock");

  it("reads the clock, its offset and the chain's latest block time", async () => {
    const response = await clockRead();
    expect(response.status).toBe(200);
    const read = SimClockRead.parse(await response.json());
    const latest = await client.getBlock({ blockTag: "latest" });
    expect(read.offsetMs).toBe(0);
    expect(Math.abs(read.nowMs - Date.now())).toBeLessThan(TOLERANCE_MS);
    expect(read.chainTimeMs).toBe(Number(latest.timestamp) * 1000);

    expect((await advance({ days: 2 })).status).toBe(200);
    const after = SimClockRead.parse(await (await clockRead()).json());
    expect(after.offsetMs).toBe(2 * DAY_MS);
    expect(after.nowMs - read.nowMs).toBeGreaterThanOrEqual(2 * DAY_MS);
    expect(after.chainTimeMs - read.chainTimeMs).toBeGreaterThanOrEqual(
      2 * DAY_MS,
    );
  });

  it("answers 502 when the chain cannot be read for the clock", async () => {
    proxy.failing.add("eth_getBlockByNumber");
    const failed = await clockRead();
    expect(failed.status).toBe(502);
    expect(await failed.json()).toEqual({ error: "SIM_CHAIN_OUT_OF_SYNC" });
  });

  it("moves the block time by the advance", async () => {
    const before = await client.getBlock();
    const response = await advance({ days: 2 });
    expect(response.status).toBe(200);
    const after = await client.getBlock();
    expect(after.timestamp - before.timestamp).toBeGreaterThanOrEqual(172_800n);
    expect(after.number).toBeGreaterThan(before.number);
  });

  it("brings a chain that is behind the stored offset up to it first", async () => {
    await t.admin.update(simClock).set({ offsetMs: 3 * DAY_MS });
    await t.clock.refresh();
    const before = await chainOffsetMs();
    expect(before).toBeLessThan(TOLERANCE_MS);
    const response = await advance({ hours: 1 });
    expect(response.status).toBe(200);
    const target = 3 * DAY_MS + HOUR_MS;
    expect(((await response.json()) as Advanced).offsetMs).toBe(target);
    expect(Math.abs((await chainOffsetMs()) - target)).toBeLessThan(
      TOLERANCE_MS,
    );
  });

  it("raises the stored offset to a chain that is ahead of it", async () => {
    await rpc("evm_increaseTime", [5 * 86_400]);
    await rpc("evm_mine", []);
    const response = await advance({ hours: 1 });
    expect(response.status).toBe(200);
    const { offsetMs } = (await response.json()) as Advanced;
    const target = 5 * DAY_MS + HOUR_MS;
    expect(Math.abs(offsetMs - target)).toBeLessThan(TOLERANCE_MS);
    expect(Math.abs((await chainOffsetMs()) - offsetMs)).toBeLessThan(
      TOLERANCE_MS,
    );
    expect(await readSimOffset(t.db)).toBe(offsetMs);
  });

  it("answers 502 when the chain call fails after the advance, and the next advance converges", async () => {
    proxy.failing.add("evm_increaseTime");
    const failed = await advance({ days: 2 });
    expect(failed.status).toBe(502);
    expect(await failed.json()).toEqual({ error: "SIM_CHAIN_OUT_OF_SYNC" });
    expect(await readSimOffset(t.db)).toBe(2 * DAY_MS);
    expect(await chainOffsetMs()).toBeLessThan(TOLERANCE_MS);

    proxy.failing.clear();
    const next = await advance({ hours: 1 });
    expect(next.status).toBe(200);
    const target = 2 * DAY_MS + HOUR_MS;
    expect(((await next.json()) as Advanced).offsetMs).toBe(target);
    expect(Math.abs((await chainOffsetMs()) - target)).toBeLessThan(
      TOLERANCE_MS,
    );
  });

  it("answers 502 and changes nothing when the chain cannot be read before the advance", async () => {
    proxy.failing.add("eth_getBlockByNumber");
    const failed = await advance({ days: 1 });
    expect(failed.status).toBe(502);
    expect(await readSimOffset(t.db)).toBe(0);
  });
});
