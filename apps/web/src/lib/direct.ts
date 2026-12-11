/** Level 1 lending (a business borrows straight from a lender): types and pure helpers. */
import {
  addDaysIso,
  BPS,
  buildSchedule,
  DAYS_PER_MONTH,
  DAYS_PER_YEAR,
  GRADE_APR_BPS,
  type Installment,
  LOAN_MONTHS,
  lateFee,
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
  /** The highest rate the borrower said they can pay; null on older requests. */
  maxAprBps?: number | null;
  tenorDays: number;
  /** Days between installments; missing from an older server means weekly. */
  everyDays?: number;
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
  /**
   * The part of `myShare` put into the public loan book straight from the
   * lender's own wallet (stage 2). Its returns stay there until taken.
   */
  myWalletShare?: number;
  /** What the lender's wallet already took out of the book. */
  walletTaken?: number;
  /** The borrower's other funded loans, for lenders to weigh. */
  otherLoans?: {
    running: number;
    runningAmount: number;
    defaulted: number;
    repaid: number;
  };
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
    | "QRIS_REQUIRED"
    | "BUYER_DENIED"
    | "UNFILLED"
    | null;
  daysLate: number;
  /**
   * The loan's public record on DirectLoanBook, when it is mirrored there
   * (DIRECT_ONCHAIN). Null otherwise. Never shown on borrower pages.
   */
  chain?: {
    status: string;
    loanId: string | null;
    bookAddress: string | null;
    /** An invoice's share token contract (stage 3); absent or null for level 1. */
    tokenAddress?: string | null;
  } | null;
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
  /** Requests already fully funded (running or paid off), for lenders to look at. */
  filled: DirectLoan[];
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
/** Requests still being prepared or collecting money; a funded loan is not one. */
export const inProcess = (loans: DirectLoan[]): DirectLoan[] =>
  loans.filter((loan) =>
    ["verifying", "offered", "confirming", "open"].includes(loan.status),
  );

/** Loans that are paid out and not yet repaid. */
export const running = (loans: DirectLoan[]): DirectLoan[] =>
  loans.filter(
    (loan) => loan.status === "active" || loan.status === "defaulted",
  );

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

/**
 * Transitional schedule and term helpers while the borrower/lender screens move
 * to `LOAN_MONTHS` and `LENDER_APR_BPS`: delegates to `@lokartha/shared` for
 * 3..36 whole 30-day months, and keeps arbitrary day/week previews working.
 */
export function installmentCount(tenorDays: number, everyDays: number): number {
  if (everyDays !== 7 && everyDays >= tenorDays) return 1;
  return Math.max(1, Math.ceil(tenorDays / Math.max(1, everyDays)));
}

export function planSchedule(input: {
  principal: number;
  aprBps: number;
  tenorDays: number;
  everyDays?: number;
  startDate: string;
}): Installment[] {
  const { principal, aprBps, tenorDays, startDate } = input;
  const every = Math.max(1, Math.round(input.everyDays ?? 7));
  if (every !== 7 && every >= tenorDays) {
    return buildSchedule({
      principal,
      aprBps,
      repayment: "bullet",
      tenorDays,
      startDate,
    });
  }
  const months = tenorDays / DAYS_PER_MONTH;
  if (
    every === DAYS_PER_MONTH &&
    Number.isInteger(months) &&
    months >= LOAN_MONTHS.min &&
    months <= LOAN_MONTHS.max
  ) {
    return buildSchedule({
      principal,
      aprBps,
      repayment: "monthly",
      termMonths: months,
      startDate,
    });
  }
  const n = installmentCount(tenorDays, every);
  const rate =
    every === 7 ? aprBps / BPS / 52 : (aprBps / BPS) * (every / DAYS_PER_YEAR);
  const payment =
    rate === 0 ? principal / n : (principal * rate) / (1 - (1 + rate) ** -n);
  const rows: Installment[] = [];
  let remaining = principal;
  for (let seq = 1; seq <= n; seq += 1) {
    const interest = Math.round(remaining * rate);
    const principalPart =
      seq === n
        ? remaining
        : Math.min(remaining, Math.round(payment) - interest);
    remaining -= principalPart;
    rows.push({
      seq,
      dueDate: addDaysIso(startDate, Math.min(tenorDays, seq * every)),
      principal: principalPart,
      interest,
      amount: principalPart + interest,
    });
  }
  return rows;
}

/** The weekly installment and total for an amount over whole weeks at a rate, from today. */
export function directQuote(
  amount: number,
  weeks: number,
  aprBps: number,
): { tenorDays: number; weekly: number; total: number } {
  const tenorDays = weeks * 7;
  const schedule = planSchedule({
    principal: amount,
    aprBps,
    tenorDays,
    startDate: new Date().toISOString().slice(0, 10),
  });
  return {
    tenorDays,
    weekly: schedule[0]?.amount ?? 0,
    total: schedule.reduce((sum, row) => sum + row.amount, 0),
  };
}

/** Transitional day bounds until the form switches to `LOAN_MONTHS` (3..36 months). */
export const TENOR_DAYS = { min: 14, max: 3_650 };

/** The ready-made spacings of installments; any other number of days can be typed. */
export const CICILAN_TIAP = [
  { hari: 1, id: "Harian", en: "Daily" },
  { hari: 7, id: "Mingguan", en: "Weekly" },
  { hari: 14, id: "2 minggu sekali", en: "Every 2 weeks" },
  { hari: 30, id: "Bulanan", en: "Monthly" },
] as const;

/** "every week", "every 3 days", "once at the end": how often a plan is paid. */
export function tiapCicilan(
  everyDays: number,
  tenorDays: number,
): { id: string; en: string } {
  if (everyDays >= tenorDays && everyDays !== 7) {
    return { id: "sekali di akhir", en: "once at the end" };
  }
  if (everyDays === 1) return { id: "tiap hari", en: "every day" };
  if (everyDays === 7) return { id: "tiap minggu", en: "every week" };
  if (everyDays === 30) return { id: "tiap bulan", en: "every month" };
  if (everyDays % 7 === 0) {
    return {
      id: `tiap ${everyDays / 7} minggu`,
      en: `every ${everyDays / 7} weeks`,
    };
  }
  return { id: `tiap ${everyDays} hari`, en: `every ${everyDays} days` };
}

/** "/week", "/day", "/payment": the unit after one installment's amount. */
export function perCicilan(
  everyDays: number,
  tenorDays: number,
): { id: string; en: string } {
  if (everyDays >= tenorDays && everyDays !== 7) {
    return { id: " sekali bayar", en: " in one payment" };
  }
  if (everyDays === 1) return { id: "/hari", en: "/day" };
  if (everyDays === 7) return { id: "/minggu", en: "/week" };
  if (everyDays === 30) return { id: "/bulan", en: "/month" };
  return { id: "/cicilan", en: "/payment" };
}

/** "12 minggu", "45 hari": a term in the words a borrower uses. */
export function lamaPinjam(tenorDays: number): { id: string; en: string } {
  if (tenorDays % 7 === 0) {
    return { id: `${tenorDays / 7} minggu`, en: `${tenorDays / 7} weeks` };
  }
  return { id: `${tenorDays} hari`, en: `${tenorDays} days` };
}

/** The grades a request can get, with the yearly rate each pays (PRD §4.2). */
export const SIM_GRADES = ["A", "B", "C"] as const;
export type SimGrade = (typeof SIM_GRADES)[number];

/** The most days late the simulator shows (docs/DESIGN.md 6: 0 to 14). */
export const SIM_LATE_DAYS = 14;

export interface Simulation {
  aprBps: number;
  /** What the borrower gets. */
  received: number;
  weekly: number;
  total: number;
  /** What the loan costs on top of what was received. */
  cost: number;
  weeks: Array<{ week: number; amount: number }>;
  /** Late fee if the first installment is paid `lateDays` after it was due and nothing before. */
  lateFee: number;
  /** What the first installment plus its fee comes to. */
  firstWithFee: number;
}

/**
 * "What if": the schedule of a loan at a grade's rate, and what paying the first
 * installment late would add. Uses the same schedule and fee rules the server charges.
 */
export function simulateLoan(input: {
  amount: number;
  weeks: number;
  grade: SimGrade;
  lateDays: number;
  startDate?: string;
  /** The term in days, when it is not whole weeks. */
  tenorDays?: number;
  /** Days between installments; weekly when left out. */
  everyDays?: number;
}): Simulation {
  const aprBps = GRADE_APR_BPS[input.grade];
  const schedule = planSchedule({
    principal: input.amount,
    aprBps,
    tenorDays: input.tenorDays ?? input.weeks * 7,
    everyDays: input.everyDays ?? 7,
    startDate: input.startDate ?? new Date().toISOString().slice(0, 10),
  });
  const total = schedule.reduce((sum, row) => sum + row.amount, 0);
  const first = schedule[0];
  const days = Math.min(Math.max(0, Math.floor(input.lateDays)), SIM_LATE_DAYS);
  const fee =
    first && days > 0
      ? lateFee({
          principal: input.amount,
          installments: schedule.map((row) => ({
            dueDate: row.dueDate,
            amount: row.amount,
          })),
          payments: [],
          today: new Date(
            Date.parse(`${first.dueDate}T00:00:00Z`) + days * 86_400_000,
          )
            .toISOString()
            .slice(0, 10),
        }).owed
      : 0;
  return {
    aprBps,
    received: input.amount,
    weekly: first?.amount ?? 0,
    total,
    cost: total - input.amount,
    weeks: schedule.map((row, i) => ({ week: i + 1, amount: row.amount })),
    lateFee: fee,
    firstWithFee: (first?.amount ?? 0) + fee,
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
    return: `${input.origin}/pengajuan`,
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

/**
 * What is still out with borrowers: the part of each share not yet paid back.
 * A repaid loan counts for nothing, and a loan paid back in part counts for
 * what is left of it, so the saldo plus this never counts the same money twice.
 */
export function stillLent(loans: DirectLoan[]): number {
  return loans.reduce((sum, loan) => {
    if (loan.status === "open") return sum + loan.myShare;
    if (loan.status !== "active" && loan.status !== "defaulted") return sum;
    const due = expectedBack(loan);
    if (due <= 0) return sum;
    const left = Math.max(0, due - loan.received) / due;
    return sum + Math.round(loan.myShare * left);
  }, 0);
}

/** How a funded loan's state is marked: a stamp once money has moved. */
export function fundedBadge(
  status: DirectLoan["status"],
  daysLate: number,
): string {
  if (status === "repaid") return "stamp stamp-done small";
  if (status === "defaulted") return "stamp stamp-bad small";
  if (status !== "active") return "tag";
  return daysLate > 0 ? "stamp stamp-bad small" : "stamp stamp-ok small";
}

export function fundedStatus(
  status: DirectLoan["status"],
  daysLate = 0,
): string {
  if (status === "active") {
    return daysLate > 0 ? `Telat ${daysLate} hari` : "Lancar";
  }
  switch (status) {
    case "repaid":
      return "Lunas";
    case "defaulted":
      return "Macet";
    case "cancelled":
      return "Batal, uang kembali";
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

export interface JourneyStep {
  label: string;
  /** The same step in English. */
  en: string;
  state: "done" | "now" | "next";
}

/** The steps of a loan with the current one marked; null when none is on the way. */
export function journeySteps(
  product: DirectLoan["product"],
  stage: BorrowerStage["stage"],
): JourneyStep[] | null {
  const labels = [
    "Ajukan",
    "Setuju",
    ...(product === "invoice" ? ["Pembeli"] : []),
    "Terkumpul",
    "Cair",
    "Lunas",
  ];
  const current: Partial<Record<BorrowerStage["stage"], string>> = {
    verify: "Ajukan",
    offer: "Setuju",
    confirm: "Pembeli",
    waiting: "Terkumpul",
    repaying: "Lunas",
    defaulted: "Lunas",
  };
  const now = current[stage];
  if (!now && stage !== "repaid") return null;
  const at = now ? labels.indexOf(now) : labels.length;
  const EN: Record<string, string> = {
    Ajukan: "Apply",
    Setuju: "Agree",
    Pembeli: "Buyer",
    Terkumpul: "Funded",
    Cair: "Paid out",
    Lunas: "Paid off",
  };
  return labels.map((label, index) => ({
    label,
    en: EN[label] ?? label,
    state: index < at ? "done" : index === at ? "now" : "next",
  }));
}

/** Statuses in which the loan exists on the public record. */
const RECORDED = ["open", "active", "repaid", "defaulted", "cancelled"];

/** The Base Sepolia explorer page of the book a loan is recorded in, if any. */
export function publicRecordUrl(
  loan: Pick<DirectLoan, "chain">,
): string | null {
  const chain = loan.chain;
  if (!chain?.bookAddress || !RECORDED.includes(chain.status)) return null;
  if (!/^0x[0-9a-fA-F]{40}$/.test(chain.bookAddress)) return null;
  return `https://sepolia.basescan.org/address/${chain.bookAddress}`;
}

/** What a wallet lender can take out of the book now (GET /direct-loans/:id/claimable). */
export interface WalletClaimable {
  units: string;
  rupiah: number;
  refundable: { units: string; rupiah: number };
  /**
   * An invoice (stage 3): the share tokens the wallet holds now, read from the
   * chain. Each is claimed or refunded on its own. Empty for level 1.
   */
  tokens?: Array<{
    tokenId: string;
    claimable: { units: string; rupiah: number };
    refundable: { units: string; rupiah: number };
  }>;
}

/** The explorer page of one invoice share token the lender holds. */
export function tokenRecordUrl(
  loan: Pick<DirectLoan, "chain">,
  tokenId: string,
): string | null {
  const sft = loan.chain?.tokenAddress;
  if (!sft || !/^0x[0-9a-fA-F]{40}$/.test(sft) || !/^\d+$/.test(tokenId)) {
    return null;
  }
  return `https://sepolia.basescan.org/token/${sft}?a=${tokenId}`;
}

/** The Base Sepolia explorer page of one transaction, if `hash` is one. */
export function txUrl(hash: string | null | undefined): string | null {
  if (!hash || !/^0x[0-9a-fA-F]{64}$/.test(hash)) return null;
  return `https://sepolia.basescan.org/tx/${hash}`;
}

/** A hash cut to its ends, e.g. 0x1a2b…9f8e. */
export const hashShort = (hash: string): string =>
  `${hash.slice(0, 6)}…${hash.slice(-4)}`;

/** One on-chain transaction of the caller (GET /onchain-transactions). */
export interface OnchainTransaction {
  id: string;
  kind:
    | "fund"
    | "claim"
    | "refund"
    | "create"
    | "repay"
    | "deposit"
    | "withdraw"
    | "swap"
    | "topup"
    | "payout";
  amount: number | null;
  loanId: string | null;
  businessName: string | null;
  status: "confirmed" | "pending" | "failed";
  txHash: string | null;
  createdAt: string;
}

/** The last six digits of a share token's number, as the card shows it. */
export const tokenShort = (tokenId: string): string => tokenId.slice(-6);

/** Whether funding this loan goes straight from the lender's wallet into the book. */
export function fundsFromWallet(
  loan: Pick<DirectLoan, "chain">,
  hasOwnWallet: boolean,
): boolean {
  return (
    hasOwnWallet &&
    loan.chain?.status === "open" &&
    !!loan.chain.loanId &&
    !!loan.chain.bookAddress
  );
}

/** What matching would give a scored request now (GET /direct-loans/:id/match-preview). */
export interface MatchPreview {
  /** The one rate the request would be listed at, never above `maxAprBps`. */
  aprBps: number;
  maxAprBps: number;
  /** How much the lenders who fit would put in now, and how many they are. */
  filled: number;
  lenders: number;
  mandates: Array<{ minAprBps: number; fits: boolean; reason: string | null }>;
}

/** A lender's standing mandate (GET /lender-mandate). */
export interface LenderMandate {
  minAprBps: number;
  minNetBps: number;
  grades: string[];
  maxPerLoan: number;
  minTenorDays: number;
  maxTenorDays: number;
  allocation: number;
  used: number;
  mode: "auto" | "manual";
  active: boolean;
  permit: "none" | "pending" | "ready" | "failed";
  updatedAt: string;
}

export interface MandateLimits {
  minAprBps: { min: number; max: number };
  borrowerMaxAprBps: { min: number; max: number; default: number };
  tenorDays: { min: number; max: number };
  minShare: number;
  approvalHours: number;
}

/** One request matching put to the lender (GET /matches). */
export interface LenderMatch {
  id: string;
  loanId: string;
  businessName: string;
  grade: string | null;
  tenorDays: number;
  amount: number;
  aprBps: number;
  netBps: number;
  minAprBps: number;
  mode: "auto" | "manual";
  status:
    | "pending"
    | "funding"
    | "funded"
    | "declined"
    | "expired"
    | "failed"
    | "void";
  expiresAt: string | null;
  createdAt: string;
}
