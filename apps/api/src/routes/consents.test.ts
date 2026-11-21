import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { auditLog, borrowers, consents } from "../db/schema";
import { activeConsents } from "../services/consents";
import {
  seedBorrowerMember,
  seedKoperasi,
  type TestApp,
  testApp,
} from "../test/app";

let t: TestApp;
beforeAll(async () => {
  t = await testApp();
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
});

const WARUNG = "did:privy:warung";
const OTHER = "did:privy:other";

const cashflow = {
  kind: "cashflow_scoring",
  textVersion: "2026-11-v1",
  scope: {
    sources: ["bank", "qris"],
    periodDays: 90,
    purpose: "Cashflow scoring for a loan application",
    retentionDays: 365,
  },
};
const credit = {
  kind: "credit_history_review",
  textVersion: "2026-11-v1",
  scope: {
    sources: ["ideb"],
    periodDays: 90,
    purpose: "Credit history review for a loan application",
    retentionDays: 365,
  },
};

async function seedMember(did = WARUNG, slug = "alpha"): Promise<string> {
  const seeded = await seedKoperasi(t, slug);
  await seedBorrowerMember(t, seeded.koperasiId, seeded.managerDid, did);
  return seeded.koperasiId;
}

async function borrowerIdOf(did: string): Promise<string> {
  const userId = await t.userId(did);
  const [row] = await t.db
    .select({ id: borrowers.id })
    .from(borrowers)
    .where(eq(borrowers.userId, userId));
  if (!row) throw new Error("no borrower");
  return row.id;
}

async function grant(did: string | null, body: unknown): Promise<Response> {
  return t.call(did, "POST", "/consents", body);
}

describe("POST /consents", () => {
  it("grants each kind with 201 and audits it", async () => {
    await seedMember();
    for (const body of [cashflow, credit]) {
      const response = await grant(WARUNG, body);
      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({
        kind: body.kind,
        textVersion: body.textVersion,
        scope: body.scope,
        revokedAt: null,
      });
    }
    const entries = await t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "consent.granted"));
    expect(entries).toHaveLength(2);
    expect(entries[0]?.meta).toMatchObject({
      borrowerId: await borrowerIdOf(WARUNG),
    });
  });

  it("rejects an unknown kind with 400", async () => {
    await seedMember();
    expect(
      (await grant(WARUNG, { ...cashflow, kind: "marketing" })).status,
    ).toBe(400);
  });

  it("rejects a malformed scope with 400", async () => {
    await seedMember();
    const bad = [
      { ...cashflow.scope, periodDays: 30 },
      { ...cashflow.scope, retentionDays: 0 },
      { ...cashflow.scope, retentionDays: 3651 },
      { ...cashflow.scope, retentionDays: 1.5 },
      { ...cashflow.scope, sources: ["bank", "ideb"] },
      { ...cashflow.scope, sources: ["telegram"] },
      { ...cashflow.scope, sources: ["bank", "bank"] },
      { ...cashflow.scope, purpose: undefined },
    ];
    for (const scope of bad) {
      expect((await grant(WARUNG, { ...cashflow, scope })).status).toBe(400);
    }
    const badCredit = [
      { ...credit.scope, sources: ["ideb", "bank"] },
      { ...credit.scope, sources: ["bank"] },
      { ...credit.scope, sources: [] },
    ];
    for (const scope of badCredit) {
      expect((await grant(WARUNG, { ...credit, scope })).status).toBe(400);
    }
    expect(await t.db.select().from(consents)).toHaveLength(0);
  });

  it("returns 409 CONSENT_ACTIVE for a kind that is already active", async () => {
    await seedMember();
    expect((await grant(WARUNG, cashflow)).status).toBe(201);
    const again = await grant(WARUNG, cashflow);
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: "CONSENT_ACTIVE" });
    expect(await t.db.select().from(consents)).toHaveLength(1);
  });

  it("allows granting again after a revoke", async () => {
    await seedMember();
    const { id } = (await (await grant(WARUNG, cashflow)).json()) as {
      id: string;
    };
    await t.call(WARUNG, "DELETE", `/consents/${id}`);
    expect((await grant(WARUNG, cashflow)).status).toBe(201);
  });

  it("returns 404 without an active borrower membership", async () => {
    expect((await grant(WARUNG, cashflow)).status).toBe(404);
  });

  it("requires a token", async () => {
    expect((await grant(null, cashflow)).status).toBe(401);
  });
});

describe("GET /consents", () => {
  it("lists both consents of the caller and none of another borrower", async () => {
    await seedMember();
    await grant(WARUNG, cashflow);
    await grant(WARUNG, credit);
    const { koperasiId, managerDid } = await seedKoperasi(t, "beta");
    await seedBorrowerMember(t, koperasiId, managerDid, OTHER);
    await grant(OTHER, cashflow);

    const response = await t.call(WARUNG, "GET", "/consents");
    expect(response.status).toBe(200);
    const list = (await response.json()) as { kind: string }[];
    expect(list.map((c) => c.kind).sort()).toEqual([
      "cashflow_scoring",
      "credit_history_review",
    ]);
  });
});

describe("DELETE /consents/:id", () => {
  it("sets revoked_at, audits it and drops the kind from activeConsents", async () => {
    await seedMember();
    await grant(WARUNG, cashflow);
    const { id } = (await (await grant(WARUNG, credit)).json()) as {
      id: string;
    };
    const borrowerId = await borrowerIdOf(WARUNG);
    expect(await activeConsents(t.db, borrowerId)).toEqual(
      new Set(["cashflow_scoring", "credit_history_review"]),
    );

    const response = await t.call(WARUNG, "DELETE", `/consents/${id}`);
    expect(response.status).toBe(200);
    const [row] = await t.db.select().from(consents).where(eq(consents.id, id));
    expect(row?.revokedAt).toBeInstanceOf(Date);
    expect(await activeConsents(t.db, borrowerId)).toEqual(
      new Set(["cashflow_scoring"]),
    );
    const entries = await t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "consent.revoked"));
    expect(entries).toHaveLength(1);
  });

  it("returns 404 for another borrower's consent and leaves it active", async () => {
    await seedMember();
    const { id } = (await (await grant(WARUNG, cashflow)).json()) as {
      id: string;
    };
    const { koperasiId, managerDid } = await seedKoperasi(t, "beta");
    await seedBorrowerMember(t, koperasiId, managerDid, OTHER);

    const response = await t.call(OTHER, "DELETE", `/consents/${id}`);
    expect(response.status).toBe(404);
    const [row] = await t.db.select().from(consents).where(eq(consents.id, id));
    expect(row?.revokedAt).toBeNull();
  });

  it("returns 404 for a malformed or unknown id", async () => {
    await seedMember();
    expect((await t.call(WARUNG, "DELETE", "/consents/nope")).status).toBe(404);
    expect(
      (
        await t.call(
          WARUNG,
          "DELETE",
          "/consents/00000000-0000-4000-8000-000000000000",
        )
      ).status,
    ).toBe(404);
  });

  it("is a no-op, with no second audit row, on an already revoked consent", async () => {
    await seedMember();
    const { id } = (await (await grant(WARUNG, cashflow)).json()) as {
      id: string;
    };
    await t.call(WARUNG, "DELETE", `/consents/${id}`);
    const again = await t.call(WARUNG, "DELETE", `/consents/${id}`);
    expect(again.status).toBe(200);
    const entries = await t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "consent.revoked"));
    expect(entries).toHaveLength(1);
  });
});
