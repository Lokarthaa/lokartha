import { afterEach, describe, expect, it, vi } from "vitest";
import { usdcRateSource } from "./rates";

const NOW_MS = Date.UTC(2026, 11, 8, 4, 0, 0);

function answer(idr: number) {
  return new Response(
    JSON.stringify({
      "usd-coin": { idr, last_updated_at: Math.floor(NOW_MS / 1000) - 60 },
    }),
  );
}

describe("usdcRateSource", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("reuses a good answer for a minute", async () => {
    const fetch = vi.fn(async () => answer(16_500));
    vi.stubGlobal("fetch", fetch);
    let now = NOW_MS;
    const rate = usdcRateSource({ nowMs: () => now });
    expect((await rate()).idrPerUsdc).toBe(16_500);
    now += 59_000;
    await rate();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("does not make every page wait on CoinGecko again after it failed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fetch = vi.fn(async (): Promise<Response> => {
      throw new Error("timed out");
    });
    vi.stubGlobal("fetch", fetch);
    let now = NOW_MS;
    const rate = usdcRateSource({ nowMs: () => now });
    await expect(rate()).rejects.toMatchObject({ code: "RATE_UNAVAILABLE" });
    now += 10_000;
    await expect(rate()).rejects.toMatchObject({ code: "RATE_UNAVAILABLE" });
    expect(fetch).toHaveBeenCalledTimes(1);

    // Half a minute later it is asked again, and a good answer is used.
    fetch.mockImplementation(async () => answer(16_400));
    now += 21_000;
    expect((await rate()).idrPerUsdc).toBe(16_400);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
