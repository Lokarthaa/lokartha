import { describe, expect, it } from "vitest";
import {
  borrowerStage,
  type DirectLoan,
  directQuote,
  RATES,
  received,
  WEEKS,
} from "./direct";

function loan(patch: Partial<DirectLoan>): DirectLoan {
  return {
    id: "l1",
    status: "open",
    businessName: "Warung Bu Sari",
    purpose: "Stok",
    amount: 5_000_000,
    aprBps: 1_200,
    tenorDays: 28,
    totalDue: 5_060_000,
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

describe("directQuote", () => {
  it("quotes equal weekly payments that cover the amount at a rate", () => {
    const quote = directQuote(5_000_000, 4, 1_200);
    expect(quote.tenorDays).toBe(28);
    expect(quote.weekly).toBeGreaterThan(5_000_000 / 4);
    expect(quote.total).toBeGreaterThan(5_000_000);
    expect(directQuote(5_000_000, 4, 900).total).toBeLessThan(quote.total);
  });

  it("allows 2 to 12 weeks, inside the 14 to 90 days the server accepts", () => {
    expect(WEEKS).toEqual({ min: 2, max: 12 });
    expect(directQuote(2_000_000, WEEKS.min, 900).tenorDays).toBe(14);
    expect(directQuote(2_000_000, WEEKS.max, 900).tenorDays).toBe(84);
  });

  it("ranges from the best grade's rate to the worst", () => {
    expect(RATES).toEqual({ best: 900, worst: 1_200 });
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
