/** Level 1 lending (a business borrows straight from a lender): types and pure helpers. */
import {
  buildSchedule,
  GRADE_APR_BPS,
  PLATFORM_FEE_BPS,
} from "@lokartha/shared";
import type { WalletView } from "./wallet";

export interface DirectLoan {
  id: string;
  /** A cash-flow loan, or financing of one unpaid invoice. */
  product: "cashflow" | "invoice";
  /** Null for a cash-flow loan, and until the invoice is checked. */
  invoice: {
    buyerName: string;
    amount: number;
    dueDate: string;
    buyerPayments: number;
  } | null;
  status:
    | "verifying"
    /** Scored; waits for the borrower's yes before lenders see it. */
    | "offered"
    /** An accepted invoice, waiting for its buyer to confirm it. */
    | "confirming"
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
  /** What lenders get of it; the platform keeps 1,5 points of the rate. */
  lenderDue: number;
  /** Late fee still owed. */
  lateFee: number;
  /** Last day lenders may fill a listed request. */
  fundingEndsAt: string | null;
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
    | "ARREARS"
    | "ANOMALY"
    | "GRADE_D"
    | "DSCR_TOO_LOW"
    | "BELOW_MINIMUM"
    | "SELLER_MISMATCH"
    | "INVOICE_PAID"
    | "INVOICE_TERM"
    | "BUYER_UNPROVEN"
    | "GRADE_TOO_LOW"
    | "EVIDENCE_NEEDED"
    | "BUYER_DENIED"
    | "UNFILLED"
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
        | "offer"
        | "confirm"
        | "waiting"
        | "expired"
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
  const unfinished = [
    ["verifying", "verify"],
    ["offered", "offer"],
    ["confirming", "confirm"],
    ["open", "waiting"],
    ["active", "repaying"],
    ["defaulted", "defaulted"],
  ] as const;
  for (const [status, stage] of unfinished) {
    const loan = loans.find((row) => row.status === status);
    if (loan) return { stage, loan };
  }
  const newest = loans[0];
  if (newest && newest.id !== dismissedId) {
    if (newest.status === "repaid") return { stage: "repaid", loan: newest };
    if (newest.status === "rejected") {
      return { stage: "rejected", loan: newest };
    }
    if (newest.rejectReason === "UNFILLED") {
      return { stage: "expired", loan: newest };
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

/** The platform's part of the rate; lenders earn the rest. */
export const lenderRateBps = (loan: Pick<DirectLoan, "aprBps">): number =>
  loan.aprBps - PLATFORM_FEE_BPS;

/** What a lender's share should bring back, before any late fee. */
export const expectedBack = (
  loan: Pick<DirectLoan, "amount" | "lenderDue" | "myShare">,
): number =>
  loan.amount > 0
    ? Math.round((loan.lenderDue * loan.myShare) / loan.amount)
    : 0;

/** What the lender has been paid back so far. */
export function received(loan: DirectLoan): number {
  return loan.installments.reduce((sum, row) => sum + row.paid, 0);
}

/** The link that opens a bank connection and comes back to the borrower's page. */
export function bankConnectPath(input: {
  bank: string;
  product: DirectLoan["product"];
  /** The origin the borrower is browsing. */
  origin: string;
}): string {
  const query = new URLSearchParams({
    bank: input.bank,
    product: input.product,
    return: `${input.origin}/apply`,
  });
  return `/api/demo-proof?${query}`;
}

/** An invoice stops taking money this many days before it is due (same as the server). */
export const INVOICE_CLOSES_DAYS = 7;

/** The smallest share a lender may add, unless it completes the loan. */
export const MIN_CONTRIBUTION = 100_000;

export const defaultContribution = (remaining: number, saldo: number): number =>
  Math.max(0, Math.min(remaining, saldo));

export function contributionProblem(
  amount: number,
  remaining: number,
  saldo: number,
): "empty" | "too_small" | "too_much" | "short_saldo" | null {
  if (amount <= 0) return "empty";
  if (amount > remaining) return "too_much";
  if (amount < MIN_CONTRIBUTION && amount !== remaining) return "too_small";
  return amount > saldo ? "short_saldo" : null;
}

/** Money still lent or repaid; a cancelled request was refunded. */
export function lendingTotals(loans: DirectLoan[]): {
  lent: number;
  back: number;
} {
  const live = loans.filter((loan) => loan.status !== "cancelled");
  return {
    lent: live.reduce((sum, loan) => sum + loan.myShare, 0),
    back: live.reduce((sum, loan) => sum + loan.received, 0),
  };
}

export function fundedStatus(status: DirectLoan["status"]): string {
  switch (status) {
    case "repaid":
      return "Lunas";
    case "defaulted":
      return "Gagal bayar";
    case "cancelled":
      return "Batal, uang kembali";
    case "active":
      return "Berjalan";
    default:
      return "Menunggu terkumpul";
  }
}

/** The saldo box is shown to a borrower only once it can matter. */
export function showWallet(
  wallet: WalletView | null,
  stage: BorrowerStage["stage"],
): boolean {
  if (!wallet) return false;
  return (
    wallet.balance > 0 ||
    wallet.transfers.length > 0 ||
    stage === "repaying" ||
    stage === "defaulted"
  );
}

/** Whether the QR of top-up `id` still needs paying. */
export function pendingTopup(wallet: WalletView | null, id: string): boolean {
  const transfer = wallet?.transfers.find((row) => row.id === id);
  return !transfer || transfer.status === "pending";
}
