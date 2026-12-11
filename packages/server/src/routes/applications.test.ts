import { and, eq } from "drizzle-orm";
import { keccak256, stringToBytes } from "viem";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loanIdOf } from "../chain/ids";
import { decryptJson, sha256Hex } from "../crypto";
import {
  applications,
  auditLog,
  chainCommitments,
  consents,
  koperasi,
  koperasiMembers,
  relayerJobs,
} from "../db/schema";
import {
  type SeededKoperasi,
  seedBorrowerMember,
  seedKoperasi,
  seedPool,
  type TestApp,
  testApp,
  testConfig,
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
const REF = /^[A-Za-z0-9_-]{8,64}$/;
const PNG = new Uint8Array(1024).fill(0);
PNG.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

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

const loan = (koperasiId: string, over: Record<string, unknown> = {}) => ({
  koperasiId,
  amount: 2_000_000,
  tenorMonths: 3,
  purpose: "stok barang",
  ...over,
});

async function verifyKyc(did: string, koperasiId: string): Promise<void> {
  const form = new FormData();
  form.set("ktp", new File([PNG], "a.png", { type: "image/png" }));
  form.set("selfie", new File([PNG], "b.png", { type: "image/png" }));
  form.set("fixtureId", "warung_qris_lancar");
  form.set("koperasiId", koperasiId);
  const response = await t.callForm(did, "POST", "/kyc", form);
  if (response.status !== 201) throw new Error("kyc seed failed");
}

async function grantBoth(did: string, koperasiId: string): Promise<void> {
  for (const body of [cashflow, credit]) {
    const response = await t.call(did, "POST", "/consents", {
      ...body,
      koperasiId,
    });
    if (response.status !== 201) throw new Error("consent seed failed");
  }
}

/** A koperasi whose member `did` is ready to apply. */
async function ready(did = WARUNG, slug = "alpha"): Promise<SeededKoperasi> {
  const seeded = await seedKoperasi(t, slug);
  await seedPool(t, seeded.koperasiId);
  await seedBorrowerMember(t, seeded.koperasiId, seeded.managerDid, did);
  await verifyKyc(did, seeded.koperasiId);
  await grantBoth(did, seeded.koperasiId);
  return seeded;
}

async function apply(
  did: string | null,
  koperasiId: string,
  over: Record<string, unknown> = {},
): Promise<Response> {
  return t.call(did, "POST", "/applications", loan(koperasiId, over));
}

describe("POST /applications", () => {
  it("creates a submitted application with a random ref and audits it", async () => {
    const { koperasiId } = await ready();
    const response = await apply(WARUNG, koperasiId);
    expect(response.status).toBe(201);
    const body = (await response.json()) as {
      id: string;
      applicationRef: string;
      status: string;
      applicationDate: string;
    };
    expect(body.applicationRef).toMatch(REF);
    expect(body.status).toBe("submitted");
    // The test clock is frozen at 2026-11-21T00:00:00Z.
    expect(body.applicationDate).toBe("2026-11-21");

    const [row] = await t.db
      .select()
      .from(applications)
      .where(eq(applications.id, body.id));
    expect(row).toMatchObject({
      koperasiId,
      amount: 2_000_000,
      tenorMonths: 3,
      purpose: "stok barang",
      status: "submitted",
    });

    const entries = await t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "application.submitted"));
    expect(entries).toHaveLength(1);
    expect(entries[0]?.objectId).toBe(body.id);
    expect(entries[0]?.meta).toEqual({ applicationId: body.id, koperasiId });
  });

  it("is 409 POOL_NOT_READY while the koperasi has no pool, and writes nothing", async () => {
    const seeded = await seedKoperasi(t, "alpha");
    await seedBorrowerMember(t, seeded.koperasiId, seeded.managerDid, WARUNG);
    await verifyKyc(WARUNG, seeded.koperasiId);
    await grantBoth(WARUNG, seeded.koperasiId);
    const response = await apply(WARUNG, seeded.koperasiId);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "POOL_NOT_READY" });
    expect(await t.db.select().from(applications)).toHaveLength(0);
    expect(await t.db.select().from(chainCommitments)).toHaveLength(0);
    expect(await t.db.select().from(relayerJobs)).toHaveLength(0);
  });

  it("stores two salted commitments and queues the pool's submit call with them", async () => {
    const { koperasiId } = await ready();
    const response = await apply(WARUNG, koperasiId);
    const created = (await response.json()) as {
      id: string;
      applicationRef: string;
    };

    const commitments = await t.db
      .select()
      .from(chainCommitments)
      .where(eq(chainCommitments.applicationId, created.id));
    expect(commitments.map((c) => c.kind).sort()).toEqual([
      "application",
      "consent",
    ]);
    const byKind = Object.fromEntries(commitments.map((c) => [c.kind, c]));
    for (const row of commitments) {
      expect(row.commitment).toMatch(/^0x[0-9a-f]{64}$/);
      expect(row.saltEnc).toMatch(/^v1:/);
      // Salted: the commitment is not the plain hash of what it covers.
      expect(row.commitment).not.toBe(row.preimageHash);
      expect(decryptJson<string>(testConfig.columnKey, row.saltEnc)).toMatch(
        /^0x[0-9a-f]{64}$/,
      );
    }
    expect(byKind.application?.preimageHash).toBe(
      keccak256(
        stringToBytes(
          JSON.stringify({
            amount: 2_000_000,
            applicationId: created.id,
            purposeHash: sha256Hex("stok barang"),
            tenorMonths: 3,
          }),
        ),
      ),
    );

    const [job] = await t.db
      .select()
      .from(relayerJobs)
      .where(eq(relayerJobs.applicationId, created.id));
    expect(job).toMatchObject({
      kind: "submit",
      idempotencyKey: `submit:${created.id}`,
      sender: "relayer",
      abiRef: "koperasiPool",
      functionName: "submit",
      status: "queued",
      args: [
        loanIdOf(created.applicationRef),
        byKind.application?.commitment,
        byKind.consent?.commitment,
      ],
    });
    const [koperasiRow] = await t.db.select().from(koperasi);
    expect(job?.toAddress.toLowerCase()).toBe(
      koperasiRow?.poolAddress?.toLowerCase(),
    );
  });

  it("gives each application a different ref", async () => {
    const { koperasiId } = await ready();
    const a = (await (await apply(WARUNG, koperasiId)).json()) as {
      applicationRef: string;
    };
    const b = (await (await apply(WARUNG, koperasiId)).json()) as {
      applicationRef: string;
    };
    expect(a.applicationRef).not.toBe(b.applicationRef);
  });

  it("requires authentication", async () => {
    const { koperasiId } = await ready();
    expect((await apply(null, koperasiId)).status).toBe(401);
  });

  it("answers 404 while the membership is pending", async () => {
    const seeded = await seedKoperasi(t, "alpha");
    await t.call(WARUNG, "POST", "/memberships", {
      koperasiId: seeded.koperasiId,
      businessProfile: {
        businessName: "Warung Contoh",
        businessType: "grocery",
        address: "Jl. Uji No. 1",
      },
    });
    const response = await apply(WARUNG, seeded.koperasiId);
    expect(response.status).toBe(404);
  });

  it("answers 409 EKYC_REQUIRED without a verified eKYC", async () => {
    const seeded = await seedKoperasi(t, "alpha");
    await seedBorrowerMember(t, seeded.koperasiId, seeded.managerDid, WARUNG);
    await grantBoth(WARUNG, seeded.koperasiId);
    const response = await apply(WARUNG, seeded.koperasiId);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "EKYC_REQUIRED" });
  });

  it("checks eKYC before consents", async () => {
    const seeded = await seedKoperasi(t, "alpha");
    await seedBorrowerMember(t, seeded.koperasiId, seeded.managerDid, WARUNG);
    const response = await apply(WARUNG, seeded.koperasiId);
    expect(await response.json()).toEqual({ error: "EKYC_REQUIRED" });
  });

  it("answers 409 CONSENT_REQUIRED when a consent is missing", async () => {
    const seeded = await seedKoperasi(t, "alpha");
    await seedBorrowerMember(t, seeded.koperasiId, seeded.managerDid, WARUNG);
    await verifyKyc(WARUNG, seeded.koperasiId);
    await t.call(WARUNG, "POST", "/consents", {
      ...cashflow,
      koperasiId: seeded.koperasiId,
    });
    const response = await apply(WARUNG, seeded.koperasiId);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "CONSENT_REQUIRED" });
  });

  it("answers 409 CONSENT_REQUIRED when a consent is revoked", async () => {
    const { koperasiId } = await ready();
    const [row] = await t.db.select({ id: consents.id }).from(consents);
    if (!row) throw new Error("no consent");
    await t.call(WARUNG, "DELETE", `/consents/${row.id}`);
    const response = await apply(WARUNG, koperasiId);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "CONSENT_REQUIRED" });
  });

  it.each([
    ["2 months", { tenorMonths: 2 }],
    ["37 months", { tenorMonths: 37 }],
    ["1.5 months", { tenorMonths: 1.5 }],
    ["the old tenorWeeks field", { tenorMonths: undefined, tenorWeeks: 4 }],
    ["both months and days", { tenorDays: 90 }],
    ["neither months nor days", { tenorMonths: undefined }],
    [
      "days that are not whole months for micro",
      { tenorMonths: undefined, tenorDays: 100 },
    ],
    ["89 days for micro", { tenorMonths: undefined, tenorDays: 89 }],
    ["1081 days for micro", { tenorMonths: undefined, tenorDays: 1_081 }],
    ["months for the small segment", { segment: "small" }],
    ["amount 0", { amount: 0 }],
    ["amount 1.5", { amount: 1.5 }],
    ["negative amount", { amount: -5 }],
    ["amount above the cap", { amount: 1_000_000_001 }],
    ["empty purpose", { purpose: "" }],
    ["long purpose", { purpose: "x".repeat(201) }],
    ["string amount", { amount: "100" }],
  ])("rejects %s with 400", async (_name, over) => {
    const { koperasiId } = await ready();
    const response = await apply(WARUNG, koperasiId, over);
    expect(response.status).toBe(400);
  });

  it("rejects a missing or malformed koperasiId with 400", async () => {
    await ready();
    const missing = await t.call(WARUNG, "POST", "/applications", {
      amount: 1000,
      tenorMonths: 3,
      purpose: "x",
    });
    expect(missing.status).toBe(400);
    const bad = await apply(WARUNG, "not-a-uuid");
    expect(bad.status).toBe(400);
  });

  it("rejects an oversized body with 413", async () => {
    const { koperasiId } = await ready();
    const response = await apply(WARUNG, koperasiId, {
      purpose: "x".repeat(70 * 1024),
    });
    expect(response.status).toBe(413);
  });

  it("allows 30 per minute per user and answers the 31st with 429", async () => {
    const { koperasiId } = await ready();
    for (let i = 0; i < 30; i++) {
      expect((await apply(WARUNG, koperasiId)).status).toBe(201);
    }
    const limited = await apply(WARUNG, koperasiId);
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: "RATE_LIMITED" });
  });

  it("limits each user on their own", async () => {
    const { koperasiId } = await ready();
    for (let i = 0; i < 31; i++) await apply(WARUNG, koperasiId);
    const second = await seedKoperasi(t, "beta");
    await seedPool(t, second.koperasiId);
    await seedBorrowerMember(t, second.koperasiId, second.managerDid, OTHER);
    await verifyKyc(OTHER, second.koperasiId);
    await grantBoth(OTHER, second.koperasiId);
    expect((await apply(OTHER, second.koperasiId)).status).toBe(201);
  });
});

describe("POST /applications terms", () => {
  it.each([3, 25, 36])("accepts %s months and stores them", async (months) => {
    const { koperasiId } = await ready();
    const response = await apply(WARUNG, koperasiId, { tenorMonths: months });
    expect(response.status).toBe(201);
    const { id } = (await response.json()) as { id: string };
    const [row] = await t.db
      .select()
      .from(applications)
      .where(eq(applications.id, id));
    expect(row).toMatchObject({ tenorMonths: months, tenorDays: null });
  });

  it("takes a micro term in days when it is whole months", async () => {
    const { koperasiId } = await ready();
    const response = await apply(WARUNG, koperasiId, {
      tenorMonths: undefined,
      tenorDays: 360,
    });
    expect(response.status).toBe(201);
    const { id } = (await response.json()) as { id: string };
    const [row] = await t.db
      .select()
      .from(applications)
      .where(eq(applications.id, id));
    expect(row).toMatchObject({ tenorMonths: 12, tenorDays: 360 });
  });

  it("keeps the days of a small-segment invoice term and floors its months at 3", async () => {
    const { koperasiId } = await ready();
    const response = await apply(WARUNG, koperasiId, {
      segment: "small",
      tenorMonths: undefined,
      tenorDays: 45,
    });
    expect(response.status).toBe(201);
    const { id } = (await response.json()) as { id: string };
    const [row] = await t.db
      .select()
      .from(applications)
      .where(eq(applications.id, id));
    expect(row).toMatchObject({
      segment: "small",
      tenorMonths: 3,
      tenorDays: 45,
    });
  });
});

describe("GET /applications/:id", () => {
  async function created(did = WARUNG): Promise<{
    id: string;
    koperasi: SeededKoperasi;
  }> {
    const koperasi = await ready(did);
    const response = await apply(did, koperasi.koperasiId);
    const { id } = (await response.json()) as { id: string };
    return { id, koperasi };
  }

  it("shows the application to its owner", async () => {
    const { id, koperasi } = await created();
    const response = await t.call(WARUNG, "GET", `/applications/${id}`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      id,
      applicationRef: expect.stringMatching(REF),
      koperasiId: koperasi.koperasiId,
      amount: 2_000_000,
      tenorMonths: 3,
      segment: "micro",
      tenorDays: null,
      purpose: "stok barang",
      applicationDate: "2026-11-21",
      status: "submitted",
    });
  });

  it("shows the application to an officer of its koperasi", async () => {
    const { id, koperasi } = await created();
    const response = await t.call(
      koperasi.officerDid,
      "GET",
      `/applications/${id}`,
    );
    expect(response.status).toBe(200);
  });

  it("answers 404 to another borrower", async () => {
    const { id } = await created();
    const other = await seedKoperasi(t, "beta");
    await seedBorrowerMember(t, other.koperasiId, other.managerDid, OTHER);
    expect((await t.call(OTHER, "GET", `/applications/${id}`)).status).toBe(
      404,
    );
  });

  it("answers 404 to an officer of another koperasi", async () => {
    const { id } = await created();
    const other = await seedKoperasi(t, "beta");
    const response = await t.call(
      other.officerDid,
      "GET",
      `/applications/${id}`,
    );
    expect(response.status).toBe(404);
  });

  it("shows the application to a manager of its koperasi", async () => {
    const { id, koperasi } = await created();
    const response = await t.call(
      koperasi.managerDid,
      "GET",
      `/applications/${id}`,
    );
    expect(response.status).toBe(200);
  });

  it("answers 404 to a manager of another koperasi, to a supervisor and to a malformed id", async () => {
    const { id, koperasi } = await created();
    const other = await seedKoperasi(t, "beta");
    for (const did of [other.managerDid, koperasi.supervisorDid]) {
      expect((await t.call(did, "GET", `/applications/${id}`)).status).toBe(
        404,
      );
    }
    expect((await t.call(WARUNG, "GET", "/applications/nope")).status).toBe(
      404,
    );
  });
});

describe("GET /applications", () => {
  it("lists only the officer's own koperasi, newest first", async () => {
    const alpha = await ready(WARUNG, "alpha");
    const beta = await ready(OTHER, "beta");
    const first = (await (await apply(WARUNG, alpha.koperasiId)).json()) as {
      id: string;
    };
    const second = (await (await apply(WARUNG, alpha.koperasiId)).json()) as {
      id: string;
    };
    await apply(OTHER, beta.koperasiId);

    const response = await t.call(
      alpha.officerDid,
      "GET",
      `/applications?koperasiId=${alpha.koperasiId}`,
    );
    expect(response.status).toBe(200);
    const rows = (await response.json()) as {
      id: string;
      koperasiId: string;
    }[];
    expect(rows.map((r) => r.id)).toEqual([second.id, first.id]);
    expect(rows.every((r) => r.koperasiId === alpha.koperasiId)).toBe(true);
  });

  it("is open to a manager and closed to the borrower and other koperasi staff", async () => {
    const alpha = await ready(WARUNG, "alpha");
    const beta = await seedKoperasi(t, "beta");
    const url = `/applications?koperasiId=${alpha.koperasiId}`;
    expect((await t.call(alpha.managerDid, "GET", url)).status).toBe(200);
    expect((await t.call(WARUNG, "GET", url)).status).toBe(404);
    expect((await t.call(beta.officerDid, "GET", url)).status).toBe(404);
    expect(
      (await t.call(alpha.officerDid, "GET", "/applications?koperasiId=x"))
        .status,
    ).toBe(404);
  });

  it("caps the list at 100", async () => {
    const alpha = await ready(WARUNG, "alpha");
    const [borrower] = await t.db.query.borrowers.findMany();
    if (!borrower) throw new Error("no borrower");
    await t.db.insert(applications).values(
      Array.from({ length: 105 }, (_, i) => ({
        borrowerId: borrower.id,
        koperasiId: alpha.koperasiId,
        applicationRef: `bulk-ref-${String(i).padStart(4, "0")}`,
        amount: 1000,
        tenorMonths: 3,
        purpose: "bulk",
        applicationDate: "2026-11-01",
        status: "submitted",
      })),
    );
    const response = await t.call(
      alpha.officerDid,
      "GET",
      `/applications?koperasiId=${alpha.koperasiId}`,
    );
    expect(((await response.json()) as unknown[]).length).toBe(100);
  });

  it("lists the caller's own applications without koperasiId", async () => {
    const alpha = await ready(WARUNG, "alpha");
    const beta = await ready(OTHER, "beta");
    const mine = (await (await apply(WARUNG, alpha.koperasiId)).json()) as {
      id: string;
    };
    await apply(OTHER, beta.koperasiId);
    const response = await t.call(WARUNG, "GET", "/applications");
    expect(response.status).toBe(200);
    const rows = (await response.json()) as { id: string }[];
    expect(rows.map((r) => r.id)).toEqual([mine.id]);
  });

  it("requires authentication", async () => {
    expect((await t.call(null, "GET", "/applications")).status).toBe(401);
  });
});

describe("application access boundaries", () => {
  /** Put the staff member back to a pending membership. */
  async function makePending(did: string, koperasiId: string): Promise<void> {
    const userId = await t.userId(did);
    await t.db
      .update(koperasiMembers)
      .set({ status: "pending" })
      .where(
        and(
          eq(koperasiMembers.userId, userId),
          eq(koperasiMembers.koperasiId, koperasiId),
        ),
      );
  }

  async function created(): Promise<{ id: string; koperasi: SeededKoperasi }> {
    const koperasi = await ready();
    const response = await apply(WARUNG, koperasi.koperasiId);
    const { id } = (await response.json()) as { id: string };
    return { id, koperasi };
  }

  it("answers 404 to a supervisor on the list and on the application", async () => {
    const { id, koperasi } = await created();
    const list = await t.call(
      koperasi.supervisorDid,
      "GET",
      `/applications?koperasiId=${koperasi.koperasiId}`,
    );
    expect(list.status).toBe(404);
    const one = await t.call(
      koperasi.supervisorDid,
      "GET",
      `/applications/${id}`,
    );
    expect(one.status).toBe(404);
  });

  it("answers 404 to a pending officer on the list and on the application", async () => {
    const { id, koperasi } = await created();
    await makePending(koperasi.officerDid, koperasi.koperasiId);
    const list = await t.call(
      koperasi.officerDid,
      "GET",
      `/applications?koperasiId=${koperasi.koperasiId}`,
    );
    expect(list.status).toBe(404);
    const one = await t.call(koperasi.officerDid, "GET", `/applications/${id}`);
    expect(one.status).toBe(404);
  });

  it("answers 404 to a pending manager on the list and on the application", async () => {
    const { id, koperasi } = await created();
    await makePending(koperasi.managerDid, koperasi.koperasiId);
    const list = await t.call(
      koperasi.managerDid,
      "GET",
      `/applications?koperasiId=${koperasi.koperasiId}`,
    );
    expect(list.status).toBe(404);
    const one = await t.call(koperasi.managerDid, "GET", `/applications/${id}`);
    expect(one.status).toBe(404);
  });

  it("keeps a borrower of two koperasi apart for staff, and joins them for the borrower", async () => {
    const alpha = await ready(WARUNG, "alpha");
    const beta = await ready(WARUNG, "beta");
    const inAlpha = (await (await apply(WARUNG, alpha.koperasiId)).json()) as {
      id: string;
    };
    const inBeta = (await (await apply(WARUNG, beta.koperasiId)).json()) as {
      id: string;
    };

    const idsOf = async (did: string, path: string): Promise<string[]> => {
      const response = await t.call(did, "GET", path);
      expect(response.status).toBe(200);
      return ((await response.json()) as { id: string }[]).map((r) => r.id);
    };
    expect(
      await idsOf(
        alpha.officerDid,
        `/applications?koperasiId=${alpha.koperasiId}`,
      ),
    ).toEqual([inAlpha.id]);
    expect(
      await idsOf(
        beta.officerDid,
        `/applications?koperasiId=${beta.koperasiId}`,
      ),
    ).toEqual([inBeta.id]);
    expect((await idsOf(WARUNG, "/applications")).sort()).toEqual(
      [inAlpha.id, inBeta.id].sort(),
    );

    // Each officer is blocked from the other koperasi's application.
    expect(
      (await t.call(alpha.officerDid, "GET", `/applications/${inBeta.id}`))
        .status,
    ).toBe(404);
    expect(
      (await t.call(beta.officerDid, "GET", `/applications/${inAlpha.id}`))
        .status,
    ).toBe(404);
  });
});
