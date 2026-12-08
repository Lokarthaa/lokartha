import { describe, expect, it } from "vitest";
import { buildQris, readQris } from "./qris";

describe("readQris", () => {
  it("reads the merchant and a static code's missing amount", () => {
    const code = buildQris({
      merchantName: "Warung Bu Sri",
      merchantCity: "Bandung",
    });
    expect(readQris(code)).toEqual({
      merchantName: "Warung Bu Sri",
      merchantCity: "Bandung",
      amount: null,
    });
  });

  it("reads the amount a dynamic code carries", () => {
    const code = buildQris({
      merchantName: "Toko Kain",
      merchantCity: "Solo",
      amount: 25_000,
    });
    expect(readQris(code)?.amount).toBe(25_000);
  });

  it("refuses a code with a wrong check digit or that is not QRIS", () => {
    const code = buildQris({ merchantName: "A", merchantCity: "B" });
    expect(
      readQris(
        `${code.slice(0, -1)}0`.replace(/.$/, code.endsWith("0") ? "1" : "0"),
      ),
    ).toBeNull();
    expect(readQris("https://example.com")).toBeNull();
    expect(readQris("")).toBeNull();
  });
});
