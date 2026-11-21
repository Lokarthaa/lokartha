import {
  canonicalJson,
  fromUnits,
  generatePersona,
  type IcsResult,
  PERSONA_APPLICATION_DATE,
  type PersonaData,
  type PersonaId,
  type SourceKind,
  toUnits,
  weeklyInstallmentUnits,
} from "@lokartha/shared";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { encryptJson, sha256Hex } from "../crypto";
import {
  applications,
  auditLog,
  borrowers,
  consents,
  creditReviews,
  creditScores,
  idebReports,
  koperasiMembers,
} from "../db/schema";
import { withIcsRole } from "../db/with-ics-role";
import {
  type SeededKoperasi,
  seedBorrowerMember,
  seedKoperasi,
  type TestApp,
  testApp,
  testConfig,
} from "../test/app";
import { TEST_NOW_MS } from "../test/auth";
import { errorChain } from "../test/db";
import { DEV_WITNESSES, signProof } from "../test/proofs";

let t: TestApp;
beforeAll(async () => {
  t = await testApp({ devWitnesses: DEV_WITNESSES });
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
});

const WARUNG = "did:privy:warung";
const HEX_64 = /^[0-9a-f]{64}$/;
const REASON = "Pemohon lunas sebagian dan koperasi menjamin pinjaman.";
const AMOUNT = 2_000_000;
const TENOR_WEEKS = 8;

const consentBody = (
  kind: "cashflow_scoring" | "credit_history_review",
  sources: string[],
) => ({
  kind,
  textVersion: "2026-11-v1",
  scope: {
    sources,
    periodDays: 90,
    purpose: `${kind} for a loan application`,
    retentionDays: 365,
  },
});

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
function png(): File {
  const bytes = new Uint8Array(1024);
  bytes.set(PNG);
  return new File([bytes], "a.png", { type: "image/png" });
}

interface Enrolled {
  did: string;
  persona: PersonaData;
  borrower: typeof borrowers.$inferSelect;
  application: typeof applications.$inferSelect;
  koperasi: SeededKoperasi;
}

/** An active borrower with eKYC, both consents and a submitted application. */
async function enroll(
  koperasi: SeededKoperasi,
  did: string,
  personaId: PersonaId,
): Promise<Enrolled> {
  await seedBorrowerMember(t, koperasi.koperasiId, koperasi.managerDid, did);
  for (const body of [
    consentBody("cashflow_scoring", ["bank", "qris"]),
    consentBody("credit_history_review", ["ideb"]),
  ]) {
    const response = await t.call(did, "POST", "/consents", {
      ...body,
      koperasiId: koperasi.koperasiId,
    });
    if (response.status !== 201) throw new Error("consent seed failed");
  }
  const form = new FormData();
  form.set("ktp", png());
  form.set("selfie", png());
  form.set("fixtureId", personaId);
  form.set("koperasiId", koperasi.koperasiId);
  const kyc = await t.callForm(did, "POST", "/kyc", form);
  if (![200, 201].includes(kyc.status)) throw new Error("kyc seed failed");

  const userId = await t.userId(did);
  const [borrower] = await t.db
    .select()
    .from(borrowers)
    .where(
      and(
        eq(borrowers.userId, userId),
        eq(borrowers.koperasiId, koperasi.koperasiId),
      ),
    );
  if (!borrower) throw new Error("no borrower");
  const [application] = await t.db
    .insert(applications)
    .values({
      borrowerId: borrower.id,
      koperasiId: koperasi.koperasiId,
      applicationRef: `app-ref-${Math.random().toString(36).slice(2, 12)}`,
      amount: AMOUNT,
      tenorWeeks: TENOR_WEEKS,
      purpose: "stok barang",
      applicationDate: PERSONA_APPLICATION_DATE,
      status: "submitted",
    })
    .returning();
  if (!application) throw new Error("no application");
  return {
    did,
    persona: generatePersona(personaId),
    borrower,
    application,
    koperasi,
  };
}

async function prove(enrolled: Enrolled, kind: SourceKind): Promise<void> {
  const proof = await signProof(enrolled.persona, kind, {
    applicationRef: enrolled.application.applicationRef,
    applicantRef: enrolled.borrower.applicantRef,
  });
  const response = await t.call(
    enrolled.did,
    "POST",
    `/applications/${enrolled.application.id}/proofs`,
    { proof },
  );
  if (response.status !== 201) throw new Error(`proof seed failed: ${kind}`);
}

/** Proofs, features and a score; an iDeb proof too unless `ideb` is false. */
async function scored(enrolled: Enrolled, ideb = true): Promise<IcsResult> {
  const { persona } = enrolled;
  await prove(enrolled, "bank");
  if (persona.qris) await prove(enrolled, "qris");
  if (persona.payroll) await prove(enrolled, "payroll");
  if (ideb) await prove(enrolled, "ideb");
  const base = `/applications/${enrolled.application.id}`;
  const extracted = await t.call(enrolled.did, "POST", `${base}/features`);
  if (extracted.status !== 201) throw new Error("features seed failed");
  const response = await t.call(enrolled.did, "POST", `${base}/scores`);
  if (response.status !== 201) throw new Error("score seed failed");
  return (await response.json()) as IcsResult;
}

async function uploadIdeb(enrolled: Enrolled, report: unknown): Promise<void> {
  const form = new FormData();
  form.set(
    "file",
    new File([JSON.stringify(report)], "ideb.json", {
      type: "application/json",
    }),
  );
  const response = await t.callForm(
    enrolled.did,
    "POST",
    `/applications/${enrolled.application.id}/ideb-upload`,
    form,
  );
  if (response.status !== 201) throw new Error("ideb upload seed failed");
}

const path = (enrolled: Enrolled): string =>
  `/applications/${enrolled.application.id}/credit-review`;
const read = (enrolled: Enrolled, did: string | null) =>
  t.call(did, "GET", path(enrolled));
const sign = (enrolled: Enrolled, did: string | null, body: unknown) =>
  t.call(did, "POST", path(enrolled), body);

interface ReviewBody {
  ideb: {
    verified: boolean;
    source: string;
    createdAt: string;
    facilities: { collectibility: number; outstanding: number }[];
  }[];
  observations: Record<string, unknown>[];
  dsr: {
    dsrBps: number;
    limitBps: number;
    existingMonthly: number;
    newMonthly: number;
    incomeMonthly: number;
  };
  flags: string[];
}

async function reviewOf(
  enrolled: Enrolled,
  did: string = enrolled.koperasi.officerDid,
): Promise<ReviewBody> {
  const response = await read(enrolled, did);
  expect(response.status).toBe(200);
  return (await response.json()) as ReviewBody;
}

async function errorOf(response: Response): Promise<string> {
  return ((await response.json()) as { error: string }).error;
}

const weeklyRupiah = (aprBps: number): number =>
  fromUnits(weeklyInstallmentUnits(toUnits(AMOUNT), aprBps, TENOR_WEEKS));
const monthlyRupiah = (weekly: number): number => Math.ceil((weekly * 52) / 12);

async function setScore(
  enrolled: Enrolled,
  patch: (result: IcsResult) => IcsResult,
): Promise<void> {
  const [row] = await t.db
    .select()
    .from(creditScores)
    .where(eq(creditScores.applicationId, enrolled.application.id));
  if (!row) throw new Error("no score");
  // A fixture: the app role may no longer update a stored score.
  await t.admin
    .update(creditScores)
    .set({ result: patch(row.result as IcsResult) })
    .where(eq(creditScores.id, row.id));
}

describe("GET /applications/:id/credit-review", () => {
  it("shows the collectibility 3 facility and its flag for warung_kol3_arus_kas_bagus", async () => {
    const enrolled = await enroll(
      await seedKoperasi(t, "alpha"),
      WARUNG,
      "warung_kol3_arus_kas_bagus",
    );
    const score = await scored(enrolled);
    const review = await reviewOf(enrolled);

    expect(review.ideb).toHaveLength(1);
    expect(review.ideb[0]).toMatchObject({ verified: true, source: "proof" });
    expect(review.ideb[0]?.facilities).toEqual(
      enrolled.persona.ideb.facilities,
    );
    expect(review.ideb[0]?.facilities[0]?.collectibility).toBe(3);
    expect(review.flags).toContain("COLLECTIBILITY_3_PLUS_ACTIVE");
    expect(review.dsr).toMatchObject({
      limitBps: 3500,
      incomeMonthly: score.confidenceBand.lower,
      existingMonthly: Math.ceil(6_500_000 / 12),
      newMonthly: monthlyRupiah(weeklyRupiah(1800)),
    });
    expect(Array.isArray(review.observations)).toBe(true);
  });

  it("writes one credit_review.viewed audit row per call", async () => {
    const enrolled = await enroll(
      await seedKoperasi(t, "alpha"),
      WARUNG,
      "warung_kol3_arus_kas_bagus",
    );
    await scored(enrolled);
    await reviewOf(enrolled);
    await reviewOf(enrolled);
    const rows = await t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "credit_review.viewed"));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      actorUserId: await t.userId(enrolled.koperasi.officerDid),
      meta: { applicationId: enrolled.application.id },
    });
  });

  it("answers 404 to the borrower, to an officer of another koperasi and to a stranger", async () => {
    const seeded = await seedKoperasi(t, "alpha");
    const other = await seedKoperasi(t, "beta");
    const enrolled = await enroll(seeded, WARUNG, "warung_kol3_arus_kas_bagus");
    await scored(enrolled);
    for (const did of [WARUNG, other.officerDid, seeded.managerDid]) {
      const response = await read(enrolled, did);
      expect(response.status, did).toBe(404);
      expect(await errorOf(response)).toBe("NOT_FOUND");
    }
    expect((await read(enrolled, null)).status).toBe(401);
    expect(
      (
        await t.call(
          seeded.officerDid,
          "GET",
          "/applications/not-a-uuid/credit-review",
        )
      ).status,
    ).toBe(404);
    expect(
      await t.db
        .select()
        .from(auditLog)
        .where(eq(auditLog.action, "credit_review.viewed")),
    ).toHaveLength(0);
  });

  it("answers 409 SCORE_REQUIRED before the application is scored", async () => {
    const enrolled = await enroll(
      await seedKoperasi(t, "alpha"),
      WARUNG,
      "warung_kol3_arus_kas_bagus",
    );
    const response = await read(enrolled, enrolled.koperasi.officerDid);
    expect(response.status).toBe(409);
    expect(await errorOf(response)).toBe("SCORE_REQUIRED");
  });

  it.each(["cashflow_scoring", "credit_history_review"] as const)(
    "answers 409 CONSENT_REQUIRED once %s is revoked",
    async (kind) => {
      const enrolled = await enroll(
        await seedKoperasi(t, "alpha"),
        WARUNG,
        "warung_kol3_arus_kas_bagus",
      );
      await scored(enrolled);
      await t.db
        .update(consents)
        .set({ revokedAt: new Date(TEST_NOW_MS) })
        .where(
          and(
            eq(consents.borrowerId, enrolled.borrower.id),
            eq(consents.kind, kind),
          ),
        );
      for (const response of [
        await read(enrolled, enrolled.koperasi.officerDid),
        await sign(enrolled, enrolled.koperasi.officerDid, {
          note: "Catatan",
          overrideReason: REASON,
        }),
      ]) {
        expect(response.status).toBe(409);
        expect(await errorOf(response)).toBe("CONSENT_REQUIRED");
      }
      expect(
        await t.db
          .select()
          .from(auditLog)
          .where(eq(auditLog.action, "credit_review.viewed")),
      ).toHaveLength(0);
      expect(await t.db.select().from(creditReviews)).toHaveLength(0);
    },
  );

  describe("iDeb selection", () => {
    it("flags NO_IDEB and has no existing facilities without any report", async () => {
      const enrolled = await enroll(
        await seedKoperasi(t, "alpha"),
        WARUNG,
        "warung_qris_lancar",
      );
      await scored(enrolled, false);
      const review = await reviewOf(enrolled);
      expect(review.ideb).toEqual([]);
      expect(review.flags).toEqual(["NO_IDEB"]);
      expect(review.dsr.existingMonthly).toBe(0);
    });

    it("uses an upload when nothing is verified, and flags UNVERIFIED_IDEB", async () => {
      const enrolled = await enroll(
        await seedKoperasi(t, "alpha"),
        WARUNG,
        "warung_qris_lancar",
      );
      await scored(enrolled, false);
      await uploadIdeb(enrolled, {
        facilities: [
          {
            lender: "KREDIT UNGGAH TIRUAN",
            type: "kredit_modal_kerja",
            outstanding: 1_200_000,
            collectibility: 1,
            daysPastDue: 0,
          },
        ],
      });
      const review = await reviewOf(enrolled);
      expect(review.ideb[0]).toMatchObject({
        verified: false,
        source: "upload",
      });
      expect(review.flags).toEqual(["UNVERIFIED_IDEB"]);
      expect(review.dsr.existingMonthly).toBe(100_000);
    });

    it("prefers the newest verified report over a newer upload; lists newest first", async () => {
      const enrolled = await enroll(
        await seedKoperasi(t, "alpha"),
        WARUNG,
        "warung_kol3_arus_kas_bagus",
      );
      await scored(enrolled);
      await uploadIdeb(enrolled, { facilities: [] });
      const review = await reviewOf(enrolled);
      expect(review.ideb.map((r) => [r.verified, r.source])).toEqual([
        [false, "upload"],
        [true, "proof"],
      ]);
      const [newest, older] = review.ideb.map((r) => r.createdAt);
      expect(newest && older && newest > older).toBe(true);
      expect(review.flags).toContain("COLLECTIBILITY_3_PLUS_ACTIVE");
      expect(review.flags).not.toContain("UNVERIFIED_IDEB");
    });
  });

  describe("iDeb list cap", () => {
    /** `count` unverified uploads, all newer than anything stored so far. */
    async function pileOfUploads(
      enrolled: Enrolled,
      count: number,
    ): Promise<void> {
      await t.db.insert(idebReports).values(
        Array.from({ length: count }, (_, i) => ({
          applicationId: enrolled.application.id,
          sourceProofId: null,
          verified: false,
          reportEnc: encryptJson(testConfig.columnKey, { facilities: [] }),
          createdAt: new Date(TEST_NOW_MS + (i + 1) * 1000),
        })),
      );
    }

    it("lists the 20 newest reports", async () => {
      const enrolled = await enroll(
        await seedKoperasi(t, "alpha"),
        WARUNG,
        "warung_qris_lancar",
      );
      await scored(enrolled, false);
      await pileOfUploads(enrolled, 25);
      const review = await reviewOf(enrolled);
      expect(review.ideb).toHaveLength(20);
      const times = review.ideb.map((r) => r.createdAt);
      expect(times).toEqual([...times].sort().reverse());
      expect(review.flags).toEqual(["UNVERIFIED_IDEB"]);
    });

    it("keeps the verified report in the list when newer uploads pile up", async () => {
      const enrolled = await enroll(
        await seedKoperasi(t, "alpha"),
        WARUNG,
        "warung_kol3_arus_kas_bagus",
      );
      await scored(enrolled);
      await pileOfUploads(enrolled, 25);
      const review = await reviewOf(enrolled);
      expect(review.ideb).toHaveLength(20);
      expect(review.ideb.filter((r) => r.verified)).toHaveLength(1);
      expect(review.flags).toContain("COLLECTIBILITY_3_PLUS_ACTIVE");
      expect(review.flags).not.toContain("UNVERIFIED_IDEB");
    });
  });

  describe("DSR inputs", () => {
    it.each([
      ["A", 1800],
      ["B", 2100],
      ["C", 2400],
    ] as const)(
      "uses the lower income band and the grade %s APR",
      async (grade, apr) => {
        const enrolled = await enroll(
          await seedKoperasi(t, "alpha"),
          WARUNG,
          "warung_qris_lancar",
        );
        await scored(enrolled, false);
        await setScore(enrolled, (r) => ({
          ...r,
          grade,
          confidenceBand: { ...r.confidenceBand, lower: 8_000_000 },
        }));
        const review = await reviewOf(enrolled);
        const newMonthly = monthlyRupiah(weeklyRupiah(apr));
        expect(review.dsr).toMatchObject({
          incomeMonthly: 8_000_000,
          newMonthly,
        });
        expect(review.dsr.dsrBps).toBe(
          Math.ceil((newMonthly * 10_000) / 8_000_000),
        );
      },
    );

    it("has no new installment for grade D and says so", async () => {
      const enrolled = await enroll(
        await seedKoperasi(t, "alpha"),
        WARUNG,
        "warung_qris_lancar",
      );
      await scored(enrolled, false);
      await setScore(enrolled, (r) => ({ ...r, grade: "D" }));
      const review = await reviewOf(enrolled);
      expect(review.dsr.newMonthly).toBe(0);
      expect(review.flags).toContain("GRADE_D");
    });

    it("counts the loan debits seen in the bank statement", async () => {
      const enrolled = await enroll(
        await seedKoperasi(t, "alpha"),
        WARUNG,
        "warung_pinjol_tersembunyi",
      );
      await scored(enrolled, false);
      const review = await reviewOf(enrolled);
      const debits = review.observations
        .filter((o) => o.direction === "out")
        .reduce((sum, o) => sum + Number(o.amount), 0);
      expect(debits).toBeGreaterThan(0);
      for (const observation of review.observations) {
        expect(Object.keys(observation).sort()).toEqual([
          "amount",
          "counterpartyName",
          "date",
          "description",
          "direction",
        ]);
      }
      expect(review.dsr.existingMonthly).toBe(Math.ceil((debits * 30) / 91));
    });
  });
});

describe("POST /applications/:id/credit-review", () => {
  async function flagged(): Promise<Enrolled> {
    const enrolled = await enroll(
      await seedKoperasi(t, "alpha"),
      WARUNG,
      "warung_kol3_arus_kas_bagus",
    );
    await scored(enrolled);
    return enrolled;
  }

  it("needs an override reason while a blocking flag is raised", async () => {
    const enrolled = await flagged();
    const response = await sign(enrolled, enrolled.koperasi.officerDid, {
      note: "Kolektibilitas 3 di iDeb.",
    });
    expect(response.status).toBe(422);
    expect(await errorOf(response)).toBe("OVERRIDE_REASON_REQUIRED");
    expect(await t.db.select().from(creditReviews)).toHaveLength(0);
  });

  it.each([
    ["no iDeb at all", false],
    ["only an unverified upload", true],
  ])(
    "needs an override reason with %s, even for a clean applicant",
    async (_name, upload) => {
      const enrolled = await enroll(
        await seedKoperasi(t, "alpha"),
        WARUNG,
        "warung_kol3_arus_kas_bagus",
      );
      await scored(enrolled, false);
      if (upload) await uploadIdeb(enrolled, { facilities: [] });
      const review = await reviewOf(enrolled);
      expect(review.flags).toEqual([upload ? "UNVERIFIED_IDEB" : "NO_IDEB"]);

      const bare = await sign(enrolled, enrolled.koperasi.officerDid, {
        note: "Tanpa laporan iDeb terverifikasi.",
      });
      expect(bare.status).toBe(422);
      expect(await errorOf(bare)).toBe("OVERRIDE_REASON_REQUIRED");
      expect(await t.db.select().from(creditReviews)).toHaveLength(0);

      const signed = await sign(enrolled, enrolled.koperasi.officerDid, {
        note: "Tanpa laporan iDeb terverifikasi.",
        overrideReason: REASON,
      });
      expect(signed.status).toBe(201);
    },
  );

  it("stores the signed note and answers 201 with a 64-hex signature hash", async () => {
    const enrolled = await flagged();
    const response = await sign(enrolled, enrolled.koperasi.officerDid, {
      note: "Kolektibilitas 3 di iDeb.",
      overrideReason: REASON,
    });
    expect(response.status).toBe(201);
    const body = (await response.json()) as {
      id: string;
      signatureHash: string;
    };
    expect(body.signatureHash).toMatch(HEX_64);

    const [row] = await t.db.select().from(creditReviews);
    const officerUserId = await t.userId(enrolled.koperasi.officerDid);
    const review = await reviewOf(enrolled);
    expect(row).toMatchObject({
      id: body.id,
      applicationId: enrolled.application.id,
      officerUserId,
      dsrBps: review.dsr.dsrBps,
      flags: review.flags,
      signatureHash: body.signatureHash,
    });
    expect(row?.note).toBe("Kolektibilitas 3 di iDeb.");
    expect(row?.overrideReason).toBe(REASON);
    expect(row?.signedAt.getTime()).toBe(TEST_NOW_MS);
    expect(body.signatureHash).toBe(
      sha256Hex(
        canonicalJson({
          applicationId: enrolled.application.id,
          officerUserId,
          dsrBps: review.dsr.dsrBps,
          flags: review.flags,
          note: "Kolektibilitas 3 di iDeb.",
          overrideReason: REASON,
          signedAt: new Date(TEST_NOW_MS).toISOString(),
        }),
      ),
    );
    // The stored row alone is enough to verify the signature.
    expect(
      sha256Hex(
        canonicalJson({
          applicationId: row?.applicationId,
          officerUserId: row?.officerUserId,
          dsrBps: row?.dsrBps,
          flags: row?.flags,
          note: row?.note,
          overrideReason: row?.overrideReason,
          signedAt: row?.signedAt.toISOString(),
        }),
      ),
    ).toBe(row?.signatureHash);
    const [entry] = await t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "credit_review.signed"));
    expect(entry).toMatchObject({
      actorUserId: officerUserId,
      meta: { applicationId: enrolled.application.id, reviewId: body.id },
    });
  });

  it("signs without an override reason when no blocking flag is raised", async () => {
    const enrolled = await enroll(
      await seedKoperasi(t, "alpha"),
      WARUNG,
      "warung_qris_lancar",
    );
    await scored(enrolled);
    const response = await sign(enrolled, enrolled.koperasi.officerDid, {
      note: "Arus kas sehat, tanpa tunggakan.",
    });
    expect(response.status).toBe(201);
    const [row] = await t.db.select().from(creditReviews);
    expect(row?.note).toBe("Arus kas sehat, tanpa tunggakan.");
    expect(row?.overrideReason).toBeNull();
    expect(row?.flags).toEqual([]);
  });

  it.each([
    ["an empty note", { note: "", overrideReason: REASON }],
    ["a note over 2000 characters", { note: "x".repeat(2001) }],
    [
      "an override reason under 20 characters",
      { note: "ok", overrideReason: "terlalu pendek" },
    ],
    ["an unknown field", { note: "ok", extra: true }],
  ])("rejects %s with 400", async (_name, body) => {
    const enrolled = await flagged();
    const response = await sign(enrolled, enrolled.koperasi.officerDid, body);
    expect(response.status).toBe(400);
    expect(await t.db.select().from(creditReviews)).toHaveLength(0);
  });

  it("answers 404 to the borrower and to an officer of another koperasi", async () => {
    const enrolled = await flagged();
    const other = await seedKoperasi(t, "beta");
    for (const did of [WARUNG, other.officerDid]) {
      const response = await sign(enrolled, did, {
        note: "ok",
        overrideReason: REASON,
      });
      expect(response.status, did).toBe(404);
    }
    expect(await t.db.select().from(creditReviews)).toHaveLength(0);
  });

  it("answers 404 to an officer reviewing their own application", async () => {
    const enrolled = await flagged();
    await t.db.insert(koperasiMembers).values({
      userId: enrolled.borrower.userId,
      koperasiId: enrolled.koperasi.koperasiId,
      role: "koperasi_officer",
      status: "active",
    });
    expect((await read(enrolled, WARUNG)).status).toBe(404);
    const response = await sign(enrolled, WARUNG, {
      note: "ok",
      overrideReason: REASON,
    });
    expect(response.status).toBe(404);
    expect(await t.db.select().from(creditReviews)).toHaveLength(0);
    expect(
      await t.db
        .select()
        .from(auditLog)
        .where(eq(auditLog.action, "credit_review.viewed")),
    ).toHaveLength(0);
    // The koperasi's other officer is unaffected.
    expect((await read(enrolled, enrolled.koperasi.officerDid)).status).toBe(
      200,
    );
  });

  it("answers 409 SCORE_REQUIRED before scoring", async () => {
    const enrolled = await enroll(
      await seedKoperasi(t, "alpha"),
      WARUNG,
      "warung_kol3_arus_kas_bagus",
    );
    const response = await sign(enrolled, enrolled.koperasi.officerDid, {
      note: "ok",
      overrideReason: REASON,
    });
    expect(response.status).toBe(409);
    expect(await errorOf(response)).toBe("SCORE_REQUIRED");
  });

  it("F-10: the ICS role still cannot read credit_reviews once a review is stored", async () => {
    const enrolled = await flagged();
    const response = await sign(enrolled, enrolled.koperasi.officerDid, {
      note: "ok",
      overrideReason: REASON,
    });
    expect(response.status).toBe(201);
    expect(await t.db.select().from(creditReviews)).toHaveLength(1);
    await expect(
      withIcsRole(t.db, (tx) => tx.execute(sql`select * from credit_reviews`)),
    ).rejects.toSatisfy((error) => /permission denied/.test(errorChain(error)));
  });
});
