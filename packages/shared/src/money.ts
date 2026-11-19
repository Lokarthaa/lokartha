import { z } from "zod";

/** Whole rupiah as a safe, non-negative integer. */
export const rupiah = z.number().int().nonnegative();

/** UTC calendar date, `YYYY-MM-DD`. */
export const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** Contract token units per rupiah (1 Rupiah = 100 units). */
export const UNITS_PER_RUPIAH = 100n;

export function toUnits(rp: number): bigint {
  if (!Number.isSafeInteger(rp)) {
    throw new RangeError("rupiah must be a safe integer");
  }
  return BigInt(rp) * UNITS_PER_RUPIAH;
}

export function fromUnits(u: bigint): number {
  const rp = u / UNITS_PER_RUPIAH;
  if (
    rp > BigInt(Number.MAX_SAFE_INTEGER) ||
    rp < BigInt(Number.MIN_SAFE_INTEGER)
  ) {
    throw new RangeError("units out of safe integer range");
  }
  return Number(rp);
}
