import { GRADE_APR_BPS, type PricedGrade } from "./params";
import { PLATFORM_FEE_BPS } from "./servicing";

/** What a lender receives of a loan rate, after the platform's part. */
export function lenderNetBps(aprBps: number): number {
  return Math.max(0, aprBps - PLATFORM_FEE_BPS);
}

/**
 * Matching a scored request with the mandates lenders gave in advance.
 *
 * A lender states the lowest yearly rate they accept on a loan, the grades and
 * terms they fund, and how much they put up. A borrower states the highest
 * yearly rate they can pay. Both speak of the loan's one rate, which holds
 * every cost: the platform keeps 1,5 points of it (`PLATFORM_FEE_BPS`), so a
 * lender at 9% receives 7,5%. Cheaper mandates fill first; the rate everybody
 * gets is the highest minimum among the mandates used, a clearing rate. It
 * never goes above the borrower's limit.
 */

/** A manual-approval lender has this long to say yes before the room moves on. */
export const MATCH_APPROVAL_MS = 24 * 60 * 60_000;

/** The highest rate a borrower may set as their limit, everything included. */
export const BORROWER_MAX_APR_BPS = {
  min: 500,
  max: 2_400,
  /** The top grade rate: what a request was priced at before limits existed. */
  default: GRADE_APR_BPS.C,
} as const;

/** The lowest rate a lender may ask for: it must leave them something after the fee. */
export const LENDER_MIN_APR_BPS = {
  min: PLATFORM_FEE_BPS + 100,
  max: BORROWER_MAX_APR_BPS.max,
} as const;

export type MandateMode = "auto" | "manual";

export interface MatchMandate {
  id: string;
  lenderUserId: string;
  /** Lowest yearly rate accepted on the loan (the platform fee comes out of it). */
  minAprBps: number;
  grades: readonly PricedGrade[];
  /** Most this lender puts into one request. */
  maxPerLoan: number;
  minTenorDays: number;
  maxTenorDays: number;
  /** What is left of the allocation (and of the money behind it). */
  room: number;
  mode: MandateMode;
  /** Ties at the same rate go to the older mandate. */
  createdAtMs: number;
}

export interface MatchRequest {
  borrowerUserId: string;
  grade: PricedGrade;
  tenorDays: number;
  /** What is still to be filled, in whole Rupiah. */
  open: number;
  /** The borrower's limit. */
  maxAprBps: number;
  /**
   * The rate once it is set (the request was listed at it). Later mandates
   * match only if they accept it; it does not move.
   */
  fixedAprBps?: number | null;
  /** The smallest share, unless it completes the request. */
  minShare: number;
  /** Lenders already in this request: one share each. */
  lenders?: readonly string[];
}

export type MismatchReason =
  | "OWN_REQUEST"
  | "ALREADY_IN"
  | "GRADE"
  | "TENOR"
  /** Their minimum is above the borrower's limit (or the rate already set). */
  | "RATE"
  /** Nothing left of their allocation, or less than the smallest share. */
  | "NO_ROOM"
  /** They fit, but cheaper mandates already filled it. */
  | "NOT_NEEDED";

export interface MatchAllocation {
  mandateId: string;
  lenderUserId: string;
  amount: number;
  mode: MandateMode;
  minAprBps: number;
}

export interface MatchResult {
  /** The one rate of the loan; null when nobody matched and none was set. */
  aprBps: number | null;
  allocations: MatchAllocation[];
  /** Mandates left out, with why. */
  unmatched: Array<{ mandateId: string; reason: MismatchReason }>;
  /** Sum of the allocations. */
  filled: number;
}

/** Why a mandate cannot take part in a request at `limitBps`, or null if it can. */
export function mismatchOf(
  mandate: MatchMandate,
  request: Pick<
    MatchRequest,
    "borrowerUserId" | "grade" | "tenorDays" | "minShare" | "lenders"
  >,
  limitBps: number,
): MismatchReason | null {
  if (mandate.lenderUserId === request.borrowerUserId) return "OWN_REQUEST";
  if (request.lenders?.includes(mandate.lenderUserId)) return "ALREADY_IN";
  if (!mandate.grades.includes(request.grade)) return "GRADE";
  if (
    request.tenorDays < mandate.minTenorDays ||
    request.tenorDays > mandate.maxTenorDays
  ) {
    return "TENOR";
  }
  if (mandate.minAprBps > limitBps) return "RATE";
  if (Math.min(mandate.room, mandate.maxPerLoan) <= 0) return "NO_ROOM";
  return null;
}

/**
 * Fills `request.open` from the cheapest fitting mandates. Pure: the caller
 * records the allocations and moves the money.
 */
export function matchRequest(
  request: MatchRequest,
  mandates: readonly MatchMandate[],
): MatchResult {
  const fixed = request.fixedAprBps ?? null;
  const limit = Math.min(fixed ?? request.maxAprBps, request.maxAprBps);
  const unmatched: MatchResult["unmatched"] = [];
  const fitting: MatchMandate[] = [];
  for (const mandate of mandates) {
    const reason = mismatchOf(mandate, request, limit);
    if (reason) unmatched.push({ mandateId: mandate.id, reason });
    else fitting.push(mandate);
  }
  fitting.sort(
    (a, b) =>
      a.minAprBps - b.minAprBps ||
      a.createdAtMs - b.createdAtMs ||
      a.id.localeCompare(b.id),
  );
  const allocations: MatchAllocation[] = [];
  let left = Math.max(0, request.open);
  for (const mandate of fitting) {
    if (left <= 0) {
      unmatched.push({ mandateId: mandate.id, reason: "NOT_NEEDED" });
      continue;
    }
    const amount = Math.min(mandate.room, mandate.maxPerLoan, left);
    // A share below the minimum is only allowed when it completes the request.
    if (amount < request.minShare && amount !== left) {
      unmatched.push({ mandateId: mandate.id, reason: "NO_ROOM" });
      continue;
    }
    allocations.push({
      mandateId: mandate.id,
      lenderUserId: mandate.lenderUserId,
      amount,
      mode: mandate.mode,
      minAprBps: mandate.minAprBps,
    });
    left -= amount;
  }
  const clearing =
    allocations.length > 0
      ? Math.max(...allocations.map((a) => a.minAprBps))
      : null;
  return {
    aprBps: fixed ?? clearing,
    allocations,
    unmatched,
    filled: request.open - left,
  };
}

/**
 * The rate a request is listed at when it is accepted: the clearing rate of
 * what matched, else the grade's rate, never above the borrower's limit.
 */
export function listingRate(
  result: Pick<MatchResult, "aprBps">,
  grade: PricedGrade,
  maxAprBps: number,
): number {
  return Math.min(result.aprBps ?? GRADE_APR_BPS[grade], maxAprBps);
}
