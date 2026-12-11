import {
  buildSchedule,
  DAYS_PER_MONTH,
  GRADE_APR_BPS,
  type Installment,
  LOAN_MONTHS,
  type PricedGrade,
  SEGMENT_PARAMS,
  type Segment,
} from "@lokartha/shared";
import { type Bahasa, LOKAL } from "./bahasa";

export type { PricedGrade, Segment };
export { GRADE_APR_BPS, SEGMENT_PARAMS };

export const SEGMENT_LABEL: Record<Segment, string> = {
  micro: "Usaha mikro · pinjaman arus kas",
  small: "Usaha kecil · pembiayaan faktur/PO",
};

export function validatePrincipal(segment: Segment, rp: number): string | null {
  const { minPrincipal, maxPrincipal } = SEGMENT_PARAMS[segment];
  if (!Number.isInteger(rp) || rp <= 0)
    return "Masukkan jumlah dalam Rupiah penuh.";
  if (rp < minPrincipal) return `Jumlah minimal ${formatRupiah(minPrincipal)}.`;
  if (rp > maxPrincipal)
    return `Jumlah maksimal ${formatRupiah(maxPrincipal)}.`;
  return null;
}

export interface Simulation {
  aprBps: number;
  schedule: Installment[];
  totalDue: number;
  totalInterest: number;
}

/** The PRD repayment plan for a grade, from today (PRD §4.2, §2). */
export function simulate(
  segment: Segment,
  principal: number,
  grade: PricedGrade,
  tenorDays: number,
): Simulation {
  const aprBps = GRADE_APR_BPS[grade];
  const repayment = SEGMENT_PARAMS[segment].repayment;
  const startDate = new Date().toISOString().slice(0, 10);
  const schedule = buildSchedule(
    repayment === "monthly"
      ? {
          principal,
          aprBps,
          repayment: "monthly",
          termMonths: Math.min(
            LOAN_MONTHS.max,
            Math.max(LOAN_MONTHS.min, Math.ceil(tenorDays / DAYS_PER_MONTH)),
          ),
          startDate,
        }
      : {
          principal,
          aprBps,
          repayment: "bullet",
          tenorDays,
          startDate,
        },
  );
  const totalDue = schedule.reduce((sum, row) => sum + row.amount, 0);
  return { aprBps, schedule, totalDue, totalInterest: totalDue - principal };
}

const rupiahDigits = new Intl.NumberFormat("id-ID", {
  maximumFractionDigits: 0,
});

/** "Rp253.500": the prefix is glued to the number, dots between thousands (docs/DESIGN.md 12). */
export function formatRupiah(rp: number): string {
  const digits = rupiahDigits.format(Math.abs(rp));
  return `${rp < 0 ? "-" : ""}Rp${digits}`;
}

export function formatPercent(fraction: number): string {
  return `${(fraction * 100).toFixed(1).replace(".", ",")}%`;
}

export function formatBps(bps: number): string {
  return formatPercent(bps / 10_000);
}

export function formatUsdc(amount: number): string {
  return `${amount.toLocaleString("id-ID", { maximumFractionDigits: 2 })} USDC`;
}

export function formatDay(iso: string, b: Bahasa = "id"): string {
  return new Date(`${iso.slice(0, 10)}T00:00:00Z`).toLocaleDateString(
    LOKAL[b],
    {
      day: "numeric",
      month: "short",
      year: "numeric",
      timeZone: "UTC",
    },
  );
}

/** "Kamis, 11 Des": the weekday matters, installments fall due on one. */
export function formatHari(iso: string, b: Bahasa = "id"): string {
  return new Date(`${iso.slice(0, 10)}T00:00:00Z`).toLocaleDateString(
    LOKAL[b],
    {
      weekday: "long",
      day: "numeric",
      month: "short",
      timeZone: "UTC",
    },
  );
}
