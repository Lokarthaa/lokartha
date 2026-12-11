/** Level 1 lending (a business borrows straight from a lender): types and pure helpers. */
import {
  addDaysIso,
  BPS,
  buildSchedule,
  DAYS_PER_MONTH,
  DAYS_PER_YEAR,
  GRADE_APR_BPS,
  type Installment,
  LENDER_APR_BPS,
  LOAN_MONTHS,
  lateFee,
  lenderDue,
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
  /** The yearly rate; null until matching or the first lender sets it. */
  aprBps: number | null;
  /** The highest rate the borrower said they can pay; null on older requests. */
  maxAprBps?: number | null;
  /** What the first lender may name while there is no rate yet. */
  rateBounds?: { min: number; max: number } | null;
  /** A rate another lender is funding at right now; one who joins must take it. */
  heldAprBps?: number | null;
  tenorDays: number;
  /** Days between installments; missing from an older server means weekly. */
  everyDays?: number;
  /** While there is no rate: the most it can come to, at the highest rate allowed. */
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
/** A loan runs whole months, with one installment every 30 days. */
export const MONTHS = LOAN_MONTHS;
/** What lenders may ask a year; a visitor's estimate uses the highest. */
export const RATES = { best: LENDER_APR_BPS.min, worst: LENDER_APR_BPS.max };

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
 * Schedule helpers for a loan of any shape: whole months follow
 * `@lokartha/shared`; older loans still run on days or weeks.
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

/** "6 bulan", "45 hari": a term in the words a borrower uses. */
export function lamaPinjam(tenorDays: number): { id: string; en: string } {
  if (tenorDays > 0 && tenorDays % DAYS_PER_MONTH === 0) {
    const months = tenorDays / DAYS_PER_MONTH;
    return {
      id: `${months} bulan`,
      en: `${months} month${months === 1 ? "" : "s"}`,
    };
  }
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
  monthly: number;
  total: number;
  /** What the loan costs on top of what was received. */
  cost: number;
  months: Array<{ month: number; amount: number }>;
  /** Late fee if the first installment is paid `lateDays` after it was due and nothing before. */
  lateFee: number;
  /** What the first installment plus its fee comes to. */
  firstWithFee: number;
}

/**
 * "What if": the monthly schedule of a loan at a rate, and what paying the first
 * installment late would add. Uses the same schedule and fee rules the server charges.
 */
export function simulateLoan(input: {
  amount: number;
  months: number;
  aprBps: number;
  lateDays: number;
  startDate?: string;
}): Simulation {
  const { aprBps } = input;
  const schedule = planSchedule({
    principal: input.amount,
    aprBps,
    tenorDays: input.months * DAYS_PER_MONTH,
    everyDays: DAYS_PER_MONTH,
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
    monthly: first?.amount ?? 0,
    total,
    cost: total - input.amount,
    months: schedule.map((row) => ({ month: row.seq, amount: row.amount })),
    lateFee: fee,
    firstWithFee: (first?.amount ?? 0) + fee,
  };
}

/** The platform's part of the rate; lenders earn the rest. */
export const lenderRateBps = (aprBps: number): number =>
  Math.max(0, aprBps - PLATFORM_FEE_BPS);

/**
 * The rate a share must be lent at: the loan's own, or the one another lender
 * is funding at now. Null when this lender is the first and names it.
 */
export const agreedRate = (
  loan: Pick<DirectLoan, "aprBps" | "heldAprBps">,
): number | null => loan.aprBps ?? loan.heldAprBps ?? null;

/** What the first lender may name: up to the borrower's limit, 7,5% to 12%. */
export const rateBounds = (
  loan: Pick<DirectLoan, "rateBounds">,
): { min: number; max: number } => loan.rateBounds ?? LENDER_APR_BPS;

/** The rate as typed in percent ("9,5") in basis points; null when it is no number. */
export function rateFromText(text: string): number | null {
  const value = Number(text.replace(",", "."));
  return text.trim() === "" || !Number.isFinite(value)
    ? null
    : Math.round(value * 100);
}

/** An open request with its amounts worked out at `aprBps`, as it would run. */
export function atRate(loan: DirectLoan, aprBps: number): DirectLoan {
  if (loan.invoice || loan.aprBps !== null) return loan;
  const rows = planSchedule({
    principal: loan.amount,
    aprBps,
    tenorDays: loan.tenorDays,
    everyDays: loan.everyDays ?? DAYS_PER_MONTH,
    startDate: new Date().toISOString().slice(0, 10),
  });
  const interest = rows.reduce((sum, row) => sum + row.interest, 0);
  return {
    ...loan,
    totalDue: loan.amount + interest,
    lenderDue: lenderDue(loan.amount, interest, aprBps),
  };
}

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
  product: "cashflow" | "invoice";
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
