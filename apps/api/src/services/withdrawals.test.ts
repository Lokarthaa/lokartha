import { describe, expect, it } from "vitest";
import { wholeRupiah } from "./withdrawals";

describe("wholeRupiah", () => {
  it("floors a token amount to the whole Rupiah instead of refusing it", () => {
    expect(wholeRupiah(0n)).toBe(0);
    // Less than a Rupiah of idle cash is no cash, and no error.
    expect(wholeRupiah(99n)).toBe(0);
    expect(wholeRupiah(100n)).toBe(1);
    expect(wholeRupiah(12_345_699n)).toBe(123_456);
  });
});
