import type { Clock } from "../clock";
import { ApiError } from "../errors";
import type { UsdcSwap } from "./usdc";

/** CoinGecko's public price endpoint, usable without a key. */
const URL_USDC_IDR =
  "https://api.coingecko.com/api/v3/simple/price?ids=usd-coin&vs_currencies=idr&include_last_updated_at=true";
/** A page waits on this answer, so a slow CoinGecko is given up on quickly. */
const TIMEOUT_MS = 4_000;
/** The keyless limit is shared per address, so an answer is reused briefly. */
const REUSE_MS = 60_000;
/** After a failed read, ask again only after this, so pages do not each wait on it. */
const RETRY_MS = 30_000;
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
  let failedAtMs: number | null = null;
  return async () => {
    const nowMs = clock.nowMs();
    if (held && nowMs - held.atMs < REUSE_MS) return held.rate;
    if (failedAtMs !== null && nowMs - failedAtMs < RETRY_MS) {
      throw new ApiError(503, "RATE_UNAVAILABLE");
    }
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
      failedAtMs = nowMs;
      throw new ApiError(503, "RATE_UNAVAILABLE");
    }
    failedAtMs = null;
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
/** The swap's own bounds (MIN_RATE and MAX_RATE in the contract). */
const SWAP_RATE_BOUNDS = { min: 100_000n, max: 10_000_000n };
/** The swap refuses a bigger move than 10% per update; stay a little inside it. */
const MAX_STEP_BPS = 950n;
/** Not worth a transaction for a smaller drift than this (0.5%). */
const REFRESH_DRIFT_BPS = 50n;
/** Refresh at least this often (seconds); the contract stops swaps after an hour. */
const REFRESH_AFTER_S = 600;

/**
 * The swap contract's rate, kept in step with the market. A contract cannot fetch a price, so the first quote
 * after the rate drifts or ages pushes the market rate in (the relayer pays), and every quote reads back what
 * the contract holds, so the Rupiah a holder is credited is what the swap pays. When the market feed is down the
 * contract's own rate is used for as long as the contract itself would accept it.
 */
export function swapRateSource(
  swap: UsdcSwap,
  market: RateSource,
  clock: Clock,
): RateSource {
  let refreshing: Promise<void> | null = null;

  const refresh = async (): Promise<void> => {
    const nowS = Math.floor(clock.nowMs() / 1000);
    const held = await swap.read();
    const age = nowS - held.updatedAt;
    let target: bigint | null = null;
    try {
      const { idrPerUsdc } = await market();
      target = BigInt(Math.round(idrPerUsdc * IDRX_UNITS_PER_RUPIAH));
    } catch (error) {
      // No market price: keep what the contract holds if it will still accept it.
      if (age < MAX_AGE_S) return;
      throw error;
    }
    if (target < SWAP_RATE_BOUNDS.min) target = SWAP_RATE_BOUNDS.min;
    if (target > SWAP_RATE_BOUNDS.max) target = SWAP_RATE_BOUNDS.max;
    const step = (held.rate * MAX_STEP_BPS) / 10_000n;
    if (target > held.rate + step) target = held.rate + step;
    if (target < held.rate - step) target = held.rate - step;
    const drift = target > held.rate ? target - held.rate : held.rate - target;
    const drifted = drift * 10_000n > held.rate * REFRESH_DRIFT_BPS;
    if (!drifted && age < REFRESH_AFTER_S) return;
    await swap.update(target);
  };

  return async () => {
    try {
      // One refresh at a time; quotes that arrive meanwhile wait for it.
      refreshing ??= refresh().finally(() => {
        refreshing = null;
      });
      await refreshing;
      const { rate, updatedAt } = await swap.read();
      return {
        idrPerUsdc: Number(rate) / IDRX_UNITS_PER_RUPIAH,
        updatedAt: new Date(updatedAt * 1000).toISOString(),
      };
    } catch (error) {
      if (error instanceof ApiError) throw error;
      console.error("swap rate could not be read or refreshed", error);
      throw new ApiError(503, "RATE_UNAVAILABLE");
    }
  };
}
