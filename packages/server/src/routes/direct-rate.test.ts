/**
 * Level 1 in months, at a rate the first lender sets: a request takes 3 to 36
 * months, the first share fixes the yearly rate (7,5% to 12%) and the schedule,
 * and every later lender joins at that rate.
 */
import { loanTotals, toUnits } from "@lokartha/shared";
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
  directInstallments,
  directLoans,
  directWalletReservations,
} from "../db/schema";
import { directOverview } from "../services/direct-loans";
import { type TestApp, testApp } from "../test/app";
import { TEST_NOW_MS } from "../test/auth";
import {
  DIRECT_OVERRIDES,
  demoIdentity,
  giveMoney,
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
  termMonths: 12,
};

interface Loan {
  id: string;
  status: string;
  amount: number;
  aprBps: number | null;
  rateBounds: { min: number; max: number } | null;
  termMonths: number | null;
  tenorDays: number;
  everyDays: number;
  totalDue: number;
  lenderDue: number;
  outstanding: number;
  daysLate: number;
  lateFee: number;
  installments: Array<{
    seq: number;
    dueDate: string;
    principal: number;
    interest: number;
    paid: number;
  }>;
}

const json = async <T>(response: Response): Promise<T> =>
  (await response.json()) as T;
const balance = async (did: string): Promise<number> =>
  (await json<{ balance: number }>(await t.call(did, "GET", "/wallet")))
    .balance;

async function expectError(response: Response, status: number, error: string) {
  expect([response.status, await response.json()]).toEqual([status, { error }]);
}

async function ask(did: string, body: object = request): Promise<Response> {
  await verifyIdentity(t, did);
  return t.call(did, "POST", "/direct-loans", body);
}

/** A request that passed its income check and waits for lenders, with no rate yet. */
async function listed(did = WARUNG, body: object = request): Promise<Loan> {
  const response = await ask(did, body);
  expect(response.status).toBe(201);
  const { id } = await json<Loan>(response);
  return (await proveIncome(t, id)) as unknown as Loan;
}

const fund = async (
  id: string,
  amount: number,
  aprBps: number | undefined,
  did = LENDER,
) => {
  await demoIdentity(t, did);
  return t.call(did, "POST", `/direct-loans/${id}/fund`, {
    amount,
    riskAccepted: true,
    ...(aprBps === undefined ? {} : { aprBps }),
  });
};

const loanRow = async (id: string) => {
  const [row] = await t.db
    .select()
    .from(directLoans)
    .where(eq(directLoans.id, id));
  if (!row) throw new Error("no loan");
  return row;
};

describe("asking in months", () => {
  it("takes 25 months and stores them as 30-day months", async () => {
    const response = await ask(WARUNG, { ...request, termMonths: 25 });
    expect(response.status).toBe(201);
    const loan = await json<Loan>(response);
    expect(loan).toMatchObject({
      termMonths: 25,
      tenorDays: 750,
      everyDays: 30,
      aprBps: null,
      rateBounds: { min: 750, max: 1200 },
    });
    const row = await loanRow(loan.id);
    expect(row).toMatchObject({
      tenorDays: 750,
      installmentDays: 30,
      aprBps: null,
    });
  });

  it.each([3, 36])("takes the edge of %i months", async (termMonths) => {
    const response = await ask(`did:privy:edge-${termMonths}`, {
      ...request,
      termMonths,
    });
    expect(response.status).toBe(201);
    expect((await json<Loan>(response)).termMonths).toBe(termMonths);
  });

  it.each([
    ["2 months", { termMonths: 2 }],
    ["37 months", { termMonths: 37 }],
    ["a part of a month", { termMonths: 12.5 }],
    ["months as text", { termMonths: "12" }],
    ["no term", { termMonths: undefined }],
    ["a term in days", { termMonths: undefined, tenorDays: 360 }],
    ["a spacing", { everyDays: 7 }],
  ])("refuses %s", async (_name, patch) => {
    await expectError(
      await ask(WARUNG, { ...request, ...patch }),
      400,
      "INVALID_REQUEST",
    );
  });

  it("lists the request without a rate, quoting at most what the highest rate costs", async () => {
    const loan = await listed();
    expect(loan).toMatchObject({
      status: "open",
      aprBps: null,
      termMonths: 12,
      rateBounds: { min: 750, max: 1200 },
      installments: [],
    });
    // The most the borrower can owe: the 12-month annuity at 12%.
    expect(loan.totalDue).toBe(
      Number(loanTotals(toUnits(5_000_000), 1_200, 12).totalDue / 100n),
    );
    expect(loan.lenderDue).toBeGreaterThan(5_000_000);
    expect(loan.lenderDue).toBeLessThan(loan.totalDue);
  });
});

describe("the first lender sets the rate", () => {
  it("fixes the rate and the schedule with the first share", async () => {
    const loan = await listed();
    await giveMoney(t, LENDER, 5_000_000);
    const partial = await json<Loan>(await fund(loan.id, 2_000_000, 900));
    expect(partial).toMatchObject({
      status: "open",
      aprBps: 900,
      rateBounds: null,
      installments: [],
    });
    expect((await loanRow(loan.id)).aprBps).toBe(900);

    await giveMoney(t, SECOND, 3_000_000);
    const full = await json<Loan>(await fund(loan.id, 3_000_000, 900, SECOND));
    expect(full).toMatchObject({ status: "active", aprBps: 900 });
    expect(full.installments).toHaveLength(12);
    expect(full.totalDue).toBe(
      Number(loanTotals(toUnits(5_000_000), 900, 12).totalDue / 100n),
    );
  });

  it("holds a later lender to that rate", async () => {
    const loan = await listed();
    await giveMoney(t, LENDER, 2_000_000);
    await giveMoney(t, SECOND, 1_000_000);
    await fund(loan.id, 2_000_000, 900);
    await expectError(
      await fund(loan.id, 1_000_000, 1_000, SECOND),
      409,
      "RATE_MISMATCH",
    );
    // A share that names no rate does not join at the loan's either.
    await expectError(
      await fund(loan.id, 1_000_000, undefined, SECOND),
      409,
      "RATE_MISMATCH",
    );
    expect(await balance(SECOND)).toBe(1_000_000);
    expect((await loanRow(loan.id)).aprBps).toBe(900);
    expect((await fund(loan.id, 1_000_000, 900, SECOND)).status).toBe(200);
    expect(await balance(SECOND)).toBe(0);
  });

  it.each([
    ["700", 700],
    ["749", 749],
    ["1201", 1_201],
    ["a fraction", 900.5],
    ["none", undefined],
  ])("refuses a first share at a rate of %s", async (_name, aprBps) => {
    const loan = await listed();
    await giveMoney(t, LENDER, 5_000_000);
    await expectError(
      await fund(loan.id, 5_000_000, aprBps),
      422,
      "RATE_OUT_OF_RANGE",
    );
    expect(await balance(LENDER)).toBe(5_000_000);
    expect((await loanRow(loan.id)).aprBps).toBeNull();
    // Nothing was recorded, so a valid rate still sets it.
    expect((await fund(loan.id, 5_000_000, 750)).status).toBe(200);
    expect((await loanRow(loan.id)).aprBps).toBe(750);
  });

  it("lets the edges of the range through", async () => {
    const low = await listed(WARUNG);
    await giveMoney(t, LENDER, 5_000_000);
    expect((await fund(low.id, 5_000_000, 750)).status).toBe(200);
    // A funded loan no longer blocks the borrower's next request.
    const high = await listed(WARUNG);
    await giveMoney(t, SECOND, 5_000_000);
    expect((await fund(high.id, 5_000_000, 1_200, SECOND)).status).toBe(200);
  });

  it("records exactly one of two first shares at different rates", async () => {
    const loan = await listed();
    await giveMoney(t, LENDER, 2_000_000);
    await giveMoney(t, SECOND, 2_000_000);
    await demoIdentity(t, LENDER);
    await demoIdentity(t, SECOND);
    const responses = await Promise.all([
      fund(loan.id, 2_000_000, 900),
      fund(loan.id, 2_000_000, 1_000, SECOND),
    ]);
    const statuses = responses.map((response) => response.status).sort();
    expect(statuses).toEqual([200, 409]);
    const loser = responses.findIndex((response) => response.status === 409);
    const loserBody = await responses[loser]?.json();
    expect(loserBody).toEqual({ error: "RATE_MISMATCH" });
    // The loser keeps their saldo and has no share; the winner's rate stands.
    const loserDid = loser === 0 ? LENDER : SECOND;
    const winnerDid = loser === 0 ? SECOND : LENDER;
    expect(await balance(loserDid)).toBe(2_000_000);
    expect(await balance(winnerDid)).toBe(0);
    expect((await loanRow(loan.id)).aprBps).toBe(loser === 0 ? 1_000 : 900);
  });
});

describe("the schedule of a monthly loan", () => {
  /** An open loan of this size and term, as scoring would have listed it. */
  async function openLoan(
    did: string,
    principal: number,
    months: number,
  ): Promise<string> {
    await t.call(did, "GET", "/me");
    const borrowerUserId = await t.userId(did);
    const [row] = await t.db
      .insert(directLoans)
      .values({
        borrowerUserId,
        businessName: "Warung Bu Sari",
        purpose: "Tambah stok",
        requested: principal,
        principal,
        aprBps: null,
        tenorDays: months * 30,
        installmentDays: 30,
        status: "open",
        incomeClaimId: `claim-${did}-${principal}-${months}`,
        score: 88,
        grade: "A",
        rulesVersion: "test",
        verifiedAt: new Date(TEST_NOW_MS),
        acceptedAt: new Date(TEST_NOW_MS),
        listedAt: new Date(TEST_NOW_MS),
      })
      .returning({ id: directLoans.id });
    if (!row) throw new Error("no loan");
    return row.id;
  }

  const cases: Array<[number, number, number]> = [
    [2_000_000, 750, 3],
    [5_000_000, 900, 12],
    [7_350_000, 1_200, 7],
    [25_000_000, 750, 25],
    [25_000_000, 1_200, 36],
    [2_123_400, 987, 29],
  ];

  it.each(cases)(
    "adds up exactly to the contract's total due (%i at %i bps over %i months)",
    async (principal, aprBps, months) => {
      const id = await openLoan(`did:privy:b-${principal}`, principal, months);
      await giveMoney(t, LENDER, principal);
      const response = await fund(id, principal, aprBps);
      expect(response.status).toBe(200);
      const rows = await t.db
        .select()
        .from(directInstallments)
        .where(eq(directInstallments.loanId, id));
      expect(rows).toHaveLength(months);
      const owed = rows.reduce((a, r) => a + r.principal + r.interest, 0);
      expect(BigInt(owed) * 100n).toBe(
        loanTotals(toUnits(principal), aprBps, months).totalDue,
      );
      expect(rows.reduce((a, r) => a + r.principal, 0)).toBe(principal);
      expect(rows.every((r) => Number.isInteger(r.interest))).toBe(true);
      const view = await json<Loan>(response);
      expect(view.totalDue).toBe(owed);
    },
  );

  it("owes the lenders what DirectLoanBook says they are owed", async () => {
    const id = await openLoan("did:privy:b-lenders", 5_000_000, 12);
    await giveMoney(t, LENDER, 5_000_000);
    const view = await json<Loan>(await fund(id, 5_000_000, 900));
    const interestUnits = loanTotals(toUnits(5_000_000), 900, 12).totalInterest;
    const platform = (interestUnits * 150n + 450n) / 900n;
    const exact = loanTotals(toUnits(5_000_000), 900, 12).totalDue - platform;
    expect(view.lenderDue).toBe(Number(exact / 100n));
  });
});

describe("lateness in 30-day months", () => {
  it("is on time on day 30 and 5 days late on day 35 with nothing paid", async () => {
    const loan = await listed();
    await giveMoney(t, LENDER, 5_000_000);
    expect((await fund(loan.id, 5_000_000, 900)).status).toBe(200);
    const userId = await t.userId(WARUNG);
    const day = 86_400_000;
    const at = async (days: number) =>
      (await directOverview(t.db, userId, TEST_NOW_MS + days * day))
        .borrowing[0] as Loan;
    const [first] = (await at(0)).installments;
    expect(first?.dueDate).toBe("2026-12-21");
    expect(await at(30)).toMatchObject({ daysLate: 0, lateFee: 0 });
    const late = await at(35);
    expect(late.daysLate).toBe(5);
    expect(late.lateFee).toBeGreaterThan(0);
  });
});

describe("a reservation and the rate", () => {
  it("leaves the loan with no rate when a lapsed reservation was never used", async () => {
    const loan = await listed();
    const lender = await t.userId(LENDER);
    await t.db.insert(directWalletReservations).values({
      loanId: loan.id,
      lenderUserId: lender,
      amount: 1_000_000,
      aprBps: 1_100,
      expiresAt: new Date(TEST_NOW_MS - 1_000),
    });
    expect((await loanRow(loan.id)).aprBps).toBeNull();
    await giveMoney(t, SECOND, 5_000_000);
    // Nobody holds a rate: the next lender names theirs.
    expect((await fund(loan.id, 2_000_000, 800, SECOND)).status).toBe(200);
    expect((await loanRow(loan.id)).aprBps).toBe(800);
  });

  it("binds another lender while it is live", async () => {
    const loan = await listed();
    const lender = await t.userId(LENDER);
    await t.db.insert(directWalletReservations).values({
      loanId: loan.id,
      lenderUserId: lender,
      amount: 1_000_000,
      aprBps: 1_100,
      expiresAt: new Date(TEST_NOW_MS + 600_000),
    });
    await giveMoney(t, SECOND, 5_000_000);
    await expectError(
      await fund(loan.id, 2_000_000, 800, SECOND),
      409,
      "RATE_MISMATCH",
    );
    expect((await fund(loan.id, 2_000_000, 1_100, SECOND)).status).toBe(200);
    expect((await loanRow(loan.id)).aprBps).toBe(1_100);
  });
});
