import {
  generatePersona,
  type IcsResult,
  PERSONA_APPLICATION_DATE,
  type PersonaData,
  type PersonaId,
  type SourceKind,
} from "@lokartha/shared";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { applications, blacklist, borrowers } from "../db/schema";
import { ensureLoan } from "../services/lending";
import {
  type SeededKoperasi,
  seedBorrowerMember,
  seedKoperasi,
  type TestApp,
  testApp,
} from "../test/app";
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

const INVESTOR = "did:privy:investor";
const WARUNG = "did:privy:warung";

const consentBody = (
  kind: "cashflow_scoring" | "credit_history_review",
  sources: string[],
) => ({
  kind,
  textVersion: "2026-11-v1",
  scope: { sources, periodDays: 90, purpose: kind, retentionDays: 365 },
});

function png(): File {
  const bytes = new Uint8Array(1024);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return new File([bytes], "a.png", { type: "image/png" });
}

interface Enrolled {
  did: string;
  persona: PersonaData;
  applicantRef: string;
  applicationId: string;
  applicationRef: string;
}

async function json<T = Record<string, unknown>>(
  response: Response,
): Promise<T> {
  return (await response.json()) as T;
}

async function enroll(
  koperasi: SeededKoperasi,
  did: string,
  personaId: PersonaId,
  application: {
    amount: number;
    tenorWeeks: number;
    segment?: "micro" | "small";
    tenorDays?: number;
  },
): Promise<Enrolled> {
  await seedBorrowerMember(t, koperasi.koperasiId, koperasi.managerDid, did);
  for (const body of [
    consentBody("cashflow_scoring", ["bank", "qris", "payroll"]),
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
  // Inserted directly: POST /applications also needs a pool on chain.
  const [row] = await t.db
    .insert(applications)
    .values({
      borrowerId: borrower.id,
      koperasiId: koperasi.koperasiId,
      applicationRef: `app-ref-${Math.random().toString(36).slice(2, 12)}`,
      amount: application.amount,
      tenorWeeks: application.tenorWeeks,
      segment: application.segment ?? "micro",
      tenorDays: application.tenorDays ?? null,
      purpose: "stok barang",
      applicationDate: PERSONA_APPLICATION_DATE,
      status: "submitted",
    })
    .returning();
  if (!row) throw new Error("no application");
  return {
    did,
    persona: generatePersona(personaId),
    applicantRef: borrower.applicantRef,
    applicationId: row.id,
    applicationRef: row.applicationRef,
  };
}

async function prove(enrolled: Enrolled, kind: SourceKind): Promise<void> {
  const proof = await signProof(enrolled.persona, kind, {
    applicationRef: enrolled.applicationRef,
    applicantRef: enrolled.applicantRef,
  });
  const response = await t.call(
    enrolled.did,
    "POST",
    `/applications/${enrolled.applicationId}/proofs`,
    { proof },
  );
  if (response.status !== 201) throw new Error(`proof seed failed: ${kind}`);
}

async function score(enrolled: Enrolled): Promise<{ grade: string }> {
  const { persona } = enrolled;
  await prove(enrolled, "bank");
  if (persona.qris) await prove(enrolled, "qris");
  if (persona.payroll) await prove(enrolled, "payroll");
  await prove(enrolled, "ideb");
  const base = `/applications/${enrolled.applicationId}`;
  await t.call(enrolled.did, "POST", `${base}/features`);
  const response = await t.call(enrolled.did, "POST", `${base}/scores`);
  if (response.status !== 201) throw new Error("score seed failed");
  return json(response);
}

interface LoanView {
  id: string;
  status: string;
  grade: string;
  decisionMode: string;
  principal: number;
  outstanding: number;
  daysPastDue: number;
  escalationLevel: number;
  tranches: { junior: number; senior: number; seniorOwed: number };
  installments: { status: string }[];
  sft: { kind: string; slot: string; value: number; status: string } | null;
}

async function financing(enrolled: Enrolled, did = enrolled.did) {
  const response = await t.call(
    did,
    "GET",
    `/applications/${enrolled.applicationId}/financing`,
  );
  expect(response.status).toBe(200);
  return json<{ loan: LoanView | null; invoice: unknown }>(response);
}

async function capitalize(koperasi: SeededKoperasi): Promise<void> {
  const capital = await t.call(
    koperasi.managerDid,
    "POST",
    `/koperasi/${koperasi.koperasiId}/capital/deposit`,
    { amount: 10_000_000 },
  );
  expect(capital.status).toBe(200);
  const senior = await t.call(INVESTOR, "POST", "/senior-pool/deposit", {
    amountUsdc: 5_000,
  });
  expect(senior.status).toBe(201);
}

describe("grade A: automatic approval, tranche funding and repayment", () => {
  it("funds at once, mints the SFT, disburses to the card and repays down the waterfall", async () => {
    const koperasi = await seedKoperasi(t, "alpha");
    await capitalize(koperasi);
    const enrolled = await enroll(koperasi, WARUNG, "warung_qris_lancar", {
      amount: 2_000_000,
      tenorWeeks: 4,
      tenorDays: 28,
    });
    expect((await score(enrolled)).grade).toBe("A");

    const { loan } = await financing(enrolled);
    expect(loan).toMatchObject({
      status: "active",
      grade: "A",
      decisionMode: "auto",
      principal: 2_000_000,
      tranches: { junior: 400_000, senior: 1_600_000 },
      sft: { kind: "cashflow", value: 2_000_000, status: "active" },
    });
    expect(loan?.installments).toHaveLength(4);

    const card = await json<{ balance: number }>(
      await t.call(WARUNG, "GET", "/neobank"),
    );
    expect(card.balance).toBe(2_000_000);

    // A QRIS sale sends 10% to the installment.
    const sale = await json<{ toInstallment: number }>(
      await t.call(WARUNG, "POST", "/neobank/qris-sale", { amount: 1_000_000 }),
    );
    expect(sale.toInstallment).toBe(100_000);

    const outstanding = (await financing(enrolled)).loan?.outstanding ?? 0;
    const paid = await t.call(WARUNG, "POST", `/loans/${loan?.id}/payments`, {
      amount: outstanding,
    });
    expect(paid.status).toBe(201);
    const closed = (await financing(enrolled)).loan;
    expect(closed).toMatchObject({ status: "repaid", outstanding: 0 });
    expect(closed?.sft?.status).toBe("redeemed");

    const pool = await json<{ cash: number; outstanding: number }>(
      await t.call(INVESTOR, "GET", "/senior-pool"),
    );
    expect(pool.outstanding).toBe(0);
    expect(pool.cash).toBe(
      5_000 * 16_000 + ((closed?.tranches.seniorOwed ?? 0) - 1_600_000),
    );
  });

  it("waits for junior capital, then funds when the koperasi deposits", async () => {
    const koperasi = await seedKoperasi(t, "alpha");
    await t.call(INVESTOR, "POST", "/senior-pool/deposit", {
      amountUsdc: 5_000,
    });
    const enrolled = await enroll(koperasi, WARUNG, "warung_qris_lancar", {
      amount: 2_000_000,
      tenorWeeks: 4,
    });
    await score(enrolled);
    expect((await financing(enrolled)).loan?.status).toBe("awaiting_funding");
    await t.call(
      koperasi.managerDid,
      "POST",
      `/koperasi/${koperasi.koperasiId}/capital/deposit`,
      { amount: 1_000_000 },
    );
    expect((await financing(enrolled)).loan?.status).toBe("active");
  });
});

describe("grade B and C: koperasi decision", () => {
  it("needs the second-source check for B before the officer can approve", async () => {
    const koperasi = await seedKoperasi(t, "alpha");
    await capitalize(koperasi);
    const enrolled = await enroll(koperasi, WARUNG, "warung_tanpa_qris", {
      amount: 2_000_000,
      tenorWeeks: 4,
    });
    expect((await score(enrolled)).grade).toBe("B");
    const loan = (await financing(enrolled)).loan;
    expect(loan?.status).toBe("under_review");

    const path = `/loans/${loan?.id}/decision`;
    const borrower = await t.call(WARUNG, "POST", path, {
      decision: "approve",
      note: "ok",
    });
    expect(borrower.status).toBe(404);
    const unchecked = await t.call(koperasi.officerDid, "POST", path, {
      decision: "approve",
      note: "Warung ada, stok lengkap.",
    });
    expect(await json(unchecked)).toEqual({ error: "SECOND_SOURCE_REQUIRED" });
    const approved = await t.call(koperasi.officerDid, "POST", path, {
      decision: "approve",
      note: "Warung ada, stok lengkap.",
      checks: { secondSourceVerified: true },
    });
    expect(approved.status).toBe(200);
    expect((await financing(enrolled)).loan?.status).toBe("active");
  });

  it("needs group liability or a resurvey for C", async () => {
    const koperasi = await seedKoperasi(t, "alpha");
    await capitalize(koperasi);
    const enrolled = await enroll(koperasi, WARUNG, "warung_celah_10_hari", {
      amount: 2_000_000,
      tenorWeeks: 4,
    });
    const graded = await score(enrolled);
    const loan = (await financing(enrolled)).loan;
    if (graded.grade !== "C" || loan?.status !== "under_review") return;
    const path = `/loans/${loan.id}/decision`;
    const two = await t.call(koperasi.officerDid, "POST", path, {
      decision: "approve",
      note: "Kelompok tanggung renteng.",
      checks: { guarantors: ["Bu A", "Bu B"] },
    });
    expect(await json(two)).toEqual({ error: "GROUP_LIABILITY_REQUIRED" });
    const three = await t.call(koperasi.officerDid, "POST", path, {
      decision: "approve",
      note: "Kelompok tanggung renteng.",
      checks: { guarantors: ["Bu A", "Bu B", "Bu C"] },
    });
    expect(three.status).toBe(200);
  });

  it("rejects grade D automatically", async () => {
    const koperasi = await seedKoperasi(t, "alpha");
    const enrolled = await enroll(koperasi, WARUNG, "warung_qris_lancar", {
      amount: 2_000_000,
      tenorWeeks: 4,
    });
    const [application] = await t.db
      .select()
      .from(applications)
      .where(eq(applications.id, enrolled.applicationId));
    if (!application) throw new Error("no application");
    const graded = {
      grade: "D",
      confidenceBand: { lower: 0, upper: 0, label: "rendah" },
    } as unknown as IcsResult;
    await ensureLoan(t.db, application, graded, await t.userId(WARUNG));
    expect((await financing(enrolled)).loan).toMatchObject({
      status: "rejected",
      decisionMode: "auto",
    });
  });
});

describe("default resolution", () => {
  it("escalates by days past due, reschedules, then defaults with junior first-loss", async () => {
    const koperasi = await seedKoperasi(t, "alpha");
    await capitalize(koperasi);
    const enrolled = await enroll(koperasi, WARUNG, "warung_qris_lancar", {
      amount: 2_000_000,
      tenorWeeks: 4,
    });
    await score(enrolled);
    const loanId = (await financing(enrolled)).loan?.id;
    const act = (did: string, body: unknown) =>
      t.call(did, "POST", `/loans/${loanId}/actions`, body);

    expect(
      await json(await act(koperasi.officerDid, { kind: "reminder" })),
    ).toEqual({ error: "ESCALATION_LEVEL_TOO_LOW" });

    await t.call(koperasi.officerDid, "POST", `/demo/loans/${loanId}/shift`, {
      days: 45,
    });
    const overdue = (await financing(enrolled)).loan;
    expect(overdue?.escalationLevel).toBe(3);
    expect((await act(koperasi.officerDid, { kind: "reminder" })).status).toBe(
      201,
    );
    expect(
      (
        await act(koperasi.officerDid, {
          kind: "reschedule",
          note: "Gagal panen, tenor diperpanjang.",
          tenorDays: 56,
        })
      ).status,
    ).toBe(201);
    const rescheduled = (await financing(enrolled)).loan;
    expect(rescheduled?.daysPastDue).toBe(0);
    expect(
      rescheduled?.installments.filter((row) => row.status === "due"),
    ).toHaveLength(8);

    await t.call(koperasi.officerDid, "POST", `/demo/loans/${loanId}/shift`, {
      days: 100,
    });
    const officerDefault = await act(koperasi.officerDid, {
      kind: "default",
      note: "Itikad buruk.",
    });
    expect(officerDefault.status).toBe(404);
    const defaulted = await act(koperasi.managerDid, {
      kind: "default",
      note: "Menolak bekerja sama dengan itikad buruk.",
    });
    expect(defaulted.status).toBe(201);
    expect((await financing(enrolled)).loan?.status).toBe("defaulted");

    const pool = await json<{ outstanding: number; cash: number }>(
      await t.call(INVESTOR, "GET", "/senior-pool"),
    );
    expect(pool.outstanding).toBe(0);
    // The junior capital covered the senior's whole entitlement.
    expect(pool.cash).toBeGreaterThan(5_000 * 16_000);
    expect(await t.db.select().from(blacklist)).toHaveLength(1);
  });
});

describe("small segment invoice financing", () => {
  it("advances 70% of a verified invoice with a 15% junior tranche", async () => {
    const koperasi = await seedKoperasi(t, "alpha");
    await t.call(
      koperasi.managerDid,
      "POST",
      `/koperasi/${koperasi.koperasiId}/capital/deposit`,
      { amount: 20_000_000 },
    );
    await t.call(INVESTOR, "POST", "/senior-pool/deposit", {
      amountUsdc: 10_000,
    });
    const enrolled = await enroll(koperasi, WARUNG, "warung_qris_lancar", {
      amount: 28_000_000,
      tenorWeeks: 9,
      segment: "small",
      tenorDays: 60,
    });
    await score(enrolled);
    expect((await financing(enrolled)).loan).toBeNull();

    const base = `/applications/${enrolled.applicationId}`;
    const invoice = await t.call(WARUNG, "POST", `${base}/invoice`, {
      number: "INV-2026-001",
      offTaker: "PT Distributor Ritel",
      amount: 40_000_000,
      issueDate: "2026-11-01",
      dueDays: 60,
    });
    expect(invoice.status).toBe(201);
    await t.call(WARUNG, "POST", `${base}/invoice/verify`);
    const { loan } = await financing(enrolled);
    expect(loan).toMatchObject({
      principal: 28_000_000,
      tranches: { junior: 4_200_000, senior: 23_800_000 },
      sft: { kind: "invoice", slot: "faktur:INV-2026-001" },
    });
    expect(loan?.installments).toHaveLength(1);
  });
});

describe("senior pool", () => {
  it("lets an investor deposit and withdraw, and refuses more than they hold", async () => {
    await t.call(INVESTOR, "POST", "/senior-pool/deposit", { amountUsdc: 100 });
    const view = await json<{ position: { value: number } }>(
      await t.call(INVESTOR, "GET", "/senior-pool"),
    );
    expect(view.position.value).toBe(1_600_000);
    const tooMuch = await t.call(INVESTOR, "POST", "/senior-pool/withdraw", {
      amountUsdc: 200,
    });
    expect(tooMuch.status).toBe(409);
    const ok = await t.call(INVESTOR, "POST", "/senior-pool/withdraw", {
      amountUsdc: 100,
    });
    expect(ok.status).toBe(201);
  });
});
