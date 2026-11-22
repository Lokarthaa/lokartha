import { and, asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { saltedCommitment } from "../chain/ids";
import { decryptJson, sha256Hex } from "../crypto";
import { borrowers, chainCommitments, consents } from "../db/schema";
import { testConfig } from "../test/app";
import { type TestDb, testDb } from "../test/db";
import { seedApplication } from "../test/seed";
import {
  applicationPreimage,
  commit,
  commitmentOf,
  consentPreimage,
} from "./commitments";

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

describe("commit", () => {
  it("stores a salted commitment whose salt is encrypted and recomputes it", async () => {
    const { applicationId } = await seedApplication(t.db);
    const preimage = { applicationId, amount: 1 };
    const commitment = await commit(
      t.db,
      testConfig,
      applicationId,
      "application",
      preimage,
    );
    const [row] = await t.db.select().from(chainCommitments);
    expect(row).toMatchObject({
      applicationId,
      kind: "application",
      commitment,
    });
    expect(row?.saltEnc).toMatch(/^v1:/);
    const salt = decryptJson<`0x${string}`>(
      testConfig.columnKey,
      row?.saltEnc ?? "",
    );
    expect(saltedCommitment(salt, preimage)).toBe(commitment);
    expect(await commitmentOf(t.db, applicationId, "application")).toBe(
      commitment,
    );
    expect(await commitmentOf(t.db, applicationId, "consent")).toBeUndefined();
  });

  it("uses a new salt every time, so equal preimages give different commitments", async () => {
    const a = await seedApplication(t.db);
    const b = await seedApplication(t.db);
    const first = await commit(t.db, testConfig, a.applicationId, "feature", {
      same: true,
    });
    const second = await commit(t.db, testConfig, b.applicationId, "feature", {
      same: true,
    });
    expect(first).not.toBe(second);
  });

  it("returns the stored commitment for the same preimage, and refuses another", async () => {
    const { applicationId } = await seedApplication(t.db);
    const first = await commit(t.db, testConfig, applicationId, "terms", {
      n: 1,
    });
    expect(
      await commit(t.db, testConfig, applicationId, "terms", { n: 1 }),
    ).toBe(first);
    await expect(
      commit(t.db, testConfig, applicationId, "terms", { n: 2 }),
    ).rejects.toThrow(/another preimage/);
    expect(await t.db.select().from(chainCommitments)).toHaveLength(1);
  });

  it("writes a new version of a feature or decision commitment when the preimage differs", async () => {
    const { applicationId } = await seedApplication(t.db);
    for (const kind of ["feature", "decision"] as const) {
      const first = await commit(t.db, testConfig, applicationId, kind, {
        n: 1,
      });
      // The same preimage is the same commitment, not a new version.
      expect(
        await commit(t.db, testConfig, applicationId, kind, { n: 1 }),
      ).toBe(first);
      const second = await commit(t.db, testConfig, applicationId, kind, {
        n: 2,
      });
      expect(second).not.toBe(first);
      expect(await commitmentOf(t.db, applicationId, kind)).toBe(second);
      // Back to the older preimage: a third version, never a rewrite.
      const third = await commit(t.db, testConfig, applicationId, kind, {
        n: 1,
      });
      expect(third).not.toBe(first);
      expect(await commitmentOf(t.db, applicationId, kind)).toBe(third);
      const rows = await t.db
        .select({ version: chainCommitments.version })
        .from(chainCommitments)
        .where(
          and(
            eq(chainCommitments.applicationId, applicationId),
            eq(chainCommitments.kind, kind),
          ),
        )
        .orderBy(asc(chainCommitments.version));
      expect(rows.map((row) => row.version)).toEqual([1, 2, 3]);
    }
  });

  it("keeps application, consent and terms commitments write-once", async () => {
    const { applicationId } = await seedApplication(t.db);
    for (const kind of ["application", "consent", "terms"] as const) {
      await commit(t.db, testConfig, applicationId, kind, { n: 1 });
      await expect(
        commit(t.db, testConfig, applicationId, kind, { n: 2 }),
      ).rejects.toThrow(/another preimage/);
    }
    expect(await t.db.select().from(chainCommitments)).toHaveLength(3);
  });

  it("allows one commitment per kind, application and version, and only the known kinds", async () => {
    const { applicationId } = await seedApplication(t.db);
    for (const kind of [
      "application",
      "consent",
      "feature",
      "decision",
      "terms",
    ] as const) {
      await commit(t.db, testConfig, applicationId, kind, { kind });
    }
    expect(await t.db.select().from(chainCommitments)).toHaveLength(5);
    await expect(
      t.admin
        .update(chainCommitments)
        .set({ kind: "other" })
        .where(eq(chainCommitments.applicationId, applicationId)),
    ).rejects.toThrow();
  });
});

describe("preimages", () => {
  it("hashes the purpose instead of keeping it", () => {
    const preimage = applicationPreimage({
      id: "a",
      amount: 5,
      tenorWeeks: 8,
      purpose: "stok barang",
    });
    expect(preimage).toEqual({
      applicationId: "a",
      amount: 5,
      tenorWeeks: 8,
      purposeHash: sha256Hex("stok barang"),
    });
    expect(JSON.stringify(preimage)).not.toContain("stok barang");
  });

  it("lists the active consents ordered by kind, without the revoked one", async () => {
    const { userId } = await seedApplication(t.db);
    const [borrower] = await t.db
      .select({ id: borrowers.id })
      .from(borrowers)
      .where(eq(borrowers.userId, userId));
    const scope = { sources: ["bank"], periodDays: 90 };
    const [credit, cashflow] = await t.db
      .insert(consents)
      .values([
        {
          borrowerId: borrower?.id ?? "",
          kind: "credit_history_review",
          textVersion: "v2",
          scope,
        },
        {
          borrowerId: borrower?.id ?? "",
          kind: "cashflow_scoring",
          textVersion: "v1",
          scope,
        },
        {
          borrowerId: borrower?.id ?? "",
          kind: "cashflow_scoring",
          textVersion: "v0",
          scope,
          revokedAt: new Date(),
        },
      ])
      .returning({ id: consents.id });
    expect(await consentPreimage(t.db, borrower?.id ?? "")).toEqual({
      consents: [
        { id: cashflow?.id, kind: "cashflow_scoring", textVersion: "v1" },
        { id: credit?.id, kind: "credit_history_review", textVersion: "v2" },
      ],
    });
  });

  it("refuses to describe an application with one of the two consents missing", async () => {
    const { userId } = await seedApplication(t.db);
    const [borrower] = await t.db
      .select({ id: borrowers.id })
      .from(borrowers)
      .where(eq(borrowers.userId, userId));
    await t.db.insert(consents).values({
      borrowerId: borrower?.id ?? "",
      kind: "cashflow_scoring",
      textVersion: "v1",
      scope: {},
    });
    await expect(
      consentPreimage(t.db, borrower?.id ?? ""),
    ).rejects.toMatchObject({ status: 409, code: "CONSENT_REQUIRED" });
  });
});
