/**
 * Level 2 credit score: financing an invoice (PRD §6.2). The same §4.1 variables
 * as level 1, except that the money repaying the loan is the invoice itself, so
 * coverage is the invoice against what falls due by its due date.
 */
import type { BankStatement } from "../evidence";
import { dayNumber, type ExtractedFeatures } from "../features";
import type { InvoiceEvidence } from "../invoice/evidence";
import {
  buildSchedule,
  GRADE_APR_BPS,
  SEGMENT_PARAMS,
  sizeFinancing,
} from "../lending";
import {
  assess,
  belowQrisGate,
  DIRECT_RULES,
  type DirectScore,
} from "./direct";

const SMALL = SEGMENT_PARAMS.small;

export const INVOICE_RULES = {
  version: "l2-2.0.0",
  /** PRD §2: the small segment borrows for 30 to 180 days. */
  minTermDays: SMALL.minTenorDays,
  maxTermDays: SMALL.maxTenorDays,
  /**
   * ASSUMPTION: the PRD leaves checking the buyer to the koperasi; without one,
   * the buyer must have paid this seller at least this often in the window.
   */
  minBuyerPayments: 2,
} as const;

export type InvoiceRejectReason =
  | "DEFAULTED"
  | "ARREARS"
  | "ANOMALY"
  | "SELLER_MISMATCH"
  | "INVOICE_PAID"
  | "QRIS_REQUIRED"
  | "INVOICE_TERM"
  | "BUYER_UNPROVEN"
  | "GRADE_D"
  | "GRADE_TOO_LOW"
  | "DSCR_TOO_LOW"
  | "BELOW_MINIMUM";

export interface InvoiceScore
  extends Omit<DirectScore, "rejectReason" | "rulesVersion"> {
  /** Days from today to the invoice's due date. */
  termDays: number;
  /** The grade's rate: an invoice is priced by grade, no lender sets it. */
  aprBps: number;
  rejectReason: InvoiceRejectReason | null;
  rulesVersion: string;
}

const sum = (values: readonly number[]) => values.reduce((a, b) => a + b, 0);

const nameKey = (name: string) =>
  name.trim().toLowerCase().replace(/\s+/g, " ");

export function scoreInvoice(input: {
  statement: BankStatement;
  features: ExtractedFeatures;
  invoice: InvoiceEvidence;
  /** ISO date of the assessment. */
  today: string;
  defaultedBefore: boolean;
  externalCheck?: "clear" | "special_mention" | "arrears";
  /** Months of the window with QRIS sales; the gate is off when left out. */
  qrisMonths?: number;
}): InvoiceScore {
  const { statement, features, invoice } = input;
  const { months, monthDays, minDscr, principalStep } = DIRECT_RULES;
  const revenue = sum(features.inferred.monthlyIncome) / months;
  const termDays = dayNumber(invoice.dueDate) - dayNumber(input.today);
  // Debt already being paid, for as long as this loan runs.
  const otherDebt =
    (sum(
      features.creditObservations
        .filter((tx) => tx.direction === "out")
        .map((tx) => tx.amount),
    ) /
      months) *
    (Math.max(termDays, 0) / monthDays);
  /** Everything repaid per rupiah lent, once, on the due date. */
  const dueFactor = (aprBps: number) => {
    const sample = 10_000_000;
    const [row] = buildSchedule({
      principal: sample,
      aprBps,
      tenorDays: Math.max(termDays, 0),
      repayment: "bullet",
      startDate: input.today,
    });
    return (row?.amount ?? sample) / sample;
  };
  const dscrFor = (principal: number, aprBps: number) => {
    const due = principal * dueFactor(aprBps) + otherDebt;
    return due > 0 ? invoice.amount / due : 0;
  };

  const advance = sizeFinancing({
    segment: "small",
    grade: "C",
    requested: invoice.amount,
    monthlyRevenue: revenue,
    invoiceAmount: invoice.amount,
  });
  const askedDscr = dscrFor(
    Math.min(advance.creditLine, SMALL.maxPrincipal),
    GRADE_APR_BPS.C,
  );
  const { score, grade, subscores, blocked } = assess({
    ...input,
    dscr: askedDscr,
    revenue,
  });
  const base = {
    score,
    subscores,
    termDays,
    monthlyRevenue: Math.round(revenue),
    rulesVersion: INVOICE_RULES.version,
  };
  const refuse = (rejectReason: InvoiceRejectReason): InvoiceScore => ({
    ...base,
    grade,
    dscr: askedDscr,
    principal: 0,
    aprBps: GRADE_APR_BPS.C,
    rejectReason,
  });

  if (input.defaultedBefore) return refuse("DEFAULTED");
  if (input.externalCheck === "arrears") return refuse("ARREARS");
  if (blocked) return refuse("ANOMALY");
  if (belowQrisGate(input.qrisMonths)) return refuse("QRIS_REQUIRED");
  if (nameKey(invoice.seller.name) !== nameKey(statement.accountHolderName)) {
    return refuse("SELLER_MISMATCH");
  }
  if (invoice.status !== "BELUM_DIBAYAR") return refuse("INVOICE_PAID");
  if (
    termDays < INVOICE_RULES.minTermDays ||
    termDays > INVOICE_RULES.maxTermDays
  ) {
    return refuse("INVOICE_TERM");
  }
  const paidBefore = invoice.buyerPayments.filter(
    (payment) =>
      payment.date >= features.window.start && payment.date <= input.today,
  );
  if (paidBefore.length < INVOICE_RULES.minBuyerPayments) {
    return refuse("BUYER_UNPROVEN");
  }
  if (grade === "D") return refuse("GRADE_D");
  // PRD §4.2: grade C is for the micro segment only.
  if (grade === "C") return refuse("GRADE_TOO_LOW");

  const sized = sizeFinancing({
    segment: "small",
    grade,
    requested: invoice.amount,
    monthlyRevenue: revenue,
    invoiceAmount: invoice.amount,
  });
  const covered = Math.max(
    0,
    (invoice.amount / minDscr - otherDebt) / dueFactor(sized.aprBps),
  );
  const principal =
    Math.floor(Math.min(sized.principal, covered) / principalStep) *
    principalStep;
  if (principal < SMALL.minPrincipal) {
    return refuse(
      covered < SMALL.minPrincipal && sized.principal >= SMALL.minPrincipal
        ? "DSCR_TOO_LOW"
        : "BELOW_MINIMUM",
    );
  }
  return {
    ...base,
    grade,
    dscr: dscrFor(principal, sized.aprBps),
    principal,
    aprBps: sized.aprBps,
    rejectReason: null,
  };
}
