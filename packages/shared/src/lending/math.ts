import {
  BPS,
  DAYS_PER_YEAR,
  GRADE_APR_BPS,
  GRADE_LIMIT_BPS,
  type PricedGrade,
  SEGMENT_PARAMS,
  type Segment,
} from "./params";

const DAY_MS = 86_400_000;

export interface Installment {
  seq: number;
  /** ISO date (YYYY-MM-DD) the installment is due. */
  dueDate: string;
  principal: number;
  interest: number;
  amount: number;
}

function isoDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** UTC calendar date (YYYY-MM-DD) of an instant. */
export const isoDay = isoDate;

export function addDaysIso(iso: string, days: number): string {
  return isoDate(Date.parse(`${iso}T00:00:00Z`) + days * DAY_MS);
}

export function daysBetweenIso(from: string, to: string): number {
  return Math.round(
    (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS,
  );
}

/** How often an installment falls due, in days: the borrower picks it. */
export const INSTALLMENT_EVERY = {
  /** Every day. */
  min: 1,
  /** No gap may be longer than this, unless it is one payment at the end. */
  max: 90,
  /** What a request without a choice gets. */
  default: 7,
} as const;

/** Number of installments a term splits into at a given spacing. */
export function installmentCount(tenorDays: number, everyDays: number): number {
  if (everyDays !== 7 && everyDays >= tenorDays) return 1;
  return Math.max(1, Math.ceil(tenorDays / Math.max(1, everyDays)));
}

/**
 * Repayment plan in whole Rupiah. Weekly: equal annuity installments at the
 * weekly rate APR/52, the last one absorbing rounding. `everyDays` spaces the
 * installments by any number of days instead (rate APR × days / 365); a
 * spacing as long as the term is one payment at the end. Bullet: principal plus
 * simple interest for the term, due on the last day. `waiveInterestFirst`
 * installments carry no interest (reconditioning, §7.2).
 */
export function buildSchedule(input: {
  principal: number;
  aprBps: number;
  tenorDays: number;
  repayment: "weekly" | "bullet";
  startDate: string;
  /** Days between installments; weekly when left out. */
  everyDays?: number;
  waiveInterestFirst?: number;
}): Installment[] {
  const { principal, aprBps, tenorDays, repayment, startDate } = input;
  const waive = input.waiveInterestFirst ?? 0;
  const every = Math.max(1, Math.round(input.everyDays ?? 7));
  if (repayment === "bullet" || (every !== 7 && every >= tenorDays)) {
    const interest =
      waive > 0
        ? 0
        : Math.round((principal * aprBps * tenorDays) / (BPS * DAYS_PER_YEAR));
    return [
      {
        seq: 1,
        dueDate: addDaysIso(startDate, tenorDays),
        principal,
        interest,
        amount: principal + interest,
      },
    ];
  }
  const n = installmentCount(tenorDays, every);
  // Weekly keeps its APR/52 so older schedules stay exactly as they were.
  const rate =
    every === 7 ? aprBps / BPS / 52 : (aprBps / BPS) * (every / DAYS_PER_YEAR);
  const payment =
    rate === 0 ? principal / n : (principal * rate) / (1 - (1 + rate) ** -n);
  const rows: Installment[] = [];
  let remaining = principal;
  for (let seq = 1; seq <= n; seq += 1) {
    const interest = seq <= waive ? 0 : Math.round(remaining * rate);
    const principalPart =
      seq === n
        ? remaining
        : Math.min(
            remaining,
            Math.round(payment) - Math.round(remaining * rate),
          );
    remaining -= principalPart;
    rows.push({
      seq,
      // Weekly dates run on whole weeks; any other spacing ends on the term's last day.
      dueDate: addDaysIso(
        startDate,
        every === 7 ? seq * 7 : Math.min(seq * every, tenorDays),
      ),
      principal: principalPart,
      interest,
      amount: principalPart + interest,
    });
  }
  return rows;
}

export interface Sizing {
  /** Credit line from revenue (§4.2), before the request and segment bounds. */
  creditLine: number;
  /** What is lent: min(request, credit line, segment maximum). */
  principal: number;
  aprBps: number;
  /** null when the loan can be made; otherwise why not. */
  blocker: "BELOW_SEGMENT_MINIMUM" | null;
}

/**
 * Sizes a loan for a priced grade. Micro: the credit line is a share of
 * monthly revenue. Small: the payout is the advance share of the invoice.
 */
export function sizeFinancing(input: {
  segment: Segment;
  grade: PricedGrade;
  requested: number;
  monthlyRevenue: number;
  invoiceAmount?: number;
}): Sizing {
  const params = SEGMENT_PARAMS[input.segment];
  const creditLine =
    input.segment === "small" && input.invoiceAmount !== undefined
      ? Math.floor((input.invoiceAmount * (params.advanceBps ?? BPS)) / BPS)
      : Math.floor((input.monthlyRevenue * GRADE_LIMIT_BPS[input.grade]) / BPS);
  const principal =
    Math.floor(
      Math.min(input.requested, creditLine, params.maxPrincipal) / 100_000,
    ) * 100_000;
  return {
    creditLine,
    principal,
    aprBps: GRADE_APR_BPS[input.grade],
    blocker: principal < params.minPrincipal ? "BELOW_SEGMENT_MINIMUM" : null,
  };
}

/** Splits a principal into the koperasi's junior and the Senior Pool's share (§5.1). */
export function splitTranches(
  principal: number,
  juniorBps: number,
): { junior: number; senior: number } {
  const junior = Math.ceil((principal * juniorBps) / BPS);
  return { junior, senior: principal - junior };
}

/** What the Senior Pool is owed on a loan: P_S (1 + r_S · t) (§5.2). */
export function seniorEntitlement(
  senior: number,
  seniorRateBps: number,
  tenorDays: number,
): number {
  return (
    senior +
    Math.round((senior * seniorRateBps * tenorDays) / (BPS * DAYS_PER_YEAR))
  );
}

/**
 * Waterfall of one payment (§5.2): the senior entitlement is served first,
 * the junior tranche gets the rest.
 */
export function waterfall(
  amount: number,
  seniorOwed: number,
  seniorPaid: number,
): { senior: number; junior: number } {
  const senior = Math.max(0, Math.min(amount, seniorOwed - seniorPaid));
  return { senior, junior: amount - senior };
}

/** Critical default ratio L_D* below which the Senior Pool loses nothing (§5.3). */
export function firstLossThreshold(input: {
  total: number;
  senior: number;
  seniorRateBps: number;
  borrowerRateBps: number;
}): number {
  const { total, senior, seniorRateBps, borrowerRateBps } = input;
  if (total <= 0) return 0;
  return (
    1 -
    (senior * (1 + seniorRateBps / BPS)) / (total * (1 + borrowerRateBps / BPS))
  );
}

/** Escalation level of an overdue loan (§7.2). */
export type EscalationLevel = 0 | 1 | 2 | 3 | 4;

export function escalationLevel(daysPastDue: number): EscalationLevel {
  if (daysPastDue <= 0) return 0;
  if (daysPastDue <= 7) return 1;
  if (daysPastDue <= 30) return 2;
  if (daysPastDue <= 90) return 3;
  return 4;
}
