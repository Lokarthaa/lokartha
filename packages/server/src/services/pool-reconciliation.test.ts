import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { koperasi, poolReconciliations } from "../db/schema";
import { errorChain, type TestDb, testDb } from "../test/db";
import { fakeReader, poolAddressOf, seedBook, snapshot } from "../test/pools";
import { poolBooks } from "./pool-books";
import {
  comparePool,
  RECONCILE_MIN_INTERVAL_MS,
  reconcilePools,
  reconcilePoolsIfDue,
} from "./pool-reconciliation";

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

const NOW = Date.UTC(2026, 11, 6, 3, 0);
const A = poolAddressOf("1");
const B = poolAddressOf("2");

/** The seeded book, in token units (1 rupiah = 100 units). */
const CASH = 915_000_000n;
const OUT = 200_000_000n;
const book = { cash: 9_150_000, outstandingPrincipal: 2_000_000 };
const agreeing = snapshot({
  tokenBalance: CASH,
  idleCash: CASH,
  outstandingPrincipal: OUT,
  poolValue: CASH + OUT,
});

describe("the database book of a koperasi", () => {
  it("adds up capital, loans and repayments", async () => {
    const seeded = await seedBook(t.admin, "satu", A);
    const books = await poolBooks(t.db);
    expect(books.get(seeded.koperasiId)).toEqual({
      cash: 9_150_000,
      outstandingPrincipal: 2_000_000,
      disbursedPrincipal: 4_000_000,
      repaidAmount: 2_018_000,
      loans: { awaitingFunding: 0, active: 1, repaid: 0, defaulted: 0 },
    });
  });

  it("is all zero for a koperasi with nothing booked", async () => {
    const [row] = await t.admin
      .insert(koperasi)
      .values({ name: "Koperasi kosong", slug: "kosong" })
      .returning();
    const books = await poolBooks(t.db);
    expect(books.get(row?.id as string)).toEqual({
      cash: 0,
      outstandingPrincipal: 0,
      disbursedPrincipal: 0,
      repaidAmount: 0,
      loans: { awaitingFunding: 0, active: 0, repaid: 0, defaulted: 0 },
    });
  });
});

describe("comparing a pool with its book", () => {
  it("matches when cash, principal and the pool's own counters agree", () => {
    const result = comparePool(agreeing, book);
    expect(result.status).toBe("matched");
    expect(result.reason).toBeNull();
    expect(result.checks.map((c) => [c.key, c.differenceUnits])).toEqual([
      ["cash", "0"],
      ["outstanding", "0"],
      ["escrow_internal", "0"],
    ]);
  });

  it("reports a signed difference, chain minus book", () => {
    const result = comparePool(
      snapshot({ ...agreeing, tokenBalance: CASH - 50n, idleCash: CASH - 50n }),
      book,
    );
    expect(result.status).toBe("mismatched");
    expect(result.reason).toBe("book_differs");
    expect(result.checks[0]).toEqual({
      key: "cash",
      actualUnits: String(CASH - 50n),
      expectedUnits: String(CASH),
      differenceUnits: "-50",
      matched: false,
    });
  });

  it("names a pool that holds nothing while the book does", () => {
    const result = comparePool(snapshot(), book);
    expect(result.status).toBe("mismatched");
    expect(result.reason).toBe("pool_empty_on_chain");
    expect(result.checks[0]?.differenceUnits).toBe(String(-CASH));
  });

  it("puts a token balance the pool's counters cannot explain first", () => {
    const result = comparePool(
      snapshot({ ...agreeing, tokenBalance: CASH + 100n }),
      book,
    );
    expect(result.reason).toBe("escrow_internal_differs");
    expect(result.checks[2]).toMatchObject({
      key: "escrow_internal",
      differenceUnits: "100",
      matched: false,
    });
  });

  it("counts money reserved for a withdrawal as still held", () => {
    const result = comparePool(
      snapshot({
        ...agreeing,
        idleCash: CASH - 500n,
        pendingWithdrawals: 500n,
      }),
      book,
    );
    expect(result.status).toBe("matched");
  });
});

describe("a reconciliation run", () => {
  it("records one result per pool, including pools it cannot read", async () => {
    const a = await seedBook(t.admin, "satu", A);
    const b = await seedBook(t.admin, "dua", B);
    await seedBook(t.admin, "tanpa-pool", null);

    const summary = await reconcilePools(
      t.db,
      fakeReader(new Map([[A, agreeing]])),
      NOW,
    );

    expect(summary).toEqual({ matched: 1, mismatched: 0, unavailable: 1 });
    const rows = await t.admin.select().from(poolReconciliations);
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.koperasiId === a.koperasiId)).toMatchObject({
      poolAddress: A,
      status: "matched",
      reason: null,
      blockNumber: "100",
      checkedAt: new Date(NOW),
    });
    expect(rows.find((r) => r.koperasiId === b.koperasiId)).toMatchObject({
      status: "unavailable",
      reason: "chain_unreachable",
      blockNumber: null,
      checks: [],
    });
  });

  it("runs again only after the minimum interval", async () => {
    await seedBook(t.admin, "satu", A);
    const reader = fakeReader(new Map([[A, agreeing]]));
    expect(await reconcilePoolsIfDue(t.db, reader, NOW)).not.toBeNull();
    expect(
      await reconcilePoolsIfDue(
        t.db,
        reader,
        NOW + RECONCILE_MIN_INTERVAL_MS - 1,
      ),
    ).toBeNull();
    expect(
      await reconcilePoolsIfDue(t.db, reader, NOW + RECONCILE_MIN_INTERVAL_MS),
    ).not.toBeNull();
    expect(await t.admin.select().from(poolReconciliations)).toHaveLength(2);
  });

  it("does nothing without a pool", async () => {
    const reader = fakeReader(new Map());
    expect(await reconcilePools(t.db, reader, NOW)).toEqual({
      matched: 0,
      mismatched: 0,
      unavailable: 0,
    });
    expect(reader.reads).toBe(0);
  });

  it("keeps its records: the app login cannot rewrite or delete them", async () => {
    await seedBook(t.admin, "satu", A);
    await reconcilePools(t.db, fakeReader(new Map()), NOW);
    for (const attempt of [
      () => t.db.update(poolReconciliations).set({ status: "matched" }),
      () =>
        t.db
          .delete(poolReconciliations)
          .where(eq(poolReconciliations.status, "unavailable")),
    ]) {
      const message = await attempt().then(() => "allowed", errorChain);
      expect(message).toMatch(/permission denied/);
    }
  });
});
