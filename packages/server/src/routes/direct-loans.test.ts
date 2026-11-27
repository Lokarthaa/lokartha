/** Level 1: a verified business asks, proves income, is funded by one or more lenders and repays. */
import { addDays, generatePersona } from "@lokartha/shared";
import { eq } from "drizzle-orm";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { auditLog, directInstallments, directLoans } from "../db/schema";
import { ApiError } from "../errors";
import { type TestApp, testApp } from "../test/app";
import {
  DIRECT_OVERRIDES,
  giveMoney,
  holderName,
  proveIncome,
  verifyIdentity,
} from "../test/direct";

let t: TestApp;
beforeAll(async () => {
  t = await testApp(DIRECT_OVERRIDES);
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
});
afterEach(() => {
  vi.restoreAllMocks();
});

const WARUNG = "did:privy:warung";
const LENDER = "did:privy:lender";
const SECOND = "did:privy:second";

const request = {
  businessName: "Warung Bu Sari",
  purpose: "Tambah stok dagangan",
  amount: 5_000_000,
  tenorDays: 28,
};

interface Loan {
  id: string;
  status: string;
  amount: number;
  requested: number;
  funded: number;
  aprBps: number;
  totalDue: number;
  outstanding: number;
  grade: string | null;
  score: number | null;
  dscr: number | null;
  monthlyIncome: number | null;
  rejectReason: string | null;
  myShare: number;
  received: number;
  daysLate: number;
  installments: Array<{
    seq: number;
    principal: number;
    interest: number;
    paid: number;
    status: string;
  }>;
}
interface Overview {
  borrowing: Loan[];
  open: Loan[];
  lending: Loan[];
}

const json = async <T>(response: Response): Promise<T> =>
  (await response.json()) as T;

async function overview(did: string): Promise<Overview> {
  const response = await t.call(did, "GET", "/direct-loans");
  expect(response.status).toBe(200);
  return json<Overview>(response);
}

const balance = async (did: string): Promise<number> =>
  (await json<{ balance: number }>(await t.call(did, "GET", "/wallet")))
    .balance;

async function apply(did = WARUNG, body: object = request): Promise<Loan> {
  await verifyIdentity(t, did);
  const response = await t.call(did, "POST", "/direct-loans", body);
  expect(response.status).toBe(201);
  return json<Loan>(response);
}

/** A request that passed its income check and waits for lenders. */
async function listed(did = WARUNG): Promise<Loan> {
  const { id } = await apply(did);
  return (await proveIncome(t, id)) as unknown as Loan;
}

const fund = (id: string, amount: number, did = LENDER) =>
  t.call(did, "POST", `/direct-loans/${id}/fund`, { amount });
const pay = (id: string, amount: number, did = WARUNG) =>
  t.call(did, "POST", `/direct-loans/${id}/payments`, { amount });
const cancel = (id: string, did = WARUNG) =>
  t.call(did, "POST", `/direct-loans/${id}/cancel`, {});

async function expectError(response: Response, status: number, error: string) {
  expect([response.status, await response.json()]).toEqual([status, { error }]);
}

/** The API error code a service call fails with. */
const code = (promise: Promise<unknown>) =>
  promise.then(
    () => "accepted",
    (error: unknown) =>
      error instanceof ApiError ? error.code : String(error),
  );

describe("asking for a loan", () => {
  it("needs a verified identity first", async () => {
    await expectError(
      await t.call(WARUNG, "POST", "/direct-loans", request),
      409,
      "EKYC_REQUIRED",
    );
  });

  it("waits for proof of income, hidden from lenders", async () => {
    const created = await apply();
    expect(created).toMatchObject({
      status: "verifying",
      requested: request.amount,
      funded: 0,
      grade: null,
      score: null,
      installments: [],
    });
    expect((await overview(WARUNG)).borrowing).toEqual([created]);
    expect((await overview(LENDER)).open).toEqual([]);
    await giveMoney(t, LENDER, 1_000_000);
    await expectError(await fund(created.id, 1_000_000), 409, "LOAN_NOT_OPEN");
  });

  it.each([
    ["too little", { amount: 1_999_999 }],
    ["too much", { amount: 25_000_001 }],
    ["fractions of a Rupiah", { amount: 5_000_000.5 }],
    ["too short", { tenorDays: 13 }],
    ["too long", { tenorDays: 91 }],
    ["no business name", { businessName: "  " }],
    ["no purpose", { purpose: "" }],
  ])("refuses %s", async (_name, patch) => {
    await verifyIdentity(t, WARUNG);
    await expectError(
      await t.call(WARUNG, "POST", "/direct-loans", { ...request, ...patch }),
      400,
      "INVALID_REQUEST",
    );
  });

  it("allows one unfinished loan at a time", async () => {
    await apply();
    await expectError(
      await t.call(WARUNG, "POST", "/direct-loans", request),
      409,
      "LOAN_ALREADY_OPEN",
    );
  });

  it("shows lenders nothing that identifies the borrower", async () => {
    await listed();
    const text = await (await t.call(LENDER, "GET", "/direct-loans")).text();
    expect(text).not.toContain(WARUNG);
    expect(text).not.toContain(await t.userId(WARUNG));
    expect(text).not.toContain(holderName());
    expect(text).not.toContain("3201010101010001");
  });
});

describe("proof of income and score", () => {
  it("scores the request by the PRD rules and lists it at its grade's rate", async () => {
    const scored = await listed();
    expect(scored).toMatchObject({
      status: "open",
      grade: "A",
      aprBps: 900,
      amount: request.amount,
      rejectReason: null,
    });
    expect(scored.score).toBeGreaterThanOrEqual(80);
    expect(scored.dscr).toBeGreaterThanOrEqual(1.3);
    expect(scored.monthlyIncome).toBeGreaterThan(0);
    expect((await overview(LENDER)).open).toEqual([scored]);
  });

  it("refuses a statement whose cash flow cannot carry the loan", async () => {
    await verifyIdentity(t, WARUNG, holderName("warung_tanpa_qris"));
    const created = await json<Loan>(
      await t.call(WARUNG, "POST", "/direct-loans", request),
    );
    const scored = await proveIncome(t, created.id, {
      shop: "warung_tanpa_qris",
    });
    expect(scored).toMatchObject({
      status: "rejected",
      rejectReason: "DSCR_TOO_LOW",
    });
    expect((await overview(LENDER)).open).toEqual([]);
    // A refused request is finished: the borrower may ask again.
    await apply();
  });

  it("refuses an account that is not in the borrower's name", async () => {
    await verifyIdentity(t, WARUNG, "NAMA ORANG LAIN SEKALI");
    const created = await json<Loan>(
      await t.call(WARUNG, "POST", "/direct-loans", request),
    );
    expect(await proveIncome(t, created.id)).toMatchObject({
      status: "rejected",
      grade: "D",
      rejectReason: "ANOMALY",
    });
  });

  it("refuses a bank account another borrower already used", async () => {
    await listed();
    const second = await apply(SECOND);
    expect(await proveIncome(t, second.id)).toMatchObject({
      status: "rejected",
      rejectReason: "ANOMALY",
    });
  });

  it("rejects a proof made for another request", async () => {
    const first = await apply();
    const [refs] = await t.db
      .select()
      .from(directLoans)
      .where(eq(directLoans.id, first.id));
    if (!refs) throw new Error("no loan");
    const other = await apply(SECOND);
    expect(await code(proveIncome(t, other.id, { refs }))).toBe(
      "WRONG_APPLICATION",
    );
  });

  it("needs a recent statement of at least three months", async () => {
    const { id } = await apply();
    const { statement } = generatePersona("warung_qris_lancar", 1);
    const { accountOpenedAt: _opened, ...base } = statement;
    const old = {
      ...base,
      periodStart: addDays(base.periodStart, -40),
      periodEnd: addDays(base.periodEnd, -40),
      transactions: base.transactions.map((row) => ({
        ...row,
        date: addDays(row.date, -40),
      })),
    };
    expect(await code(proveIncome(t, id, { payload: old }))).toBe("STALE_DATA");
    const short = {
      ...statement,
      periodStart: "2026-09-15",
      transactions: statement.transactions.filter(
        (row) => row.date >= "2026-09-15",
      ),
    };
    expect(await code(proveIncome(t, id, { payload: short }))).toBe(
      "INCOMPLETE_BANK_EVIDENCE",
    );
  });

  it("scores a request once", async () => {
    const { id } = await apply();
    await proveIncome(t, id);
    expect(await code(proveIncome(t, id))).toBe("INCOME_ALREADY_VERIFIED");
  });

  it("offers no way to submit a proof by hand", async () => {
    const { id } = await apply();
    const response = await t.call(
      WARUNG,
      "POST",
      `/direct-loans/${id}/proofs`,
      { proof: {} },
    );
    expect(response.status).toBe(404);
  });

  it("ignores a bank callback without its token", async () => {
    const { id } = await apply();
    const response = await t.call(
      null,
      "POST",
      `/webhooks/reclaim-direct?loan=${id}&token=wrong`,
      {},
    );
    expect(response.status).toBe(404);
  });
});

describe("funding by one or more lenders", () => {
  it("collects shares and pays the borrower once complete", async () => {
    const loan = await listed();
    await giveMoney(t, LENDER, 3_000_000);
    await giveMoney(t, SECOND, 3_000_000);

    const partial = await json<Loan>(await fund(loan.id, 3_000_000));
    expect(partial).toMatchObject({
      status: "open",
      funded: 3_000_000,
      myShare: 3_000_000,
    });
    expect(await balance(LENDER)).toBe(0);
    expect(await balance(WARUNG)).toBe(0);

    const full = await json<Loan>(await fund(loan.id, 2_000_000, SECOND));
    expect(full).toMatchObject({
      status: "active",
      funded: 5_000_000,
      myShare: 2_000_000,
    });
    expect(full.installments).toHaveLength(4);
    expect(await balance(SECOND)).toBe(1_000_000);
    expect(await balance(WARUNG)).toBe(5_000_000);
    expect((await overview(LENDER)).lending[0]?.myShare).toBe(3_000_000);
    expect((await overview(LENDER)).open).toEqual([]);
  });

  it("refuses more than is needed, too little, or more than the wallet holds", async () => {
    const loan = await listed();
    await giveMoney(t, LENDER, 10_000_000);
    await expectError(await fund(loan.id, 5_000_001), 409, "FUNDING_EXCEEDED");
    await expectError(await fund(loan.id, 99_999), 400, "INVALID_REQUEST");
    await expectError(
      await fund(loan.id, 1_000_000, SECOND),
      409,
      "INSUFFICIENT_BALANCE",
    );
    await expectError(await fund(loan.id, 1_000_000, WARUNG), 409, "OWN_LOAN");
  });

  it("takes a small last share that completes the loan", async () => {
    const loan = await listed();
    await giveMoney(t, LENDER, 5_000_000);
    await fund(loan.id, 4_950_000);
    expect((await fund(loan.id, 50_000)).status).toBe(200);
  });

  it("never collects more than the loan when lenders press at once", async () => {
    const loan = await listed();
    await giveMoney(t, LENDER, 4_000_000);
    await giveMoney(t, SECOND, 4_000_000);
    const statuses = (
      await Promise.all([
        fund(loan.id, 4_000_000),
        fund(loan.id, 4_000_000, SECOND),
      ])
    ).map((response) => response.status);
    expect(statuses.sort()).toEqual([200, 409]);
    expect((await balance(LENDER)) + (await balance(SECOND))).toBe(4_000_000);
  });

  it("returns every share when the borrower withdraws an unfinished request", async () => {
    const loan = await listed();
    await giveMoney(t, LENDER, 1_000_000);
    await fund(loan.id, 1_000_000);
    await expectError(await cancel(loan.id, LENDER), 404, "NOT_FOUND");
    expect((await cancel(loan.id)).status).toBe(200);
    expect(await balance(LENDER)).toBe(1_000_000);
    await giveMoney(t, SECOND, 1_000_000);
    await expectError(
      await fund(loan.id, 1_000_000, SECOND),
      409,
      "LOAN_NOT_OPEN",
    );
  });

  it("cannot be withdrawn once paid out", async () => {
    const loan = await listed();
    await giveMoney(t, LENDER, 5_000_000);
    await fund(loan.id, 5_000_000);
    await expectError(await cancel(loan.id), 409, "LOAN_NOT_OPEN");
  });

  it("says nothing about a loan that does not exist", async () => {
    await expectError(await fund("not-a-uuid", 100_000), 404, "NOT_FOUND");
    await expectError(
      await fund("00000000-0000-4000-8000-000000000000", 100_000),
      404,
      "NOT_FOUND",
    );
  });
});

describe("repaying", () => {
  async function active(): Promise<Loan> {
    const loan = await listed();
    await giveMoney(t, LENDER, 3_000_000);
    await giveMoney(t, SECOND, 2_000_000);
    await fund(loan.id, 3_000_000);
    return json<Loan>(await fund(loan.id, 2_000_000, SECOND));
  }

  it("takes the payment from the wallet and splits it by share, to the rupiah", async () => {
    const loan = await active();
    const response = await pay(loan.id, 1_000_001);
    expect(response.status).toBe(200);
    expect(await balance(WARUNG)).toBe(5_000_000 - 1_000_001);
    const first = await balance(LENDER);
    const second = await balance(SECOND);
    expect(first + second).toBe(1_000_001);
    expect(Math.abs(first - 600_001)).toBeLessThanOrEqual(1);
    expect((await overview(LENDER)).lending[0]?.received).toBe(first);
  });

  it("closes the loan once everything is paid, never taking more", async () => {
    const loan = await active();
    await giveMoney(t, WARUNG, 200_000);
    const after = await json<Loan>(
      await pay(loan.id, loan.outstanding + 999_999),
    );
    expect(after).toMatchObject({ status: "repaid", outstanding: 0 });
    expect((await balance(LENDER)) + (await balance(SECOND))).toBe(
      loan.totalDue,
    );
    expect(await balance(WARUNG)).toBe(5_200_000 - loan.totalDue);
    await expectError(await pay(loan.id, 1_000), 409, "LOAN_NOT_ACTIVE");
  });

  it("refuses a payment the wallet cannot cover, or from anyone else", async () => {
    const loan = await active();
    await expectError(await pay(loan.id, 1_000, LENDER), 404, "NOT_FOUND");
    await expectError(await pay(loan.id, 0), 400, "INVALID_REQUEST");
    await pay(loan.id, 5_000_000);
    await expectError(await pay(loan.id, 100_000), 409, "INSUFFICIENT_BALANCE");
  });

  it("records every step in the audit log without amounts or names", async () => {
    const loan = await active();
    await pay(loan.id, 1_000);
    const rows = await t.admin.select().from(auditLog);
    const actions = new Set(rows.map((row) => row.action));
    for (const action of [
      "direct_loan.requested",
      "direct_loan.verified",
      "direct_loan.funded",
      "direct_loan.paid",
    ]) {
      expect(actions).toContain(action);
    }
    expect(JSON.stringify(rows.map((row) => row.meta))).not.toContain("Warung");
  });

  describe("late payment (PRD §7.2)", () => {
    /** Moves the schedule back so the first installment was due `days` ago. */
    async function overdue(days: number): Promise<Loan> {
      const loan = await active();
      const rows = await t.admin
        .select()
        .from(directInstallments)
        .where(eq(directInstallments.loanId, loan.id));
      const first = rows.find((row) => row.seq === 1);
      if (!first) throw new Error("no schedule");
      for (const row of rows) {
        const offset =
          (Date.parse(row.dueDate) - Date.parse(first.dueDate)) / 86_400_000;
        await t.admin
          .update(directInstallments)
          .set({ dueDate: addDays("2026-11-21", offset - days) })
          .where(eq(directInstallments.id, row.id));
      }
      const [after] = (await overview(WARUNG)).borrowing;
      if (!after) throw new Error("no loan");
      return after;
    }

    it("shows how late a loan is within 90 days", async () => {
      expect(await overdue(8)).toMatchObject({ status: "active", daysLate: 8 });
    });

    it("declares default after 90 days and refuses the borrower's next request", async () => {
      const loan = await overdue(91);
      expect(loan.status).toBe("defaulted");
      // Default changes the status only: the lenders are still owed their interest.
      expect(loan.outstanding).toBe(loan.totalDue);
      expect(loan.installments.every((row) => row.interest > 0)).toBe(true);
      // Money paid late still reaches the lenders; the interest is topped up.
      await giveMoney(t, WARUNG, loan.totalDue - loan.amount);
      const paid = await json<Loan>(await pay(loan.id, loan.outstanding));
      expect(paid.status).toBe("repaid");
      const again = await apply();
      expect(await proveIncome(t, again.id)).toMatchObject({
        status: "rejected",
        rejectReason: "DEFAULTED",
      });
    });
  });
});
