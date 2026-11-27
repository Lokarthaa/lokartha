import { z } from "zod";

/** Whole rupiah as a safe, non-negative integer. */
export const rupiah = z.number().int().nonnegative();

function isRealCalendarDate(value: string): boolean {
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

/** UTC calendar date, `YYYY-MM-DD`. */
export const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(isRealCalendarDate, "not a real calendar date");

/** Contract token units per rupiah (1 Rupiah = 100 units). */
export const UNITS_PER_RUPIAH = 100n;

export function toUnits(rp: number): bigint {
  if (!Number.isSafeInteger(rp)) {
    throw new RangeError("rupiah must be a safe integer");
  }
  return BigInt(rp) * UNITS_PER_RUPIAH;
}

/** Exact inverse of toUnits; throws on values that are not whole rupiah. */
export function fromUnits(u: bigint): number {
  if (u % UNITS_PER_RUPIAH !== 0n) {
    throw new RangeError("units must be a whole multiple of 100");
  }
  const rp = u / UNITS_PER_RUPIAH;
  if (
    rp > BigInt(Number.MAX_SAFE_INTEGER) ||
    rp < BigInt(Number.MIN_SAFE_INTEGER)
  ) {
    throw new RangeError("units out of safe integer range");
  }
  return Number(rp);
}

/**
 * Whole Rupiah of `units`, rounded down (towards minus infinity, so also for a
 * negative amount). Unlike {@link fromUnits} it accepts any amount of units.
 */
export function floorRupiah(units: bigint): number {
  const whole = units / UNITS_PER_RUPIAH;
  return Number(units % UNITS_PER_RUPIAH < 0n ? whole - 1n : whole);
}
