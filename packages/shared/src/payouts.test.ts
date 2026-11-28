import { describe, expect, it } from "vitest";
import { PAYOUT_DESTINATION_CODES, payoutLimit } from "./payouts";

describe("payoutLimit", () => {
  it.each(PAYOUT_DESTINATION_CODES)(
    "takes no transfer to %s below Rp10.000",
    (code) => {
      expect(payoutLimit(code, 9_999)).toEqual({ min: 10_000 });
      expect(payoutLimit(code, 10_000)).toBeNull();
    },
  );

  it("keeps a destination's own ceiling", () => {
    expect(payoutLimit("GOPAY", 10_000_001)).toEqual({ max: 10_000_000 });
    expect(payoutLimit("BCA", 100_000_000)).toBeNull();
  });
});
