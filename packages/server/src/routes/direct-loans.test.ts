/** Level 1: a verified business asks, proves income, is funded by one or more lenders and repays. */
import { addDays } from "@lokartha/shared";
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
import {
  auditLog,
  directInstallments,
  directLoans,
  walletTransfers,
} from "../db/schema";
import { ApiError } from "../errors";
import { type TestApp, testApp } from "../test/app";
import { signTestToken, TEST_NOW_S } from "../test/auth";
import {
  DIRECT_OVERRIDES,
  demoIdentity,
  giveMoney,
  holderName,
  proveIncome,
  sample,
  stubProviders,
  verifyIdentity,
  xenditWebhook,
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
  termMonths: 4,
};

/** What a first lender names; everyone after joins at it. */
const RATE = 900;

interface Loan {
  id: string;
  status: string;
  amount: number;
  requested: number;
  funded: number;
  aprBps: number | null;
  rateBounds: { min: number; max: number } | null;
  termMonths: number | null;
  totalDue: number;
  lenderDue: number;
  lateFee: number;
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
  filled: Loan[];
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

/** Funds as an identity-checked lender who accepts the risk. */
const fund = async (id: string, amount: number, did = LENDER) => {
  await demoIdentity(t, did);
  return t.call(did, "POST", `/direct-loans/${id}/fund`, {
    amount,
    aprBps: RATE,
    riskAccepted: true,
  });
};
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

describe("the identity check", () => {
  it("sends the user back to PUBLIC_APP_URL, whatever address the page was opened at", async () => {
    const sent: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      sent.push(String(init?.body));
      return Response.json({
        session_id: "sess-1",
        url: "https://verify.didit.me/s/1",
        status: "Not Started",
      });
    });
    const tunnel = "https://lama.ngrok-free.dev";
    const response = await t.app.request("/identity/session", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${await signTestToken(WARUNG, { nowS: TEST_NOW_S })}`,
        "Content-Type": "application/json",
        Origin: tunnel,
      },
      body: JSON.stringify({ returnUrl: `${tunnel}/beranda?kyc=done` }),
    });
    expect(response.status).toBe(201);
    expect(JSON.parse(sent[0] ?? "{}").callback).toBe(
      "https://lokartha.test/beranda?kyc=done",
    );
  });
});

describe("an identity check whose webhook never arrived", () => {
  const decision = (vendor: string, status = "Approved") => ({
    session_id: "x",
    status,
    vendor_data: vendor,
    id_verifications: [
      { status, full_name: holderName(), document_number: "3201010101010001" },
    ],
  });
  const start = async () => {
    stubProviders({
      "verification.didit.me/v3/session/": {
        session_id: "sess-last",
        url: "https://verify.didit.me/s/1",
        status: "Not Started",
      },
    });
    expect((await t.call(WARUNG, "POST", "/identity/session", {})).status).toBe(
      201,
    );
    vi.restoreAllMocks();
  };
  const status = async (path = "/identity") =>
    ((await (await t.call(WARUNG, "GET", path)).json()) as { status: string })
      .status;

  it("asks Didit and records an approved check", async () => {
    await start();
    const me = `direct:${await t.userId(WARUNG)}`;
    stubProviders({ "/session/sess-last/decision/": decision(me) });
    expect(await status()).toBe("verified");
  });

  it("counts the check Didit sent the browser back from, even an earlier one", async () => {
    await start();
    const me = `direct:${await t.userId(WARUNG)}`;
    stubProviders({
      "/session/sess-early/decision/": decision(me),
      "/session/sess-last/decision/": decision(me, "In Progress"),
    });
    expect(await status("/identity?session=sess-early")).toBe("verified");
  });

  it("ignores a check started for someone else", async () => {
    await start();
    stubProviders({
      "/session/sess-other/decision/": decision("direct:someone-else"),
      "/session/sess-last/decision/": decision("x", "In Progress"),
    });
    expect(await status("/identity?session=sess-other")).toBe("pending");
  });
});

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
    ["too short", { termMonths: 2 }],
    ["a mistyped term of more than three years", { termMonths: 37 }],
    ["a term in days", { termMonths: undefined, tenorDays: 360 }],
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

  it("takes a term of any whole number of months, such as a year", async () => {
    await verifyIdentity(t, WARUNG);
    const response = await t.call(WARUNG, "POST", "/direct-loans", {
      ...request,
      termMonths: 12,
    });
    expect(response.status).toBe(201);
    expect(await json<Loan>(response)).toMatchObject({
      termMonths: 12,
      tenorDays: 360,
    });
  });

  it("allows one request being prepared or collecting at a time", async () => {
    await apply();
    await expectError(
      await t.call(WARUNG, "POST", "/direct-loans", request),
      409,
      "LOAN_ALREADY_OPEN",
    );
  });

  it("lets a borrower ask again once the first loan is funded, and tells lenders", async () => {
    const first = await listed();
    await giveMoney(t, LENDER, 5_000_000);
    expect(await json<Loan>(await fund(first.id, 5_000_000))).toMatchObject({
      status: "active",
    });

    // Funded loans no longer block a new request.
    const second = await listed();
    const seen = (await overview(LENDER)).open.find(
      (row) => row.id === second.id,
    ) as (Loan & { otherLoans: object }) | undefined;
    expect(seen?.otherLoans).toEqual({
      running: 1,
      runningAmount: 5_000_000,
      defaulted: 0,
      repaid: 0,
    });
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
  it("scores the request by the PRD rules and lists it with no rate yet", async () => {
    const scored = await listed();
    expect(scored).toMatchObject({
      status: "open",
      grade: "A",
      // The first lender names the rate; the grade no longer prices it.
      aprBps: null,
      rateBounds: { min: 750, max: 1200 },
      termMonths: 4,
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

  it("needs a recent statement of six months", async () => {
    const { id } = await apply();
    const { statement } = sample();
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
    // Four months are no longer enough.
    const from = addDays(statement.periodEnd, -120);
    const short = {
      ...statement,
      periodStart: from,
      transactions: statement.transactions.filter((row) => row.date >= from),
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

  it("has no public record while the loan is not on the book", async () => {
    const loan = await listed();
    const response = await t.call(
      LENDER,
      "GET",
      `/direct-loans/${loan.id}/public-record`,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      available: false,
      record: null,
      events: [],
    });
  });

  it("lets another lender look at a request that is already full, not fund it", async () => {
    const loan = await listed();
    await giveMoney(t, LENDER, 5_000_000);
    await giveMoney(t, SECOND, 1_000_000);
    expect((await overview(SECOND)).filled).toEqual([]);

    await fund(loan.id, 5_000_000);
    const seen = (await overview(SECOND)).filled;
    expect(seen.map((row) => row.id)).toEqual([loan.id]);
    expect(seen[0]).toMatchObject({ status: "active", funded: 5_000_000 });
    // It is no longer open to fund, and the borrower does not see their own here.
    expect((await overview(SECOND)).open).toEqual([]);
    expect((await overview(WARUNG)).filled).toEqual([]);
    expect((await fund(loan.id, 1_000_000, SECOND)).status).not.toBe(200);
  });

  it("splits the loan into one installment a month, 30 days apart", async () => {
    const { id } = await apply(WARUNG, { ...request, termMonths: 3 });
    const loan = (await proveIncome(t, id)) as unknown as Loan & {
      everyDays: number;
    };
    expect(loan.everyDays).toBe(30);
    await giveMoney(t, LENDER, loan.amount);
    const full = await json<Loan>(await fund(loan.id, loan.amount));
    expect(full.status).toBe("active");
    expect(full.installments).toHaveLength(3);
    const [row] = await t.db
      .select({ days: directLoans.installmentDays })
      .from(directLoans)
      .where(eq(directLoans.id, id));
    expect(row?.days).toBe(30);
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
    // The borrower's account is a borrower, so it cannot fund at all (own loan included).
    await expectError(
      await fund(loan.id, 1_000_000, WARUNG),
      403,
      "WRONG_ROLE",
    );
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
    // Lenders get the principal and their interest; the platform keeps its part.
    expect((await balance(LENDER)) + (await balance(SECOND))).toBe(
      loan.lenderDue,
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

    it("charges 0,1% a day on the late installment and pays it to lenders", async () => {
      const loan = await overdue(3);
      const [first] = loan.installments;
      if (!first) throw new Error("no schedule");
      const due = first.principal + first.interest;
      expect(loan.lateFee).toBe(Math.floor((due * 3) / 1000));

      const after = await json<Loan>(await pay(loan.id, due + loan.lateFee));
      expect(after).toMatchObject({
        status: "active",
        lateFee: 0,
        daysLate: 0,
      });
      expect(after.installments[0]?.status).toBe("paid");
      expect((await balance(LENDER)) + (await balance(SECOND))).toBe(
        due + loan.lateFee,
      );
    });

    it("stays open until the late fee is paid too", async () => {
      const loan = await overdue(3);
      await giveMoney(t, WARUNG, 500_000);
      const short = await json<Loan>(await pay(loan.id, loan.outstanding));
      expect(short.status).toBe("active");
      const done = await json<Loan>(
        await pay(loan.id, short.outstanding + short.lateFee),
      );
      expect(done).toMatchObject({ status: "repaid", lateFee: 0 });
    });

    it("shows how late a loan is within 90 days", async () => {
      expect(await overdue(8)).toMatchObject({ status: "active", daysLate: 8 });
    });

    it("declares default after 90 days, and clears the flag once paid off", async () => {
      // Months apart: the later installments are late for less, so go far enough
      // back that the fee reaches its cap.
      const loan = await overdue(150);
      expect(loan.status).toBe("defaulted");
      // Default changes the status only: the lenders are still owed their interest.
      expect(loan.outstanding).toBe(loan.totalDue);
      expect(loan.installments.every((row) => row.interest > 0)).toBe(true);
      // The late fee stops at 5% of the loan.
      expect(loan.lateFee).toBe(250_000);
      // Money paid late still reaches the lenders; the rest is topped up.
      await giveMoney(t, WARUNG, loan.totalDue + loan.lateFee - loan.amount);
      const paid = await json<Loan>(
        await pay(loan.id, loan.outstanding + loan.lateFee),
      );
      expect(paid.status).toBe("repaid");
      const again = await apply();
      expect(await proveIncome(t, again.id)).toMatchObject({
        status: "open",
        rejectReason: null,
      });
    });
  });
});

describe("agreeing before anything happens", () => {
  /** A scored request whose offer is not answered yet. */
  async function offered(): Promise<Loan> {
    const { id } = await apply();
    return (await proveIncome(t, id, { offerOnly: true })) as unknown as Loan;
  }
  const accept = (id: string, did = WARUNG) =>
    t.call(did, "POST", `/direct-loans/${id}/accept`, { accept: true });

  it("shows the offer to the borrower only, until it is accepted", async () => {
    const loan = await offered();
    expect(loan).toMatchObject({ status: "offered", grade: "A" });
    expect(loan.totalDue).toBeGreaterThan(loan.amount);
    expect((await overview(LENDER)).open).toEqual([]);
    await giveMoney(t, LENDER, 1_000_000);
    await expectError(await fund(loan.id, 1_000_000), 409, "LOAN_NOT_OPEN");

    await expectError(await accept(loan.id, LENDER), 404, "NOT_FOUND");
    expect(await json<Loan>(await accept(loan.id))).toMatchObject({
      status: "open",
    });
    expect((await overview(LENDER)).open).toHaveLength(1);
    await expectError(await accept(loan.id), 409, "LOAN_NOT_OPEN");
    const rows = await t.admin.select().from(auditLog);
    expect(
      rows.find((row) => row.action === "direct_loan.offer_accepted")?.meta,
    ).toMatchObject({ grade: "A", aprBps: null, tenorDays: 120 });
  });

  it("lets the borrower turn the offer down", async () => {
    const loan = await offered();
    expect((await cancel(loan.id)).status).toBe(200);
    await expectError(await accept(loan.id), 409, "LOAN_NOT_OPEN");
  });

  it("needs a plain yes", async () => {
    const loan = await offered();
    await expectError(
      await t.call(WARUNG, "POST", `/direct-loans/${loan.id}/accept`, {}),
      400,
      "INVALID_REQUEST",
    );
  });

  it("takes no money from a lender who has not accepted the risk", async () => {
    const loan = await listed();
    await giveMoney(t, LENDER, 1_000_000);
    await demoIdentity(t, LENDER);
    await expectError(
      await t.call(LENDER, "POST", `/direct-loans/${loan.id}/fund`, {
        amount: 1_000_000,
      }),
      409,
      "CONSENT_REQUIRED",
    );
    expect(await balance(LENDER)).toBe(1_000_000);
    await fund(loan.id, 1_000_000);
    const rows = await t.admin.select().from(auditLog);
    expect(
      rows.find((row) => row.action === "direct_loan.funded")?.meta,
    ).toMatchObject({ riskAccepted: true });
  });
});

describe("repaying on the payment page", () => {
  const page = {
    id: "inv-repay",
    invoice_url: "https://checkout.test/inv-repay",
    status: "PENDING",
  };
  async function running(): Promise<Loan> {
    const loan = await listed();
    await giveMoney(t, LENDER, 5_000_000);
    return json<Loan>(await fund(loan.id, 5_000_000));
  }
  async function ask(id: string, amount: number, did = WARUNG) {
    stubProviders({ "/v2/invoices": page });
    const response = await t.call(
      did,
      "POST",
      `/direct-loans/${id}/payments/checkout`,
      { amount, returnUrl: "https://lokartha.test/apply" },
    );
    vi.restoreAllMocks();
    return response;
  }
  async function referenceOf(id: string) {
    const [row] = await t.db
      .select()
      .from(walletTransfers)
      .where(eq(walletTransfers.id, id));
    return row?.referenceId ?? "";
  }
  const paidPage = (referenceId: string, amount: number) =>
    xenditWebhook(t, {
      id: page.id,
      external_id: referenceId,
      status: "PAID",
      paid_amount: amount,
    });
  const firstDue = (loan: Loan) =>
    (loan.installments[0]?.principal ?? 0) +
    (loan.installments[0]?.interest ?? 0);

  it("pays the loan as soon as the page is paid, once", async () => {
    const loan = await running();
    const due = firstDue(loan);
    const response = await ask(loan.id, due);
    expect(response.status).toBe(201);
    const made = await json<{ id: string; paymentUrl: string; amount: number }>(
      response,
    );
    expect(made).toMatchObject({ paymentUrl: page.invoice_url, amount: due });
    expect((await overview(WARUNG)).borrowing[0]?.installments[0]?.paid).toBe(
      0,
    );

    const ref = await referenceOf(made.id);
    await paidPage(ref, due);
    await paidPage(ref, due);
    const [after] = (await overview(WARUNG)).borrowing;
    expect(after?.installments[0]?.status).toBe("paid");
    expect(await balance(WARUNG)).toBe(5_000_000);
    expect(await balance(LENDER)).toBe(due);
  });

  it("also pays it when only a later check finds the page paid", async () => {
    const loan = await running();
    const due = firstDue(loan);
    await ask(loan.id, due);
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json({ status: "SETTLED", paid_amount: due }),
    );
    expect(await balance(WARUNG)).toBe(5_000_000);
    expect(await balance(LENDER)).toBe(due);
  });

  it("asks for no more than is owed", async () => {
    const loan = await running();
    const made = await json<{ amount: number }>(await ask(loan.id, 20_000_000));
    expect(made.amount).toBe(loan.totalDue);
  });

  it("keeps the money as saldo when the loan is already paid off", async () => {
    const loan = await running();
    const due = firstDue(loan);
    const made = await json<{ id: string }>(await ask(loan.id, due));
    await giveMoney(t, WARUNG, 100_000);
    await pay(loan.id, loan.totalDue);
    const before = await balance(WARUNG);
    await paidPage(await referenceOf(made.id), due);
    expect(await balance(WARUNG)).toBe(before + due);
  });

  it("is for the borrower of a running loan only", async () => {
    const loan = await running();
    await expectError(await ask(loan.id, 100_000, LENDER), 404, "NOT_FOUND");
    const open = await apply(SECOND);
    await expectError(
      await ask(open.id, 100_000, SECOND),
      409,
      "LOAN_NOT_ACTIVE",
    );
  });
});
