import { describe, expect, it } from "vitest";
import {
  agreedRate,
  atRate,
  type BorrowerStage,
  bankConnectPath,
  borrowerStage,
  contributionProblem,
  type DirectLoan,
  defaultContribution,
  expectedBack,
  fundedBadge,
  fundedStatus,
  journeySteps,
  lenderRateBps,
  lendingTotals,
  RATES,
  rateFromText,
  received,
  showWallet,
  simulateLoan,
  stillLent,
} from "./direct";

function loan(patch: Partial<DirectLoan>): DirectLoan {
  return {
    id: "l1",
    product: "cashflow",
    invoice: null,
    status: "open",
    businessName: "Warung Bu Sari",
    purpose: "Stok",
    amount: 5_000_000,
    aprBps: 1_200,
    tenorDays: 28,
    totalDue: 5_060_000,
    lenderDue: 5_050_000,
    lateFee: 0,
    fundingEndsAt: null,
    outstanding: 0,
    monthlyIncome: null,
    requested: 5_000_000,
    funded: 0,
    myShare: 0,
    received: 0,
    grade: null,
    score: null,
    dscr: null,
    rejectReason: null,
    daysLate: 0,
    createdAt: "2026-11-27T00:00:00.000Z",
    installments: [],
    ...patch,
  };
}

describe("borrowerStage", () => {
  it("asks for a loan when there is none", () => {
    expect(borrowerStage([], null)).toEqual({ stage: "apply" });
  });

  it("asks for proof of income right after applying", () => {
    const fresh = loan({ status: "verifying" });
    expect(borrowerStage([fresh], null)).toEqual({
      stage: "verify",
      loan: fresh,
    });
  });

  it("waits for a lender while the request is open", () => {
    const open = loan({ status: "open" });
    expect(borrowerStage([open], null)).toEqual({
      stage: "waiting",
      loan: open,
    });
  });

  it("shows repayments once funded", () => {
    const active = loan({ status: "active" });
    expect(borrowerStage([active], null)).toEqual({
      stage: "repaying",
      loan: active,
    });
  });

  it("celebrates the newest repaid loan until the borrower moves on", () => {
    const repaid = loan({ id: "r", status: "repaid" });
    expect(borrowerStage([repaid], null)).toEqual({
      stage: "repaid",
      loan: repaid,
    });
    expect(borrowerStage([repaid], "r")).toEqual({ stage: "apply" });
  });

  it("explains a refusal until the borrower moves on", () => {
    const refused = loan({
      id: "x",
      status: "rejected",
      rejectReason: "GRADE_D",
    });
    expect(borrowerStage([refused], null)).toEqual({
      stage: "rejected",
      loan: refused,
    });
    expect(borrowerStage([refused], "x")).toEqual({ stage: "apply" });
  });

  it("asks again after the borrower withdrew a request", () => {
    expect(borrowerStage([loan({ status: "cancelled" })], null)).toEqual({
      stage: "apply",
    });
  });

  it("prefers the unfinished loan over older ones", () => {
    const active = loan({ id: "a", status: "active" });
    const old = loan({ id: "o", status: "repaid" });
    expect(borrowerStage([old, active], null)).toEqual({
      stage: "repaying",
      loan: active,
    });
  });
});

describe("rates", () => {
  it("spans what lenders may ask", () => {
    expect(RATES).toEqual({ best: 750, worst: 1_200 });
  });
});

describe("received", () => {
  it("adds up what the borrower has paid back", () => {
    const row = (paid: number) => ({
      seq: 1,
      dueDate: "2026-12-04",
      principal: 1_000,
      interest: 10,
      paid,
      status: "due" as const,
    });
    expect(received(loan({ installments: [row(1_010), row(500)] }))).toBe(
      1_510,
    );
  });
});

describe("an offer waiting for an answer", () => {
  it("comes before waiting for lenders", () => {
    const offered = loan({ id: "n", status: "offered" });
    expect(borrowerStage([offered], null)).toEqual({
      stage: "offer",
      loan: offered,
    });
    expect(borrowerStage([loan({ status: "open" })], null).stage).toBe(
      "waiting",
    );
  });
});

describe("after agreeing", () => {
  it("waits for the buyer of an invoice", () => {
    expect(borrowerStage([loan({ status: "confirming" })], null).stage).toBe(
      "confirm",
    );
  });

  it("says when nobody filled the request in time, until dismissed", () => {
    const closed = loan({
      id: "u",
      status: "cancelled",
      rejectReason: "UNFILLED",
    });
    expect(borrowerStage([closed], null).stage).toBe("expired");
    expect(borrowerStage([closed], "u").stage).toBe("apply");
    expect(borrowerStage([loan({ status: "cancelled" })], null).stage).toBe(
      "apply",
    );
  });
});

describe("what a lender earns", () => {
  it("is their share of what lenders get, at the rate less the platform's", () => {
    const funded = loan({
      amount: 5_000_000,
      aprBps: 900,
      lenderDue: 5_050_000,
      myShare: 1_000_000,
    });
    expect(expectedBack(funded)).toBe(1_010_000);
    expect(lenderRateBps(900)).toBe(750);
  });
});

describe("funding amount", () => {
  it("suggests what is still needed, or the whole saldo if smaller", () => {
    expect(defaultContribution(5_000_000, 9_000_000)).toBe(5_000_000);
    expect(defaultContribution(5_000_000, 750_000)).toBe(750_000);
    expect(defaultContribution(5_000_000, 0)).toBe(0);
  });

  it.each([
    [0, 5_000_000, 1_000_000, "empty"],
    [99_999, 5_000_000, 1_000_000, "too_small"],
    [5_000_001, 5_000_000, 9_000_000, "too_much"],
    [2_000_000, 5_000_000, 1_000_000, "short_saldo"],
    [1_000_000, 5_000_000, 1_000_000, null],
    [50_000, 50_000, 60_000, null],
  ] as const)(
    "%i of %i with saldo %i is %s",
    (amount, left, saldo, problem) => {
      expect(contributionProblem(amount, left, saldo)).toBe(problem);
    },
  );
});

describe("what a lender sees", () => {
  it("counts only money still lent or repaid, not refunded requests", () => {
    expect(
      lendingTotals([
        loan({ status: "active", myShare: 1_000_000, received: 200_000 }),
        loan({ status: "cancelled", myShare: 3_000_000 }),
        loan({ status: "open", myShare: 500_000 }),
      ]),
    ).toEqual({ lent: 1_500_000, back: 200_000 });
  });

  it("counts only what is still out, so a repaid share is not counted again", () => {
    const base = { amount: 10_000_000, lenderDue: 10_800_000 };
    expect(
      stillLent([
        loan({
          ...base,
          status: "repaid",
          myShare: 10_000_000,
          received: 10_800_000,
        }),
        loan({
          ...base,
          status: "active",
          myShare: 10_000_000,
          received: 5_400_000,
        }),
        loan({ ...base, status: "open", myShare: 500_000 }),
        loan({ ...base, status: "cancelled", myShare: 3_000_000 }),
      ]),
    ).toBe(5_500_000);
  });

  it.each([
    ["open", "Menunggu terkumpul"],
    ["active", "Lancar"],
    ["repaid", "Lunas"],
    ["defaulted", "Macet"],
    ["cancelled", "Batal, uang kembali"],
  ] as const)("calls a %s loan %s", (status, label) => {
    expect(fundedStatus(status)).toBe(label);
  });

  it.each([
    ["active", 0, "stamp stamp-ok small"],
    ["active", 3, "stamp stamp-bad small"],
    ["defaulted", 95, "stamp stamp-bad small"],
    ["repaid", 0, "stamp stamp-done small"],
    ["open", 0, "tag"],
    ["cancelled", 0, "tag"],
  ] as const)("marks a %s loan %s days late with %s", (status, days, mark) => {
    expect(fundedBadge(status, days)).toBe(mark);
  });

  it("says how late a running loan is", () => {
    expect(fundedStatus("active", 3)).toBe("Telat 3 hari");
  });
});

describe("saldo", () => {
  const transfer = (id: string, status: "pending" | "succeeded") => ({
    id,
    kind: "topup" as const,
    status,
    amount: 10_000,
    qrString: "x",
    bank: null,
    accountHolder: null,
    accountLast4: null,
    failureCode: null,
    createdAt: "2026-11-27T00:00:00.000Z",
  });
  const wallet = (
    balance: number,
    transfers: ReturnType<typeof transfer>[],
  ) => ({
    balance,
    topupAvailable: true,
    entries: [],
    transfers,
  });

  it("stays out of the way of a borrower with no money yet", () => {
    expect(showWallet(wallet(0, []), "apply")).toBe(false);
    expect(showWallet(null, "repaying")).toBe(false);
  });

  it("appears once there is money, a movement, or a bill to pay", () => {
    expect(showWallet(wallet(1, []), "apply")).toBe(true);
    expect(showWallet(wallet(0, [transfer("a", "pending")]), "apply")).toBe(
      true,
    );
    expect(showWallet(wallet(0, []), "repaying")).toBe(true);
    expect(showWallet(wallet(0, []), "defaulted")).toBe(true);
  });
});

describe("connecting a bank", () => {
  it("goes through the app to the chosen bank and back to the form", () => {
    expect(
      bankConnectPath({
        bank: "CIMB Niaga",
        product: "invoice",
        origin: "http://localhost:3001",
      }),
    ).toBe(
      "/api/demo-proof?bank=CIMB+Niaga&product=invoice&return=http%3A%2F%2Flocalhost%3A3001%2Fpengajuan",
    );
  });
});

describe("the journey bar", () => {
  const labels = (
    product: "cashflow" | "invoice",
    stage: BorrowerStage["stage"],
  ) =>
    journeySteps(product, stage)?.map((step) => `${step.label}:${step.state}`);

  it("shows where a loan stands", () => {
    expect(labels("cashflow", "waiting")).toEqual([
      "Ajukan:done",
      "Setuju:done",
      "Terkumpul:now",
      "Cair:next",
      "Lunas:next",
    ]);
    expect(labels("cashflow", "verify")?.[0]).toBe("Ajukan:now");
    expect(labels("cashflow", "repaying")?.slice(-2)).toEqual([
      "Cair:done",
      "Lunas:now",
    ]);
    expect(labels("cashflow", "repaid")?.at(-1)).toBe("Lunas:done");
  });

  it("has the buyer's step for an invoice", () => {
    expect(labels("invoice", "confirm")).toContain("Pembeli:now");
    expect(labels("cashflow", "waiting")).not.toContain("Pembeli:done");
  });

  it("is left out when there is no loan on the way", () => {
    for (const stage of ["apply", "rejected", "expired"] as const) {
      expect(journeySteps("cashflow", stage)).toBeNull();
    }
  });
});

describe("simulateLoan", () => {
  const base = { amount: 5_000_000, months: 4, startDate: "2026-12-01" };

  it("lists every installment and adds up to the total", () => {
    const sim = simulateLoan({ ...base, aprBps: 1_200, lateDays: 0 });
    expect(sim.months).toHaveLength(4);
    expect(sim.months.reduce((sum, row) => sum + row.amount, 0)).toBe(
      sim.total,
    );
    expect(sim.cost).toBe(sim.total - 5_000_000);
    expect(sim.monthly).toBe(sim.months[0]?.amount);
    expect(sim.lateFee).toBe(0);
  });

  it("costs less at a lower rate", () => {
    const [a, b] = [900, 1_200].map(
      (aprBps) => simulateLoan({ ...base, aprBps, lateDays: 0 }).total,
    );
    expect(a).toBeLessThan(b as number);
  });

  it("charges 0,1% of the installment for each day late, and nothing on time", () => {
    const sim = simulateLoan({ ...base, aprBps: 1_200, lateDays: 3 });
    expect(sim.lateFee).toBe(Math.floor((sim.monthly * 3) / 1000));
    expect(sim.firstWithFee).toBe(sim.monthly + sim.lateFee);
    expect(simulateLoan({ ...base, aprBps: 1_200, lateDays: 0 }).lateFee).toBe(
      0,
    );
  });

  it("stops at fourteen days, the end of the slider", () => {
    const fourteen = simulateLoan({ ...base, aprBps: 1_200, lateDays: 14 });
    expect(simulateLoan({ ...base, aprBps: 1_200, lateDays: 40 }).lateFee).toBe(
      fourteen.lateFee,
    );
  });
});

describe("the rate of a request", () => {
  const open = loan({
    id: "r",
    status: "open",
    amount: 5_000_000,
    aprBps: null,
    tenorDays: 90,
    everyDays: 30,
    rateBounds: { min: 750, max: 1_000 },
  });

  it("is the first lender's to name, unless one is agreed or held", () => {
    expect(agreedRate(open)).toBeNull();
    expect(agreedRate({ ...open, heldAprBps: 900 })).toBe(900);
    expect(agreedRate({ ...open, aprBps: 950, heldAprBps: null })).toBe(950);
  });

  it("reads a percentage typed with a comma or a dot", () => {
    expect(rateFromText("9,5")).toBe(950);
    expect(rateFromText("8.25")).toBe(825);
    expect(rateFromText("")).toBeNull();
    expect(rateFromText("9,5,")).toBeNull();
  });

  it("brings lenders back more at a higher rate, after the platform's part", () => {
    const low = atRate(open, 800);
    const high = atRate(open, 1_000);
    expect(high.lenderDue).toBeGreaterThan(low.lenderDue);
    expect(high.lenderDue).toBeLessThan(high.totalDue);
    // A rate already set is never repriced.
    const set = { ...open, aprBps: 900 };
    expect(atRate(set, 1_000)).toBe(set);
  });
});
