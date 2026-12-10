import type { ZkFetchKind } from "@lokartha/shared";
import {
  type DevProof,
  generatePersona,
  PERSONA_APPLICATION_DATE,
  type PersonaData,
  type SourceKind,
  signDevProof,
} from "@lokartha/shared";
import { and, eq } from "drizzle-orm";
import { getAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { fixedClock } from "../clock";
import { decryptJson, hmacHex } from "../crypto";
import {
  accountFingerprints,
  applications,
  auditLog,
  borrowers,
  consents,
  idebReports,
  sourceData,
  sourceProofs,
} from "../db/schema";
import { ApiError } from "../errors";
import type { ZkFetcher } from "../integrations/reclaim";
import { intakeProof } from "../services/proof-intake";
import {
  type SeededKoperasi,
  seedBorrowerMember,
  seedKoperasi,
  seedPool,
  type TestApp,
  testApp,
  testConfig,
} from "../test/app";
import { TEST_NOW_MS, TEST_NOW_S } from "../test/auth";
import {
  DEV_KEYS,
  DEV_WITNESSES,
  PROOF_URLS,
  type ProofBinding,
  type ProofOptions,
  REAL_RECLAIM_ATTESTOR,
  REAL_RECLAIM_BINDING,
  REAL_RECLAIM_TIMESTAMP_S,
  RECLAIM_ATTESTOR_KEY,
  RECLAIM_CONFIG,
  RECLAIM_ORIGIN,
  realReclaimProof,
  signProof,
  signReclaimProof,
  signZkFetchProof,
} from "../test/proofs";
import { seedProof } from "../test/seed";

/** What the fake zkFetch answers; each test of the link route sets it. */
let linkProof: (
  kind: ZkFetchKind,
  url: URL,
  binding: ProofBinding,
) => Promise<unknown> = () => Promise.reject(new Error("not set"));
const fakeZkFetch: ZkFetcher = {
  prove: (kind, url, binding) => linkProof(kind, url, binding),
};

let t: TestApp;
beforeAll(async () => {
  t = await testApp(
    { devWitnesses: DEV_WITNESSES, reclaim: RECLAIM_CONFIG },
    TEST_NOW_MS,
    undefined,
    { zkFetch: fakeZkFetch },
  );
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
});

const WARUNG = "did:privy:warung";
const OTHER = "did:privy:other";
const HEX_64 = /^[0-9a-f]{64}$/;
const FIVE_MB = 5 * 1024 * 1024;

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

type BorrowerRow = typeof borrowers.$inferSelect;
type ApplicationRow = typeof applications.$inferSelect;

interface Enrolled {
  did: string;
  borrower: BorrowerRow;
  application: ApplicationRow;
}

/** An active borrower with both consents and a submitted application. */
async function enroll(
  koperasi: SeededKoperasi,
  did: string,
  applicationDate: string = PERSONA_APPLICATION_DATE,
): Promise<Enrolled> {
  await seedBorrowerMember(t, koperasi.koperasiId, koperasi.managerDid, did);
  for (const body of [cashflow, credit]) {
    const response = await t.call(did, "POST", "/consents", {
      ...body,
      koperasiId: koperasi.koperasiId,
    });
    if (response.status !== 201) throw new Error("consent seed failed");
  }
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
      applicationRef: `app-ref-${did.length}-${Math.random().toString(36).slice(2, 10)}`,
      amount: 2_000_000,
      tenorMonths: 3,
      purpose: "stok barang",
      applicationDate,
      status: "submitted",
    })
    .returning();
  if (!application) throw new Error("no application");
  return { did, borrower, application };
}

async function warung(applicationDate?: string): Promise<Enrolled> {
  return enroll(await seedKoperasi(t, "alpha"), WARUNG, applicationDate);
}

/** A dev proof of `persona`'s `kind` data, bound to `enrolled` unless told otherwise. */
function makeProof(
  persona: PersonaData,
  kind: SourceKind,
  enrolled: Enrolled,
  opts: ProofOptions & { binding?: ProofBinding } = {},
): Promise<DevProof> {
  return signProof(
    persona,
    kind,
    opts.binding ?? {
      applicationRef: enrolled.application.applicationRef,
      applicantRef: enrolled.borrower.applicantRef,
    },
    opts,
  );
}

function submit(
  enrolled: Enrolled,
  proof: unknown,
  month?: string,
): Promise<Response> {
  return t.call(
    enrolled.did,
    "POST",
    `/applications/${enrolled.application.id}/proofs`,
    month === undefined ? { proof } : { proof, month },
  );
}

async function errorOf(response: Response): Promise<string> {
  return ((await response.json()) as { error: string }).error;
}

/** The persona's bank statement cut down to one calendar month. */
function monthOf(
  persona: PersonaData,
  month: string,
): PersonaData["statement"] {
  const [year, number] = month.split("-").map(Number);
  const lastDay = new Date(Date.UTC(year ?? 0, number ?? 0, 0)).getUTCDate();
  return {
    ...persona.statement,
    periodStart: `${month}-01`,
    periodEnd: `${month}-${String(lastDay).padStart(2, "0")}`,
    transactions: persona.statement.transactions.filter((tx) =>
      tx.date.startsWith(`${month}-`),
    ),
  };
}

async function revoke(
  enrolled: Enrolled,
  kind: "cashflow_scoring" | "credit_history_review",
): Promise<void> {
  await t.db
    .update(consents)
    .set({ revokedAt: new Date(TEST_NOW_MS) })
    .where(
      and(
        eq(consents.borrowerId, enrolled.borrower.id),
        eq(consents.kind, kind),
      ),
    );
}

const lancar = generatePersona("warung_qris_lancar");
const bergaji = generatePersona("pekerja_informal_bergaji");

describe("POST /applications/:id/proofs, accepted proofs", () => {
  it("stores a bank proof encrypted and audits it without data", async () => {
    const enrolled = await warung();
    const proof = await makeProof(lancar, "bank", enrolled);
    const response = await submit(enrolled, proof);
    expect(response.status).toBe(201);
    const body = (await response.json()) as {
      id: string;
      kind: string;
      month: string | null;
    };
    expect(body).toEqual({ id: expect.any(String), kind: "bank", month: null });

    const [proofRow] = await t.db.select().from(sourceProofs);
    expect(proofRow).toMatchObject({
      id: body.id,
      applicationId: enrolled.application.id,
      kind: "bank",
      month: null,
      claimIdentifier: proof.identifier,
      witness: DEV_WITNESSES.bank,
    });
    expect(proofRow?.proofTimestamp.getTime()).toBe((TEST_NOW_S - 60) * 1000);

    const rows = await t.db.select().from(sourceData);
    expect(rows).toHaveLength(1);
    const blob = rows[0]?.payloadEnc ?? "";
    expect(blob.startsWith("v1:")).toBe(true);
    expect(blob).not.toContain(lancar.statement.accountHolderName);
    expect(decryptJson(testConfig.columnKey, blob)).toEqual(lancar.statement);
    expect(await t.db.select().from(idebReports)).toHaveLength(0);

    const entries = await t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "proof.accepted"));
    expect(entries).toHaveLength(1);
    expect(entries[0]?.meta).toEqual({
      applicationId: enrolled.application.id,
      kind: "bank",
      month: null,
      claimIdentifier: proof.identifier,
    });
    const logged = JSON.stringify(entries[0]);
    expect(logged).not.toContain(lancar.statement.accountHolderName);
    expect(logged).not.toContain(lancar.statement.accountFingerprint);
    expect(logged).not.toContain(enrolled.borrower.applicantRef);
  });

  it("stores qris and payroll proofs in source_data", async () => {
    const enrolled = await warung();
    if (!lancar.qris || !bergaji.payroll) throw new Error("persona data");
    const qris = await submit(
      enrolled,
      await makeProof(lancar, "qris", enrolled),
    );
    expect(qris.status).toBe(201);
    expect(await qris.json()).toMatchObject({ kind: "qris", month: null });
    const payroll = await submit(
      enrolled,
      await makeProof(bergaji, "payroll", enrolled),
    );
    expect(payroll.status).toBe(201);
    expect(await payroll.json()).toMatchObject({ kind: "payroll" });

    const stored = (await t.db.select().from(sourceData)).map((row) =>
      decryptJson(testConfig.columnKey, row.payloadEnc),
    );
    expect(stored).toHaveLength(2);
    expect(stored).toContainEqual(lancar.qris);
    expect(stored).toContainEqual(bergaji.payroll);
  });

  it("stores an iDeb proof in ideb_reports and never in source_data", async () => {
    const enrolled = await warung();
    const kol3 = generatePersona("warung_kol3_arus_kas_bagus");
    const response = await submit(
      enrolled,
      await makeProof(kol3, "ideb", enrolled),
    );
    expect(response.status).toBe(201);
    const body = (await response.json()) as { id: string; kind: string };
    expect(body.kind).toBe("ideb");

    expect(await t.db.select().from(sourceData)).toHaveLength(0);
    const [report] = await t.db.select().from(idebReports);
    expect(report).toMatchObject({
      applicationId: enrolled.application.id,
      sourceProofId: body.id,
      verified: true,
    });
    expect(report?.reportEnc.startsWith("v1:")).toBe(true);
    expect(report?.reportEnc).not.toContain("KREDIT SIGAP");
    expect(decryptJson(testConfig.columnKey, report?.reportEnc ?? "")).toEqual(
      kol3.ideb,
    );
    const [audit] = await t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "proof.accepted"));
    expect(audit?.meta).toMatchObject({ kind: "ideb", month: null });
    expect(JSON.stringify(audit)).not.toContain("KREDIT SIGAP");
  });

  it("accepts a per-month bank proof for one of the four prior months", async () => {
    const enrolled = await warung();
    const statement = monthOf(lancar, "2026-10");
    const proof = await makeProof(lancar, "bank", enrolled, {
      month: "2026-10",
      payload: statement,
    });
    const response = await submit(enrolled, proof, "2026-10");
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({
      kind: "bank",
      month: "2026-10",
    });
    const [row] = await t.db.select().from(sourceProofs);
    expect(row?.month).toBe("2026-10");
    const [audit] = await t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "proof.accepted"));
    expect(audit?.meta).toMatchObject({ month: "2026-10" });
  });

  it("derives the nullifier from the claim identifier alone", async () => {
    const enrolled = await warung();
    const proof = await makeProof(lancar, "bank", enrolled);
    expect((await submit(enrolled, proof)).status).toBe(201);
    const [row] = await t.db.select().from(sourceProofs);
    const key = testConfig.nullifierKey;
    expect(row?.nullifier).toMatch(HEX_64);
    expect(row?.nullifier).toBe(hmacHex(key, proof.identifier));
    expect(row?.nullifier).not.toBe(
      hmacHex(key, lancar.statement.accountFingerprint),
    );
    expect(row?.nullifier).not.toBe(
      hmacHex(key, lancar.statement.accountHolderName),
    );
    expect(row?.nullifier).not.toBe(
      hmacHex(key, enrolled.borrower.applicantRef),
    );
  });
});

describe("POST /applications/:id/proofs, rejected proofs", () => {
  it("answers 409 PROOF_REUSED for the same proof twice and keeps one row", async () => {
    const enrolled = await warung();
    const proof = await makeProof(lancar, "bank", enrolled);
    expect((await submit(enrolled, proof)).status).toBe(201);
    const again = await submit(enrolled, proof);
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: "PROOF_REUSED" });
    expect(await t.db.select().from(sourceProofs)).toHaveLength(1);
    expect(await t.db.select().from(sourceData)).toHaveLength(1);
  });

  it("answers 409 PROOF_REUSED when only the nullifier collides", async () => {
    const enrolled = await warung();
    const proof = await makeProof(lancar, "bank", enrolled);
    await seedProof(
      t.db,
      enrolled.application.id,
      "0xsome-other-claim",
      hmacHex(testConfig.nullifierKey, proof.identifier),
    );
    const response = await submit(enrolled, proof);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "PROOF_REUSED" });
    expect(await t.db.select().from(sourceData)).toHaveLength(0);
  });

  it("rejects a proof bound to another borrower's application", async () => {
    const koperasi = await seedKoperasi(t, "alpha");
    const mine = await enroll(koperasi, WARUNG);
    const theirs = await enroll(koperasi, OTHER);
    const proof = await makeProof(lancar, "bank", theirs);
    const response = await submit(mine, proof);
    expect(response.status).toBe(422);
    expect(["WRONG_APPLICATION", "WRONG_APPLICANT"]).toContain(
      await errorOf(response),
    );
    expect(await t.db.select().from(sourceProofs)).toHaveLength(0);
  });

  it("answers 422 with the verifier reason for a tampered proof", async () => {
    const enrolled = await warung();
    const proof = await makeProof(lancar, "bank", enrolled);
    const tampered = {
      ...proof,
      extractedParameterValues: { data: '{"accountHolderName":"X"}' },
    };
    const response = await submit(enrolled, tampered);
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ error: "IDENTIFIER_MISMATCH" });
    expect(await t.db.select().from(sourceProofs)).toHaveLength(0);
  });

  it("answers 422 UNTRUSTED_WITNESS for a proof signed by an unknown key", async () => {
    const enrolled = await warung();
    const proof = await makeProof(lancar, "bank", enrolled, {
      key: generatePrivateKey(),
    });
    const response = await submit(enrolled, proof);
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ error: "UNTRUSTED_WITNESS" });
  });

  it("does not accept one source's proof from another source's witness", async () => {
    const enrolled = await warung();
    const proof = await makeProof(lancar, "bank", enrolled, {
      key: DEV_KEYS.qris,
    });
    const response = await submit(enrolled, proof);
    expect(await errorOf(response)).toBe("UNTRUSTED_WITNESS");
  });

  it("answers 422 STALE for a proof older than a day", async () => {
    const enrolled = await warung();
    const proof = await makeProof(lancar, "bank", enrolled, {
      timestampS: TEST_NOW_S - 2 * 86_400,
    });
    const response = await submit(enrolled, proof);
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ error: "STALE" });
  });

  it("answers 400 for a body without a proof or with extra fields", async () => {
    const enrolled = await warung();
    const path = `/applications/${enrolled.application.id}/proofs`;
    expect((await t.call(WARUNG, "POST", path, {})).status).toBe(400);
    expect((await t.call(WARUNG, "POST", path, { proof: "x" })).status).toBe(
      400,
    );
    const proof = await makeProof(lancar, "bank", enrolled);
    expect(
      (await t.call(WARUNG, "POST", path, { proof, extra: 1 })).status,
    ).toBe(400);
  });

  it("answers 413 above 2 MB", async () => {
    const enrolled = await warung();
    const response = await submit(enrolled, {
      pad: "x".repeat(2 * 1024 * 1024),
    });
    expect(response.status).toBe(413);
  });
});

describe("POST /applications/:id/proofs, months", () => {
  // Properly signed per-month proofs: only the window check can reject them.
  it.each([
    ["the application month", "2026-11"],
    ["five months back", "2026-06"],
    ["the future", "2027-01"],
  ])(
    "answers 422 WRONG_APPLICATION for a signed proof of %s",
    async (_name, month) => {
      const enrolled = await warung();
      const proof = await makeProof(lancar, "bank", enrolled, {
        month,
        payload: monthOf(lancar, month),
      });
      const response = await submit(enrolled, proof, month);
      expect(response.status).toBe(422);
      expect(await response.json()).toEqual({ error: "WRONG_APPLICATION" });
      expect(await t.db.select().from(sourceProofs)).toHaveLength(0);
    },
  );

  it.each([
    ["a malformed month", "2026-1"],
    ["text", "last month"],
  ])("answers 422 WRONG_APPLICATION for %s", async (_name, month) => {
    const enrolled = await warung();
    const proof = await makeProof(lancar, "bank", enrolled);
    const response = await submit(enrolled, proof, month);
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ error: "WRONG_APPLICATION" });
    expect(await t.db.select().from(sourceProofs)).toHaveLength(0);
  });

  it.each(["2026-07", "2026-08", "2026-09", "2026-10"])(
    "accepts a signed per-month bank proof of %s",
    async (month) => {
      const enrolled = await warung();
      const proof = await makeProof(lancar, "bank", enrolled, {
        month,
        payload: monthOf(lancar, month),
      });
      const response = await submit(enrolled, proof, month);
      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({ kind: "bank", month });
    },
  );

  it("answers 422 WRONG_APPLICATION when the proof url month differs from the body month", async () => {
    const enrolled = await warung();
    const proof = await makeProof(lancar, "bank", enrolled, {
      month: "2026-09",
      payload: monthOf(lancar, "2026-09"),
    });
    const response = await submit(enrolled, proof, "2026-10");
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ error: "WRONG_APPLICATION" });
  });

  it("answers 422 WRONG_APPLICATION when a month proof is sent without a month", async () => {
    const enrolled = await warung();
    const proof = await makeProof(lancar, "bank", enrolled, {
      month: "2026-10",
      payload: monthOf(lancar, "2026-10"),
    });
    const response = await submit(enrolled, proof);
    expect(await errorOf(response)).toBe("WRONG_APPLICATION");
  });
});

describe("POST /applications/:id/proofs, consent", () => {
  it.each([
    ["bank", lancar],
    ["qris", lancar],
    ["payroll", bergaji],
  ] as const)(
    "answers 409 CONSENT_REQUIRED for %s without cashflow_scoring",
    async (kind, persona) => {
      const enrolled = await warung();
      await revoke(enrolled, "cashflow_scoring");
      const response = await submit(
        enrolled,
        await makeProof(persona, kind, enrolled),
      );
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: "CONSENT_REQUIRED" });
      expect(await t.db.select().from(sourceProofs)).toHaveLength(0);
      expect(await t.db.select().from(sourceData)).toHaveLength(0);
    },
  );

  it("answers 409 CONSENT_REQUIRED for iDeb without credit_history_review", async () => {
    const enrolled = await warung();
    await revoke(enrolled, "credit_history_review");
    const response = await submit(
      enrolled,
      await makeProof(lancar, "ideb", enrolled),
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "CONSENT_REQUIRED" });
    expect(await t.db.select().from(idebReports)).toHaveLength(0);
    expect(await t.db.select().from(sourceProofs)).toHaveLength(0);
  });

  it("asks only for the consent of the proof's own kind", async () => {
    const enrolled = await warung();
    await revoke(enrolled, "credit_history_review");
    expect(
      (await submit(enrolled, await makeProof(lancar, "bank", enrolled)))
        .status,
    ).toBe(201);
    await revoke(enrolled, "cashflow_scoring");
    expect(
      (await submit(enrolled, await makeProof(lancar, "qris", enrolled)))
        .status,
    ).toBe(409);
  });
});

describe("POST /applications/:id/proofs, freshness", () => {
  it.each([
    ["bank", "2027-01-05"],
    ["qris", "2027-01-05"],
  ] as const)(
    "answers 422 STALE_DATA for %s 60 days after the persona date",
    async (kind, date) => {
      const enrolled = await warung(date);
      const response = await submit(
        enrolled,
        await makeProof(lancar, kind, enrolled),
      );
      expect(response.status).toBe(422);
      expect(await response.json()).toEqual({ error: "STALE_DATA" });
      expect(await t.db.select().from(sourceProofs)).toHaveLength(0);
    },
  );

  it.each([
    // periodEnd is 2026-10-31: exactly 30 days before 2026-11-30.
    ["2026-11-30", 201],
    ["2026-12-01", 422],
  ])(
    "judges bank freshness at the 30 day line (application on %s)",
    async (date, status) => {
      const enrolled = await warung(date);
      const response = await submit(
        enrolled,
        await makeProof(lancar, "bank", enrolled),
      );
      expect(response.status).toBe(status);
    },
  );

  it("answers 422 STALE_DATA for payroll whose last slip is too old", async () => {
    const enrolled = await warung();
    const old = {
      employerName: "CV KARYA BANGUN TIRUAN",
      slips: ["2026-05", "2026-06", "2026-07"].map((month) => ({
        month,
        netSalary: 5_000_000,
      })),
    };
    const response = await submit(
      enrolled,
      await makeProof(bergaji, "payroll", enrolled, { payload: old }),
    );
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ error: "STALE_DATA" });
  });

  it("accepts payroll whose last slip is two months before the application month", async () => {
    const enrolled = await warung();
    const slips = {
      employerName: "CV KARYA BANGUN TIRUAN",
      slips: ["2026-07", "2026-08", "2026-09"].map((month) => ({
        month,
        netSalary: 5_000_000,
      })),
    };
    const response = await submit(
      enrolled,
      await makeProof(bergaji, "payroll", enrolled, { payload: slips }),
    );
    expect(response.status).toBe(201);
  });

  it("answers 422 STALE_DATA for an iDeb proof older than 30 days when the verifier allows it", async () => {
    const enrolled = await warung();
    const timestampS = TEST_NOW_S - 31 * 86_400;
    const proof = await makeProof(lancar, "ideb", enrolled, { timestampS });
    // The verifier's own age limit is one day; widen it to reach the 30 day rule.
    const input = {
      db: t.db,
      config: { ...testConfig, devWitnesses: DEV_WITNESSES },
      clock: fixedClock(TEST_NOW_MS),
      maxAgeS: 90 * 86_400,
    };
    const rejected = await intakeProof(
      input,
      enrolled.application,
      enrolled.borrower,
      { proof },
    ).catch((error: unknown) => error);
    expect(rejected).toBeInstanceOf(ApiError);
    expect(rejected).toMatchObject({ status: 422, code: "STALE_DATA" });
    expect(await t.db.select().from(idebReports)).toHaveLength(0);

    const fresh = await makeProof(lancar, "ideb", enrolled, {
      timestampS: TEST_NOW_S - 29 * 86_400,
    });
    const accepted = await intakeProof(
      input,
      enrolled.application,
      enrolled.borrower,
      { proof: fresh },
    );
    expect(accepted).toMatchObject({ kind: "ideb", month: null });
  });
});

describe("POST /applications/:id/proofs, account reuse", () => {
  it("stores one fingerprint row per borrower, with the same HMAC, and does not reject", async () => {
    const koperasi = await seedKoperasi(t, "alpha");
    const first = await enroll(koperasi, WARUNG);
    const second = await enroll(koperasi, OTHER);
    const shared = generatePersona("rekening_dipakai_dua_pemohon");
    expect(
      (await submit(first, await makeProof(shared, "bank", first))).status,
    ).toBe(201);
    expect(
      (await submit(second, await makeProof(shared, "bank", second))).status,
    ).toBe(201);

    const rows = await t.db.select().from(accountFingerprints);
    expect(rows).toHaveLength(2);
    expect(rows[0]?.fingerprintHmac).toBe(rows[1]?.fingerprintHmac);
    expect(rows[0]?.fingerprintHmac).toBe(
      hmacHex(testConfig.fingerprintKey, shared.statement.accountFingerprint),
    );
    expect(rows.map((r) => r.borrowerId).sort()).toEqual(
      [first.borrower.id, second.borrower.id].sort(),
    );
    expect(JSON.stringify(rows)).not.toContain(
      shared.statement.accountFingerprint,
    );
  });

  it("keeps one row when a borrower proves the same account twice", async () => {
    const enrolled = await warung();
    const full = await makeProof(lancar, "bank", enrolled);
    const month = await makeProof(lancar, "bank", enrolled, {
      month: "2026-10",
      payload: monthOf(lancar, "2026-10"),
    });
    expect((await submit(enrolled, full)).status).toBe(201);
    expect((await submit(enrolled, month, "2026-10")).status).toBe(201);
    expect(await t.db.select().from(accountFingerprints)).toHaveLength(1);
  });

  it("stores no fingerprint for qris, payroll or iDeb proofs", async () => {
    const enrolled = await warung();
    await submit(enrolled, await makeProof(lancar, "qris", enrolled));
    await submit(enrolled, await makeProof(lancar, "ideb", enrolled));
    expect(await t.db.select().from(accountFingerprints)).toHaveLength(0);
  });
});

describe("POST /applications/:id/proofs, access and limits", () => {
  it("answers 404 to another borrower, to staff and to an unknown id", async () => {
    const koperasi = await seedKoperasi(t, "alpha");
    const mine = await enroll(koperasi, WARUNG);
    const other = await enroll(koperasi, OTHER);
    const proof = await makeProof(lancar, "bank", mine);
    const path = `/applications/${mine.application.id}/proofs`;
    expect((await t.call(other.did, "POST", path, { proof })).status).toBe(404);
    expect(
      (await t.call(koperasi.officerDid, "POST", path, { proof })).status,
    ).toBe(404);
    expect(
      (await t.call(WARUNG, "POST", "/applications/nope/proofs", { proof }))
        .status,
    ).toBe(404);
    expect(await t.db.select().from(sourceProofs)).toHaveLength(0);
  });

  it("requires authentication", async () => {
    const enrolled = await warung();
    const response = await t.call(
      null,
      "POST",
      `/applications/${enrolled.application.id}/proofs`,
      { proof: {} },
    );
    expect(response.status).toBe(401);
  });

  it("allows 30 per minute per user across proofs and uploads, then 429", async () => {
    const enrolled = await warung();
    const path = `/applications/${enrolled.application.id}/proofs`;
    for (let i = 0; i < 29; i++) {
      expect((await t.call(WARUNG, "POST", path, {})).status).toBe(400);
    }
    const form = new FormData();
    form.set("file", new File(["{}"], "ideb.json"));
    // The 30th request is an upload and still passes the limiter.
    expect(
      (
        await t.callForm(
          WARUNG,
          "POST",
          `/applications/${enrolled.application.id}/ideb-upload`,
          form,
        )
      ).status,
    ).not.toBe(429);
    const limited = await t.call(WARUNG, "POST", path, {});
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: "RATE_LIMITED" });
  });
});

describe("POST /applications/:id/ideb-upload", () => {
  const report = {
    facilities: [
      {
        lender: "BANK CONTOH",
        type: "kredit_modal_kerja",
        outstanding: 3_000_000,
        collectibility: 1,
        daysPastDue: 0,
      },
    ],
  };

  function upload(
    enrolled: Enrolled,
    file: File | string | null,
  ): Promise<Response> {
    const form = new FormData();
    if (file !== null) form.set("file", file);
    return t.callForm(
      enrolled.did,
      "POST",
      `/applications/${enrolled.application.id}/ideb-upload`,
      form,
    );
  }

  const jsonFile = (value: unknown): File =>
    new File([JSON.stringify(value)], "ideb.json", {
      type: "application/json",
    });

  it("stores an unverified report without a source proof and audits it", async () => {
    const enrolled = await warung();
    const response = await upload(enrolled, jsonFile(report));
    expect(response.status).toBe(201);
    const body = (await response.json()) as { id: string; verified: boolean };
    expect(body).toEqual({ id: expect.any(String), verified: false });

    const [row] = await t.db.select().from(idebReports);
    expect(row).toMatchObject({
      id: body.id,
      applicationId: enrolled.application.id,
      sourceProofId: null,
      verified: false,
    });
    expect(row?.reportEnc.startsWith("v1:")).toBe(true);
    expect(row?.reportEnc).not.toContain("BANK CONTOH");
    expect(decryptJson(testConfig.columnKey, row?.reportEnc ?? "")).toEqual(
      report,
    );
    expect(await t.db.select().from(sourceProofs)).toHaveLength(0);
    expect(await t.db.select().from(sourceData)).toHaveLength(0);

    const [audit] = await t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "ideb.uploaded"));
    expect(audit?.meta).toEqual({ applicationId: enrolled.application.id });
  });

  it("answers 409 CONSENT_REQUIRED without credit_history_review", async () => {
    const enrolled = await warung();
    await revoke(enrolled, "credit_history_review");
    const response = await upload(enrolled, jsonFile(report));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "CONSENT_REQUIRED" });
    expect(await t.db.select().from(idebReports)).toHaveLength(0);
  });

  it("does not need cashflow_scoring", async () => {
    const enrolled = await warung();
    await revoke(enrolled, "cashflow_scoring");
    expect((await upload(enrolled, jsonFile(report))).status).toBe(201);
  });

  it.each([
    ["invalid JSON", new File(["{not json"], "ideb.json")],
    ["a schema mismatch", jsonFile({ facilities: [{ lender: "X" }] })],
    [
      "an unknown collectibility",
      jsonFile({
        facilities: [{ ...report.facilities[0], collectibility: 9 }],
      }),
    ],
    ["an empty file", new File([], "ideb.json")],
    ["text instead of a file", "facilities"],
    ["no file", null],
  ])("answers 400 for %s", async (_name, file) => {
    const enrolled = await warung();
    const response = await upload(enrolled, file);
    expect(response.status).toBe(400);
    expect(await t.db.select().from(idebReports)).toHaveLength(0);
  });

  it("answers 413 above 5 MB", async () => {
    const enrolled = await warung();
    const big = new File([new Uint8Array(FIVE_MB + 1024)], "ideb.json");
    expect((await upload(enrolled, big)).status).toBe(413);
  });

  it("answers 404 to another user and 401 without a token", async () => {
    const koperasi = await seedKoperasi(t, "alpha");
    const mine = await enroll(koperasi, WARUNG);
    const other = await enroll(koperasi, OTHER);
    const form = new FormData();
    form.set("file", jsonFile(report));
    const path = `/applications/${mine.application.id}/ideb-upload`;
    expect((await t.callForm(other.did, "POST", path, form)).status).toBe(404);
    expect((await t.callForm(null, "POST", path, form)).status).toBe(401);
  });
});

describe("proof intake after creating the application over HTTP", () => {
  const NOW_MS = Date.UTC(2026, 10, 1);
  const PNG = new Uint8Array(1024).fill(0);
  PNG.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  it("accepts a bank proof for an application dated on the clock day", async () => {
    const e = await testApp({ devWitnesses: DEV_WITNESSES }, NOW_MS);
    try {
      const koperasi = await seedKoperasi(e, "alpha");
      await seedPool(e, koperasi.koperasiId);
      await seedBorrowerMember(
        e,
        koperasi.koperasiId,
        koperasi.managerDid,
        WARUNG,
      );
      const kyc = new FormData();
      kyc.set("ktp", new File([PNG], "a.png", { type: "image/png" }));
      kyc.set("selfie", new File([PNG], "b.png", { type: "image/png" }));
      kyc.set("fixtureId", "warung_qris_lancar");
      kyc.set("koperasiId", koperasi.koperasiId);
      expect((await e.callForm(WARUNG, "POST", "/kyc", kyc)).status).toBe(201);
      for (const body of [cashflow, credit]) {
        const response = await e.call(WARUNG, "POST", "/consents", {
          ...body,
          koperasiId: koperasi.koperasiId,
        });
        expect(response.status).toBe(201);
      }

      const created = await e.call(WARUNG, "POST", "/applications", {
        koperasiId: koperasi.koperasiId,
        amount: 2_000_000,
        tenorMonths: 3,
        purpose: "stok barang",
      });
      expect(created.status).toBe(201);
      const application = (await created.json()) as {
        id: string;
        applicationRef: string;
        applicationDate: string;
      };
      expect(application.applicationDate).toBe(PERSONA_APPLICATION_DATE);

      const [borrower] = await e.db.select().from(borrowers);
      if (!borrower) throw new Error("no borrower");
      const proof = await signDevProof({
        kind: "bank",
        url: PROOF_URLS.bank,
        payload: lancar.statement,
        binding: {
          applicationRef: application.applicationRef,
          applicantRef: borrower.applicantRef,
        },
        timestampS: NOW_MS / 1000 - 60,
        privateKey: DEV_KEYS.bank,
      });
      const response = await e.call(
        WARUNG,
        "POST",
        `/applications/${application.id}/proofs`,
        { proof },
      );
      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({
        kind: "bank",
        month: null,
      });
    } finally {
      await e.close();
    }
  });
});

describe("POST /applications/:id/proofs, Reclaim proofs", () => {
  const reclaimBinding = (enrolled: Enrolled): ProofBinding => ({
    applicationRef: enrolled.application.applicationRef,
    applicantRef: enrolled.borrower.applicantRef,
  });
  const attestor = getAddress(
    privateKeyToAccount(RECLAIM_ATTESTOR_KEY).address,
  );

  it("accepts a Reclaim bank proof and stores verifier kind 1", async () => {
    const enrolled = await warung();
    const proof = await signReclaimProof(
      lancar,
      "bank",
      reclaimBinding(enrolled),
    );
    const response = await submit(enrolled, proof);
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ kind: "bank", month: null });

    const [row] = await t.db.select().from(sourceProofs);
    expect(row).toMatchObject({
      kind: "bank",
      claimIdentifier: proof.identifier,
      witness: attestor,
      verifierKind: 1,
    });
    const [data] = await t.db.select().from(sourceData);
    expect(decryptJson(testConfig.columnKey, data?.payloadEnc ?? "")).toEqual(
      lancar.statement,
    );
    const [audit] = await t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "proof.accepted"));
    expect(audit?.meta).toEqual({
      applicationId: enrolled.application.id,
      kind: "bank",
      month: null,
      claimIdentifier: proof.identifier,
    });
  });

  it("accepts a Reclaim QRIS proof", async () => {
    const enrolled = await warung();
    const response = await submit(
      enrolled,
      await signReclaimProof(lancar, "qris", reclaimBinding(enrolled)),
    );
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ kind: "qris" });
    const [row] = await t.db.select().from(sourceProofs);
    expect(row?.verifierKind).toBe(1);
  });

  it("stores verifier kind 0 for a dev proof", async () => {
    const enrolled = await warung();
    const response = await submit(
      enrolled,
      await makeProof(lancar, "bank", enrolled),
    );
    expect(response.status).toBe(201);
    const [row] = await t.db.select().from(sourceProofs);
    expect(row?.verifierKind).toBe(0);
  });

  it("accepts a per-month Reclaim proof for one of the four prior months", async () => {
    const enrolled = await warung();
    const proof = await signReclaimProof(
      lancar,
      "bank",
      reclaimBinding(enrolled),
      { month: "2026-10", payload: monthOf(lancar, "2026-10") },
    );
    const response = await submit(enrolled, proof, "2026-10");
    expect(response.status).toBe(201);
    const [row] = await t.db.select().from(sourceProofs);
    expect(row).toMatchObject({ month: "2026-10", verifierKind: 1 });
  });

  it("accepts the real Reclaim bank proof at the time it was made", async () => {
    const enrolled = await warung("2026-11-30");
    await t.admin
      .update(applications)
      .set({ applicationRef: REAL_RECLAIM_BINDING.applicationRef })
      .where(eq(applications.id, enrolled.application.id));
    await t.admin
      .update(borrowers)
      .set({ applicantRef: REAL_RECLAIM_BINDING.applicantRef })
      .where(eq(borrowers.id, enrolled.borrower.id));
    // The proof is only valid for a day, so judge it a minute after it was made.
    const proof = realReclaimProof();
    const accepted = await intakeProof(
      {
        db: t.db,
        config: {
          ...testConfig,
          devWitnesses: DEV_WITNESSES,
          reclaim: RECLAIM_CONFIG,
        },
        clock: fixedClock((REAL_RECLAIM_TIMESTAMP_S + 60) * 1000),
      },
      {
        ...enrolled.application,
        applicationRef: REAL_RECLAIM_BINDING.applicationRef,
      },
      {
        ...enrolled.borrower,
        applicantRef: REAL_RECLAIM_BINDING.applicantRef,
      },
      { proof },
    );
    expect(accepted).toMatchObject({ kind: "bank", month: null });
    const [row] = await t.db.select().from(sourceProofs);
    expect(row).toMatchObject({
      kind: "bank",
      claimIdentifier: proof.identifier,
      witness: getAddress(REAL_RECLAIM_ATTESTOR),
      verifierKind: 1,
    });
    expect(row?.proofTimestamp.getTime()).toBe(REAL_RECLAIM_TIMESTAMP_S * 1000);
  });

  it("answers 422 UNTRUSTED_WITNESS for an attestor that is not configured", async () => {
    const enrolled = await warung();
    const proof = await signReclaimProof(
      lancar,
      "bank",
      reclaimBinding(enrolled),
      { key: generatePrivateKey() },
    );
    const response = await submit(enrolled, proof);
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ error: "UNTRUSTED_WITNESS" });
    expect(await t.db.select().from(sourceProofs)).toHaveLength(0);
  });

  it("does not trust a dev witness on a Reclaim proof", async () => {
    const enrolled = await warung();
    const proof = await signReclaimProof(
      lancar,
      "bank",
      reclaimBinding(enrolled),
      { key: DEV_KEYS.bank },
    );
    expect(await errorOf(await submit(enrolled, proof))).toBe(
      "UNTRUSTED_WITNESS",
    );
  });

  it("does not trust a Reclaim attestor on a dev proof", async () => {
    const enrolled = await warung();
    const proof = await makeProof(lancar, "bank", enrolled, {
      key: RECLAIM_ATTESTOR_KEY,
    });
    expect(await errorOf(await submit(enrolled, proof))).toBe(
      "UNTRUSTED_WITNESS",
    );
  });

  it("answers 422 WRONG_APPLICATION for a Reclaim proof of another application", async () => {
    const enrolled = await warung();
    const proof = await signReclaimProof(lancar, "bank", {
      ...reclaimBinding(enrolled),
      applicationRef: "some-other-application",
    });
    expect(await errorOf(await submit(enrolled, proof))).toBe(
      "WRONG_APPLICATION",
    );
  });

  it("answers 409 PROOF_REUSED when the same Reclaim proof comes twice", async () => {
    const enrolled = await warung();
    const proof = await signReclaimProof(
      lancar,
      "bank",
      reclaimBinding(enrolled),
    );
    expect((await submit(enrolled, proof)).status).toBe(201);
    const again = await submit(enrolled, proof);
    expect(again.status).toBe(409);
    expect(await errorOf(again)).toBe("PROOF_REUSED");
  });

  it("answers 422 STALE_DATA for a Reclaim bank statement that ended too long ago", async () => {
    const enrolled = await warung("2027-02-01");
    const proof = await signReclaimProof(
      lancar,
      "bank",
      reclaimBinding(enrolled),
    );
    expect(await errorOf(await submit(enrolled, proof))).toBe("STALE_DATA");
  });

  it("answers 422 UNKNOWN_PROVIDER for a Reclaim proof when Reclaim is not configured", async () => {
    const enrolled = await warung();
    const proof = await signReclaimProof(
      lancar,
      "bank",
      reclaimBinding(enrolled),
    );
    const rejected = await intakeProof(
      {
        db: t.db,
        config: { ...testConfig, devWitnesses: DEV_WITNESSES, reclaim: null },
        clock: fixedClock(TEST_NOW_MS),
      },
      enrolled.application,
      enrolled.borrower,
      { proof },
    ).catch((error: unknown) => error);
    expect(rejected).toBeInstanceOf(ApiError);
    expect(rejected).toMatchObject({ status: 422, code: "UNKNOWN_PROVIDER" });
    expect(await t.db.select().from(sourceProofs)).toHaveLength(0);
  });
});

describe("POST /applications/:id/source-link", () => {
  const link = (
    path: string,
    query = "variant=warung_qris_lancar&seed=1&t=tok",
  ) => `${RECLAIM_ORIGIN}${path}?${query}`;
  const post = (enrolled: Enrolled, body: unknown) =>
    t.call(
      enrolled.did,
      "POST",
      `/applications/${enrolled.application.id}/source-link`,
      body,
    );
  const proveWith = (persona: PersonaData) => {
    linkProof = (kind, url, binding) =>
      signZkFetchProof(persona, kind, url.toString(), binding);
  };

  it.each([
    ["bank", "/bank/api/statement"],
    ["qris", "/qris/api/settlements"],
  ] as const)(
    "proves a pasted %s link and stores it as a Reclaim proof",
    async (kind, path) => {
      const enrolled = await warung();
      proveWith(lancar);
      const response = await post(enrolled, { kind, link: link(path) });
      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({ kind, month: null });
      const [row] = await t.db.select().from(sourceProofs);
      expect(row).toMatchObject({ kind, verifierKind: 1 });
    },
  );

  it("hands the attestor the refs of the application, not of the caller's choosing", async () => {
    const enrolled = await warung();
    let seen: ProofBinding | undefined;
    linkProof = (kind, url, binding) => {
      seen = binding;
      return signZkFetchProof(lancar, kind, url.toString(), binding);
    };
    await post(enrolled, { kind: "bank", link: link("/bank/api/statement") });
    expect(seen).toEqual({
      applicationRef: enrolled.application.applicationRef,
      applicantRef: enrolled.borrower.applicantRef,
    });
  });

  it.each([
    [
      "another origin",
      "https://evil.example/bank/api/statement?t=x",
      "SOURCE_LINK_ORIGIN",
    ],
    [
      "the other source",
      link("/qris/api/settlements"),
      "SOURCE_LINK_WRONG_SOURCE",
    ],
    ["an unknown path", `${RECLAIM_ORIGIN}/bank/index?t=x`, "SOURCE_LINK_PATH"],
    [
      "no token",
      `${RECLAIM_ORIGIN}/bank/api/statement?variant=x`,
      "SOURCE_LINK_NO_TOKEN",
    ],
    [
      "plain http",
      "http://lokartha-iota.vercel.app/bank/api/statement?t=x",
      "SOURCE_LINK_INVALID",
    ],
    [
      "credentials",
      "https://user:pw@lokartha-iota.vercel.app/bank/api/statement?t=x",
      "SOURCE_LINK_INVALID",
    ],
    ["a fragment", `${link("/bank/api/statement")}#x`, "SOURCE_LINK_INVALID"],
    ["not a link", "bank statement please", "SOURCE_LINK_INVALID"],
  ])("answers 422 for %s", async (_label, bad, code) => {
    const enrolled = await warung();
    proveWith(lancar);
    const response = await post(enrolled, { kind: "bank", link: bad });
    expect(response.status).toBe(422);
    expect(await errorOf(response)).toBe(code);
    expect(await t.db.select().from(sourceProofs)).toHaveLength(0);
  });

  it("answers 502 SOURCE_FETCH_FAILED when the attestor cannot fetch it", async () => {
    const enrolled = await warung();
    linkProof = () => Promise.reject(new Error("attestor down"));
    const response = await post(enrolled, {
      kind: "bank",
      link: link("/bank/api/statement"),
    });
    expect(response.status).toBe(502);
    expect(await errorOf(response)).toBe("SOURCE_FETCH_FAILED");
  });

  it("answers 422 SOURCE_LINK_EXPIRED when the site itself answers 401", async () => {
    const enrolled = await warung();
    linkProof = () =>
      Promise.reject(
        new Error("HTTP response status 401 is not a success status"),
      );
    const response = await post(enrolled, {
      kind: "bank",
      link: link("/bank/api/statement"),
    });
    expect(response.status).toBe(422);
    expect(await errorOf(response)).toBe("SOURCE_LINK_EXPIRED");
  });

  it("answers 422 UNTRUSTED_WITNESS for a proof from an attestor we do not trust", async () => {
    const enrolled = await warung();
    linkProof = (kind, url, binding) =>
      signZkFetchProof(lancar, kind, url.toString(), binding, {
        key: generatePrivateKey(),
      });
    const response = await post(enrolled, {
      kind: "bank",
      link: link("/bank/api/statement"),
    });
    expect(response.status).toBe(422);
    expect(await errorOf(response)).toBe("UNTRUSTED_WITNESS");
  });

  it("answers 404 for an application that is not the caller's", async () => {
    const enrolled = await warung();
    proveWith(lancar);
    const response = await t.call(
      OTHER,
      "POST",
      `/applications/${enrolled.application.id}/source-link`,
      { kind: "bank", link: link("/bank/api/statement") },
    );
    expect(response.status).toBe(404);
  });

  it("refuses a kind that a link cannot prove", async () => {
    const enrolled = await warung();
    const response = await post(enrolled, {
      kind: "payroll",
      link: link("/bank/api/statement"),
    });
    expect(response.status).toBe(400);
  });
});
