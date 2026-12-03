import type { Clock } from "../clock";
import { ApiError } from "../errors";

/** CoinGecko's public price endpoint, usable without a key. */
const URL_USDC_IDR =
  "https://api.coingecko.com/api/v3/simple/price?ids=usd-coin&vs_currencies=idr&include_last_updated_at=true";
const TIMEOUT_MS = 10_000;
/** The keyless limit is shared per address, so an answer is reused briefly. */
const REUSE_MS = 60_000;
/** Older than this and the rate is no longer "live". */
const MAX_AGE_S = 3_600;
/** A rate outside this range is a broken answer, not a market move. */
const PLAUSIBLE = { min: 5_000, max: 100_000 };

export interface UsdcRate {
  idrPerUsdc: number;
  updatedAt: string;
}

export type RateSource = () => Promise<UsdcRate>;

export function usdcRateSource(clock: Clock): RateSource {
  let held: { rate: UsdcRate; atMs: number } | null = null;
  return async () => {
    const nowMs = clock.nowMs();
    if (held && nowMs - held.atMs < REUSE_MS) return held.rate;
    let answer: { idr?: number; last_updated_at?: number } | undefined;
    try {
      const response = await fetch(URL_USDC_IDR, {
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (response.ok) {
        const body = (await response.json()) as Record<string, typeof answer>;
        answer = body["usd-coin"];
      }
    } catch (error) {
      console.error("usdc rate could not be read", error);
    }
    const idr = answer?.idr;
    const updated = answer?.last_updated_at;
    if (
      !idr ||
      !updated ||
      idr < PLAUSIBLE.min ||
      idr > PLAUSIBLE.max ||
      nowMs / 1000 - updated > MAX_AGE_S
    ) {
      throw new ApiError(503, "RATE_UNAVAILABLE");
    }
    const rate = {
      idrPerUsdc: idr,
      updatedAt: new Date(updated * 1000).toISOString(),
    };
    held = { rate, atMs: nowMs };
    return rate;
  };
}

/** MockIDRX has 2 decimals, so the swap's rate counts hundredths of a Rupiah per USDC. */
const IDRX_UNITS_PER_RUPIAH = 100;

/** The swap contract's own rate, so the Rupiah a holder is credited is what the swap pays. */
export function swapRateSource(
  swap: { rate(): Promise<bigint> },
  clock: Clock,
): RateSource {
  return async () => {
    const units = await swap.rate().catch((error) => {
      console.error("swap rate could not be read", error);
      throw new ApiError(503, "RATE_UNAVAILABLE");
    });
    return {
      idrPerUsdc: Number(units) / IDRX_UNITS_PER_RUPIAH,
      updatedAt: new Date(clock.nowMs()).toISOString(),
    };
  };
}
