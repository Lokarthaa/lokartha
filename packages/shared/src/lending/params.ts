/**
 * Financing parameters from docs/PRD.md (§2, §4.2, §5, §7). Amounts are whole
 * Rupiah, rates are basis points per year. Values the PRD leaves open are
 * marked ASSUMPTION.
 */

export const SEGMENTS = ["micro", "small"] as const;
export type Segment = (typeof SEGMENTS)[number];

export type PricedGrade = "A" | "B" | "C";

/** Whole months a loan may run, one installment a month. Mirrors `Limits.MIN_MONTHS` and `MAX_MONTHS`. */
export const LOAN_MONTHS = { min: 3, max: 36 } as const;
/**
 * The rate a lender may set on a direct loan, per year in bps (the first lender sets it, later
 * lenders join at it). Mirrors `Limits.MIN_APR_BPS` and `MAX_APR_BPS`.
 */
export const LENDER_APR_BPS = { min: 750, max: 1_200 } as const;
/** A month is 30 days: installment `k` falls due `k * 30` days after the start. Mirrors `Limits.DAYS_PER_MONTH`. */
export const DAYS_PER_MONTH = 30;

export interface SegmentParams {
  minPrincipal: number;
  maxPrincipal: number;
  minTenorDays: number;
  maxTenorDays: number;
  /** Micro repays in monthly installments; small repays once, at the end of the invoice term. */
  repayment: "monthly" | "bullet";
  /** Koperasi first-loss share of each loan (§5.1: 10–20%). */
  juniorBps: number;
  /** Share of the invoice value paid out (small segment, §6.2). */
  advanceBps: number | null;
}

export const SEGMENT_PARAMS: Record<Segment, SegmentParams> = {
  micro: {
    minPrincipal: 2_000_000,
    maxPrincipal: 25_000_000,
    minTenorDays: LOAN_MONTHS.min * DAYS_PER_MONTH,
    maxTenorDays: LOAN_MONTHS.max * DAYS_PER_MONTH,
    repayment: "monthly",
    juniorBps: 2_000,
    advanceBps: null,
  },
  small: {
    minPrincipal: 25_000_000,
    maxPrincipal: 150_000_000,
    minTenorDays: 30,
    maxTenorDays: 180,
    repayment: "bullet",
    juniorBps: 1_500,
    advanceBps: 7_000,
  },
};

/** Borrower APR per grade (§4.2). */
export const GRADE_APR_BPS: Record<PricedGrade, number> = {
  A: 900,
  B: 1_050,
  C: 1_200,
};

/** Credit line as a share of average monthly revenue (§4.2). ASSUMPTION: C is not given; 15%. */
export const GRADE_LIMIT_BPS: Record<PricedGrade, number> = {
  A: 3_500,
  B: 2_500,
  C: 1_500,
};

/** Fixed yield promised to the Senior Pool (§5.1: 6–8%). ASSUMPTION: 7%. */
export const SENIOR_RATE_BPS = 700;
/** Rupiah per USDC for the mock off-ramp. ASSUMPTION. */
export const IDR_PER_USDC = 16_000;
/** QRIS revenue split (§7.1): this share of each sale goes to the installment. */
export const QRIS_INSTALLMENT_BPS = 1_000;
/** Group liability for grade C (§4.2): 3 to 5 members. */
export const GUARANTORS_MIN = 3;
export const GUARANTORS_MAX = 5;

export const BPS = 10_000;
export const DAYS_PER_YEAR = 365;
