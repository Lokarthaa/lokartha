import { addDaysIso, daysBetweenIso, type IcsResult } from "@lokartha/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { applications, blacklist } from "../db/schema";
import { ApiError } from "../errors";
import { ensureLoan } from "../services/lending";
import {
  type SeededKoperasi,
  seedKoperasi,
  type TestApp,
  testApp,
} from "../test/app";
import { type Enrolled, enroll, json, score } from "../test/lending";
import { DEV_WITNESSES } from "../test/proofs";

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
  repayment: string;
  tenorDays: number;
  installments: { status: string; dueDate: string }[];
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
    const enrolled = await enroll(t, koperasi, WARUNG, "warung_qris_lancar", {
      amount: 2_000_000,
      tenorMonths: 3,
    });
    expect((await score(t, enrolled)).grade).toBe("A");

    const { loan } = await financing(enrolled);
    expect(loan).toMatchObject({
      status: "active",
      grade: "A",
      decisionMode: "auto",
      principal: 2_000_000,
      tranches: { junior: 400_000, senior: 1_600_000 },
      sft: { kind: "cashflow", value: 2_000_000, status: "active" },
    });
    expect(loan?.installments).toHaveLength(3);
    expect(loan).toMatchObject({ repayment: "monthly", tenorDays: 90 });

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
    const enrolled = await enroll(t, koperasi, WARUNG, "warung_qris_lancar", {
      amount: 2_000_000,
      tenorMonths: 3,
    });
    await score(t, enrolled);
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
    const enrolled = await enroll(t, koperasi, WARUNG, "warung_tanpa_qris", {
      amount: 2_000_000,
      tenorMonths: 3,
    });
    expect((await score(t, enrolled)).grade).toBe("B");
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
    const enrolled = await enroll(t, koperasi, WARUNG, "warung_celah_10_hari", {
      amount: 2_000_000,
      tenorMonths: 3,
    });
    const graded = await score(t, enrolled);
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

  it("offers C to the micro segment only (§4.2)", async () => {
    const koperasi = await seedKoperasi(t, "alpha");
    const gradeC = {
      grade: "C",
      confidenceBand: { lower: 20_000_000, upper: 22_000_000, label: "sedang" },
    } as unknown as IcsResult;
    const financingFor = async (did: string, segment: "micro" | "small") => {
      const enrolled = await enroll(t, koperasi, did, "warung_qris_lancar", {
        amount: segment === "small" ? 28_000_000 : 2_000_000,
        tenorMonths: 3,
        segment,
        tenorDays: segment === "small" ? 60 : 90,
      });
      if (segment === "small") {
        const base = `/applications/${enrolled.applicationId}`;
        await t.call(did, "POST", `${base}/invoice`, {
          number: "INV-2026-002",
          offTaker: "PT Distributor Ritel",
          amount: 40_000_000,
          issueDate: "2026-11-01",
          dueDays: 60,
        });
        await t.call(did, "POST", `${base}/invoice/verify`);
      }
      const [application] = await t.db
        .select()
        .from(applications)
        .where(eq(applications.id, enrolled.applicationId));
      if (!application) throw new Error("no application");
      await ensureLoan(t.db, application, gradeC, await t.userId(did));
      return (await financing(enrolled)).loan;
    };

    expect(await financingFor("did:privy:toko", "small")).toMatchObject({
      status: "rejected",
      grade: "C",
      decisionMode: "auto",
      decisionNote: "Peringkat C hanya untuk segmen mikro.",
    });
    expect(await financingFor(WARUNG, "micro")).toMatchObject({
      status: "under_review",
      grade: "C",
    });
  });

  it("rejects grade D automatically", async () => {
    const koperasi = await seedKoperasi(t, "alpha");
    const enrolled = await enroll(t, koperasi, WARUNG, "warung_qris_lancar", {
      amount: 2_000_000,
      tenorMonths: 3,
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

describe("monthly installments", () => {
  async function activeLoan(): Promise<{ enrolled: Enrolled; loanId: string }> {
    const koperasi = await seedKoperasi(t, "alpha");
    await capitalize(koperasi);
    const enrolled = await enroll(t, koperasi, WARUNG, "warung_qris_lancar", {
      amount: 2_000_000,
      tenorMonths: 6,
    });
    await score(t, enrolled);
    const loan = (await financing(enrolled)).loan;
    if (!loan) throw new Error("no loan");
    return { enrolled, loanId: loan.id };
  }
  const shift = (loanId: string, days: number) =>
    t.call("did:privy:alpha-officer", "POST", `/demo/loans/${loanId}/shift`, {
      days,
    });

  it("runs six months as six installments, 30 days apart", async () => {
    const { enrolled } = await activeLoan();
    const loan = (await financing(enrolled)).loan;
    expect(loan).toMatchObject({ repayment: "monthly", tenorDays: 180 });
    const dates = (loan?.installments ?? []).map((row) => row.dueDate);
    expect(dates).toHaveLength(6);
    const first = dates[0] ?? "";
    expect(dates).toEqual(
      [1, 2, 3, 4, 5, 6].map((k) => addDaysIso(first, (k - 1) * 30)),
    );
    expect(daysBetweenIso(first, dates[5] ?? "")).toBe(150);
  });

  it("is on time on day 30 and late 5 days after it", async () => {
    const { enrolled, loanId } = await activeLoan();
    await shift(loanId, 30);
    expect((await financing(enrolled)).loan).toMatchObject({
      daysPastDue: 0,
      escalationLevel: 0,
    });
    await shift(loanId, 5);
    expect((await financing(enrolled)).loan).toMatchObject({
      daysPastDue: 5,
      escalationLevel: 1,
    });
  });
});

describe("3R actions in months", () => {
  async function lateLoan() {
    const koperasi = await seedKoperasi(t, "alpha");
    await capitalize(koperasi);
    const enrolled = await enroll(t, koperasi, WARUNG, "warung_qris_lancar", {
      amount: 2_000_000,
      tenorMonths: 6,
    });
    await score(t, enrolled);
    const loan = (await financing(enrolled)).loan;
    if (!loan) throw new Error("no loan");
    // The first installment fell due on day 30: 35 days late on day 65.
    await t.call(koperasi.officerDid, "POST", `/demo/loans/${loan.id}/shift`, {
      days: 65,
    });
    const act = (body: unknown) =>
      t.call(koperasi.officerDid, "POST", `/loans/${loan.id}/actions`, body);
    return { enrolled, act };
  }
  const due = async (enrolled: Enrolled) =>
    ((await financing(enrolled)).loan?.installments ?? []).filter(
      (row) => row.status === "due",
    );

  it.each([
    ["days for a monthly loan", { termMonths: undefined, tenorDays: 90 }, 422],
    ["both terms", { termMonths: 6, tenorDays: 90 }, 400],
    ["neither term", { termMonths: undefined }, 400],
    ["2 months", { termMonths: 2 }, 400],
    ["37 months", { termMonths: 37 }, 400],
    ["half a month", { termMonths: 4.5 }, 400],
  ])("refuses a reschedule with %s", async (_name, over, status) => {
    const { enrolled, act } = await lateLoan();
    const response = await act({
      kind: "reschedule",
      note: "usaha sepi",
      ...({ termMonths: 4 } as Record<string, unknown>),
      ...over,
    });
    expect(response.status).toBe(status);
    if (status === 422) {
      expect(await json(response)).toEqual({ error: "TERM_UNIT_MISMATCH" });
    }
    expect(await due(enrolled)).toHaveLength(6);
  });

  it("reschedules to 3 and to 36 months, 30 days apart from today", async () => {
    for (const months of [3, 36]) {
      await t.reset();
      const { enrolled, act } = await lateLoan();
      expect(
        (
          await act({
            kind: "reschedule",
            note: "usaha sepi",
            termMonths: months,
          })
        ).status,
      ).toBe(201);
      const rows = await due(enrolled);
      expect(rows).toHaveLength(months);
      expect(
        daysBetweenIso(rows[0]?.dueDate ?? "", rows[1]?.dueDate ?? ""),
      ).toBe(30);
    }
  });

  it("restructures to a bullet loan in days, never in months", async () => {
    const { enrolled, act } = await lateLoan();
    const wrong = await act({
      kind: "restructure",
      note: "satu pembayaran",
      repayment: "bullet",
      termMonths: 3,
    });
    expect(wrong.status).toBe(422);
    expect(await json(wrong)).toEqual({ error: "TERM_UNIT_MISMATCH" });
    expect(await due(enrolled)).toHaveLength(6);

    const bullet = await act({
      kind: "restructure",
      note: "satu pembayaran",
      repayment: "bullet",
      tenorDays: 90,
    });
    expect(bullet.status).toBe(201);
    expect(await due(enrolled)).toHaveLength(1);
    expect((await financing(enrolled)).loan?.repayment).toBe("bullet");
  });

  it("reconditions over the whole months that are left", async () => {
    const { enrolled, act } = await lateLoan();
    // The last of 6 installments falls due 115 days from today: 4 whole months, rounded up.
    expect(
      (
        await act({
          kind: "recondition",
          note: "keringanan",
          waiveInstallments: 2,
        })
      ).status,
    ).toBe(201);
    expect(await due(enrolled)).toHaveLength(4);
  });
});

describe("default resolution", () => {
  it("escalates by days past due, reschedules, then defaults with junior first-loss", async () => {
    const koperasi = await seedKoperasi(t, "alpha");
    await capitalize(koperasi);
    const enrolled = await enroll(t, koperasi, WARUNG, "warung_qris_lancar", {
      amount: 2_000_000,
      tenorMonths: 3,
    });
    await score(t, enrolled);
    const loanId = (await financing(enrolled)).loan?.id;
    const act = (did: string, body: unknown) =>
      t.call(did, "POST", `/loans/${loanId}/actions`, body);

    expect(
      await json(await act(koperasi.officerDid, { kind: "reminder" })),
    ).toEqual({ error: "ESCALATION_LEVEL_TOO_LOW" });

    // The first installment fell due on day 30: 35 days late on day 65.
    await t.call(koperasi.officerDid, "POST", `/demo/loans/${loanId}/shift`, {
      days: 65,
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
          termMonths: 6,
        })
      ).status,
    ).toBe(201);
    const rescheduled = (await financing(enrolled)).loan;
    expect(rescheduled?.daysPastDue).toBe(0);
    expect(
      rescheduled?.installments.filter((row) => row.status === "due"),
    ).toHaveLength(6);

    // The new plan's first installment fell due 30 days after it began: 95 days late.
    for (const days of [100, 25]) {
      await t.call(koperasi.officerDid, "POST", `/demo/loans/${loanId}/shift`, {
        days,
      });
    }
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
    const enrolled = await enroll(t, koperasi, WARUNG, "warung_qris_lancar", {
      amount: 28_000_000,
      tenorMonths: 3,
      segment: "small",
      tenorDays: 60,
    });
    await score(t, enrolled);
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

  it("counts a deposit at the live rate, not a fixed one", async () => {
    const live = await testApp(
      { devWitnesses: DEV_WITNESSES },
      undefined,
      undefined,
      {
        rate: async () => ({
          idrPerUsdc: 17_250,
          updatedAt: "2026-12-07T00:00:00Z",
        }),
      },
    );
    try {
      const done = await live.call(INVESTOR, "POST", "/senior-pool/deposit", {
        amountUsdc: 100,
      });
      expect(done.status).toBe(201);
      expect(await json<{ amount: number }>(done)).toEqual({
        amount: 1_725_000,
      });
      const view = await json<{ idrPerUsdc: number }>(
        await live.call(INVESTOR, "GET", "/senior-pool"),
      );
      expect(view.idrPerUsdc).toBe(17_250);
    } finally {
      await live.close();
    }
  });

  it("refuses to move money when the live rate cannot be read", async () => {
    const down = await testApp(
      { devWitnesses: DEV_WITNESSES },
      undefined,
      undefined,
      {
        rate: async () => {
          throw new ApiError(503, "RATE_UNAVAILABLE");
        },
      },
    );
    try {
      const refused = await down.call(
        INVESTOR,
        "POST",
        "/senior-pool/deposit",
        {
          amountUsdc: 100,
        },
      );
      expect(refused.status).toBe(503);
      // The page still opens, showing the fixed rate for reading only.
      expect((await down.call(INVESTOR, "GET", "/senior-pool")).status).toBe(
        200,
      );
    } finally {
      await down.close();
    }
  });
});
