/** Level 1 lending (a business borrows straight from a lender): types and pure helpers. */
import { buildSchedule, GRADE_APR_BPS } from "@lokartha/shared";

export interface DirectLoan {
  id: string;
  status:
    | "verifying"
    | "rejected"
    | "open"
    | "active"
    | "repaid"
    | "cancelled"
    | "defaulted";
  businessName: string;
  purpose: string;
  amount: number;
  aprBps: number;
  tenorDays: number;
  totalDue: number;
  outstanding: number;
  /** Average money in per month, from the verified bank statement; null before. */
  monthlyIncome: number | null;
  /** What the borrower asked for; `amount` is what the score allows. */
  requested: number;
  /** What lenders have put in, and what the caller put in themselves. */
  funded: number;
  myShare: number;
  /** What the caller has been paid back so far. */
  received: number;
  grade: "A" | "B" | "C" | "D" | null;
  score: number | null;
  /** Debt service coverage of the sized loan (PRD §4.1). */
  dscr: number | null;
  rejectReason:
    | "DEFAULTED"
    | "ANOMALY"
    | "GRADE_D"
    | "DSCR_TOO_LOW"
    | "BELOW_MINIMUM"
    | null;
  daysLate: number;
  createdAt: string;
  installments: Array<{
    seq: number;
    dueDate: string;
    principal: number;
    interest: number;
    paid: number;
    status: "due" | "paid";
  }>;
}

export interface DirectOverview {
  borrowing: DirectLoan[];
  open: DirectLoan[];
  lending: DirectLoan[];
}

export const AMOUNT = { min: 2_000_000, max: 25_000_000, step: 500_000 };
/** Whole weeks, so every installment is a full week (the server takes 14–90 days). */
export const WEEKS = { min: 2, max: 12 };
/** The rate depends on the grade (PRD §4.2): A gets the best, C the worst. */
export const RATES = { best: GRADE_APR_BPS.A, worst: GRADE_APR_BPS.C };

export type BorrowerStage =
  | { stage: "apply" }
  | {
      stage:
        | "verify"
        | "waiting"
        | "repaying"
        | "defaulted"
        | "repaid"
        | "rejected";
      loan: DirectLoan;
    };

/** What the borrower sees: their unfinished loan, a finished one to close, or the form. */
export function borrowerStage(
  loans: DirectLoan[],
  dismissedId: string | null,
): BorrowerStage {
  const verifying = loans.find((loan) => loan.status === "verifying");
  if (verifying) return { stage: "verify", loan: verifying };
  const open = loans.find((loan) => loan.status === "open");
  if (open) return { stage: "waiting", loan: open };
  const active = loans.find((loan) => loan.status === "active");
  if (active) return { stage: "repaying", loan: active };
  const defaulted = loans.find((loan) => loan.status === "defaulted");
  if (defaulted) return { stage: "defaulted", loan: defaulted };
  const newest = loans[0];
  if (newest && newest.id !== dismissedId) {
    if (newest.status === "repaid") return { stage: "repaid", loan: newest };
    if (newest.status === "rejected") {
      return { stage: "rejected", loan: newest };
    }
  }
  return { stage: "apply" };
}

/** The weekly installment and total for an amount over whole weeks at a rate, from today. */
export function directQuote(
  amount: number,
  weeks: number,
  aprBps: number,
): { tenorDays: number; weekly: number; total: number } {
  const tenorDays = weeks * 7;
  const schedule = buildSchedule({
    principal: amount,
    aprBps,
    tenorDays,
    repayment: "weekly",
    startDate: new Date().toISOString().slice(0, 10),
  });
  return {
    tenorDays,
    weekly: schedule[0]?.amount ?? 0,
    total: schedule.reduce((sum, row) => sum + row.amount, 0),
  };
}

/** What the lender has been paid back so far. */
export function received(loan: DirectLoan): number {
  return loan.installments.reduce((sum, row) => sum + row.paid, 0);
}
