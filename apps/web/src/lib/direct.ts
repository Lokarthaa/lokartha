/** Level 1 lending (a business borrows straight from a lender): types and pure helpers. */
import { buildSchedule, GRADE_APR_BPS } from "@lokartha/shared";
import type { WalletView } from "./wallet";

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
        | "result"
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
  /** A request that was waiting for proof in this visit and has an unread score. */
  unreadScoreId: string | null = null,
): BorrowerStage {
  const verifying = loans.find((loan) => loan.status === "verifying");
  if (verifying) return { stage: "verify", loan: verifying };
  const open = loans.find((loan) => loan.status === "open");
  if (open) {
    return {
      stage: open.id === unreadScoreId ? "result" : "waiting",
      loan: open,
    };
  }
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

/**
 * Sample bank accounts for demo mode, with how each one scores for a Rp5 juta,
 * 4 week request. A test checks every label against the real score.
 */
export const DEMO_SHOPS = [
  {
    id: "warung_qris_lancar",
    label: "Warung lancar: lolos, nilai A",
    passes: true,
    grade: "A",
  },
  {
    id: "pekerja_informal_bergaji",
    label: "Gaji kecil: lolos, nilai C, batas kecil",
    passes: true,
    grade: "C",
  },
  {
    id: "warung_transfer_berputar",
    label: "Transfer berputar: lolos, dibatasi nilai C",
    passes: true,
    grade: "C",
  },
  {
    id: "warung_tanpa_qris",
    label: "Pengeluaran besar: ditolak",
    passes: false,
    grade: "C",
  },
  {
    id: "warung_celah_10_hari",
    label: "Data bolong 10 hari: ditolak",
    passes: false,
    grade: "D",
  },
] as const;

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
