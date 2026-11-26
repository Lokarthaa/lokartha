import {
  fromUnits,
  generatePersona,
  MAX_BPS,
  mulberry32,
} from "@lokartha/shared";
import { concat, type Hex, keccak256, stringToHex } from "viem";

/** The persona whose sales pattern every simulated warung follows. */
const PERSONA = "warung_qris_lancar";

/** A day's sales vary uniformly by this share around the daily mean. */
export const QRIS_NOISE = 0.3;

const WEEK_SECONDS = 604_800n;

let cachedMean: number | undefined;

/**
 * The persona's weekly QRIS turnover divided by seven: the mean of the gross
 * of its daily QRIS settlements, in Rupiah (not rounded).
 */
export function dailyQrisMean(): number {
  if (cachedMean === undefined) {
    const settlements = generatePersona(PERSONA).qris?.settlements ?? [];
    if (settlements.length === 0) throw new Error(`${PERSONA} has no QRIS`);
    const total = settlements.reduce((sum, row) => sum + row.grossAmount, 0);
    cachedMean = total / settlements.length;
  }
  return cachedMean;
}

/**
 * The gross QRIS sales of a loan's warung on `simDay` (`YYYY-MM-DD`), in whole
 * Rupiah. Synthetic and deterministic: a seeded draw of the persona's daily
 * mean, give or take {@link QRIS_NOISE}, so the same loan and day always sell
 * the same.
 */
export function qrisSalesFor(loanId: Hex, simDay: string): number {
  const digest = keccak256(concat([loanId, stringToHex(simDay)]));
  const next = mulberry32(Number.parseInt(digest.slice(2, 10), 16));
  const noise = 1 + (next() * 2 - 1) * QRIS_NOISE;
  return Math.max(0, Math.round(dailyQrisMean() * noise));
}

/** What the contract reports of a loan's schedule (token units, seconds). */
export interface ScheduleView {
  weeklyInstallment: bigint;
  scheduleStart: bigint;
  scheduleWeeks: number;
  paidSinceSchedule: bigint;
}

/**
 * What the installments of the weeks begun so far still lack, in Rupiah:
 * `weeklyInstallment * weeks - paidSinceSchedule`, never below zero. The weeks
 * begun are counted from the chain's time, at least one and at most the
 * schedule's own.
 */
export function weekShortfall(loan: ScheduleView, chainNowS: bigint): number {
  const elapsed = chainNowS - loan.scheduleStart;
  const begun =
    elapsed <= 0n ? 1n : (elapsed + WEEK_SECONDS - 1n) / WEEK_SECONDS;
  const weeks =
    begun > BigInt(loan.scheduleWeeks) ? BigInt(loan.scheduleWeeks) : begun;
  const lacking = loan.weeklyInstallment * weeks - loan.paidSinceSchedule;
  return lacking > 0n ? fromUnits(lacking) : 0;
}

/**
 * The share of a day's sales that goes to the pool: `bps` of the sales,
 * rounded down, and no more than the week's shortfall nor what the loan still
 * owes (both in Rupiah, with what is already on its way taken out).
 */
export function splitCut(input: {
  gross: number;
  bps: number;
  shortfall: number;
  due: number;
}): number {
  const share = Math.floor((input.gross * input.bps) / MAX_BPS);
  return Math.max(0, Math.min(share, input.shortfall, input.due));
}
