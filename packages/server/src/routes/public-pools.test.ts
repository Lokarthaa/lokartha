import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { reconcilePools } from "../services/pool-reconciliation";
import type { PublicPools } from "../services/pool-transparency";
import { type TestApp, testApp } from "../test/app";
import { TEST_NOW_MS } from "../test/auth";
import {
  BORROWER_BUSINESS,
  fakeReader,
  poolAddressOf,
  seedBook,
  snapshot,
} from "../test/pools";
import { PUBLIC_POOLS_PER_MINUTE } from "./public-pools";

const A = poolAddressOf("1");
const B = poolAddressOf("2");
const chain = new Map([
  [A, snapshot({ tokenBalance: 500n, idleCash: 500n, poolValue: 500n })],
]);
const reader = fakeReader(chain);

let t: TestApp;
beforeAll(async () => {
  t = await testApp({}, TEST_NOW_MS, undefined, { poolReader: reader });
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
});

let visitor = 0;
/** Each call comes from its own address unless one is given, so limits do not carry over. */
const get = (ip = `203.0.113.${++visitor}`) =>
  t.app.request("/public/pools", { headers: { "x-real-ip": ip } });

const body = async (response: Response) =>
  (await response.json()) as PublicPools;

describe("GET /public/pools", () => {
  it("answers without a login", async () => {
    const response = await get();
    expect(response.status).toBe(200);
    expect((await body(response)).pools).toEqual([]);
  });

  it("shows chain figures, the book and the last recorded check", async () => {
    await seedBook(t.admin, "satu", A);
    await reconcilePools(t.db, reader, TEST_NOW_MS - 60_000);

    const result = await body(await get());

    expect(result.network.chainId).toBe(31337);
    const [pool] = result.pools;
    expect(pool).toMatchObject({
      name: "Koperasi satu",
      slug: "satu",
      pool: { address: A, explorerUrl: null },
      onChainStatus: "ok",
      onChain: {
        tokenBalance: 5,
        idleCash: 5,
        outstandingPrincipal: 0,
        pendingWithdrawals: 0,
        poolValue: 5,
        paused: false,
        blockNumber: "100",
        params: { aprBps: [1800, 2100, 2400], singleApprovalLimit: 10_000_000 },
      },
      book: {
        cash: 9_150_000,
        outstandingPrincipal: 2_000_000,
        disbursedPrincipal: 4_000_000,
        repaidAmount: 2_018_000,
        loans: { active: 1 },
      },
      reconciliation: {
        status: "mismatched",
        reason: "book_differs",
        checkedAt: new Date(TEST_NOW_MS - 60_000).toISOString(),
      },
    });
    expect(pool?.reconciliation?.checks[0]).toEqual({
      key: "cash",
      actual: 5,
      expected: 9_150_000,
      difference: -9_149_995,
      matched: false,
    });
    expect(pool?.history).toHaveLength(1);
  });

  it("carries no personal data and no per-loan rows", async () => {
    const seeded = await seedBook(t.admin, "satu", A);
    const text = await (await get()).text();
    for (const secret of [
      seeded.applicantRef,
      seeded.loanId,
      seeded.koperasiId,
      BORROWER_BUSINESS,
      "did:privy",
    ]) {
      expect(text).not.toContain(secret);
    }
  });

  it("keeps serving the book when a pool cannot be read, without the cause", async () => {
    await seedBook(t.admin, "dua", B);
    const response = await get();
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).not.toContain("rpc.example");
    const [pool] = (JSON.parse(text) as PublicPools).pools;
    expect(pool).toMatchObject({
      onChainStatus: "unavailable",
      onChain: null,
      book: { cash: 9_150_000 },
      reconciliation: null,
      history: [],
    });
  });

  it("lists a koperasi without a pool as such", async () => {
    await seedBook(t.admin, "tanpa-pool", null);
    const [pool] = (await body(await get())).pools;
    expect(pool).toMatchObject({
      pool: null,
      onChainStatus: "no_pool",
      onChain: null,
    });
  });

  it("does not ask the node again for a read it has just made", async () => {
    const address = poolAddressOf("3");
    chain.set(address, snapshot());
    await seedBook(t.admin, "tiga", address);
    const before = reader.reads;
    await get();
    await get();
    expect(reader.reads - before).toBe(1);
  });

  it("limits how often one address may ask", async () => {
    const ip = "198.51.100.7";
    for (let i = 0; i < PUBLIC_POOLS_PER_MINUTE; i += 1) {
      expect((await get(ip)).status).toBe(200);
    }
    const refused = await get(ip);
    expect(refused.status).toBe(429);
    expect(await refused.json()).toEqual({ error: "RATE_LIMITED" });
    expect((await get("198.51.100.8")).status).toBe(200);
  });
});
