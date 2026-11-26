import { describe, expect, it } from "vitest";
import { floorRupiah } from "./money";

describe("floorRupiah", () => {
  it("floors a token amount to the whole Rupiah instead of refusing it", () => {
    expect(floorRupiah(0n)).toBe(0);
    // Less than a Rupiah of idle cash is no cash, and no error.
    expect(floorRupiah(99n)).toBe(0);
    expect(floorRupiah(100n)).toBe(1);
    expect(floorRupiah(12_345_699n)).toBe(123_456);
  });

  it("floors a negative amount towards minus infinity", () => {
    expect(floorRupiah(-1n)).toBe(-1);
    expect(floorRupiah(-100n)).toBe(-1);
    expect(floorRupiah(-101n)).toBe(-2);
  });
});
