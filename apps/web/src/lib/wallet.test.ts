import { describe, expect, it } from "vitest";
import { ApiError } from "./api";
import {
  swapErrorMessage,
  swapProblem,
  transferProblem,
  transferTitle,
  usdcEstimate,
  usdcUnits,
} from "./wallet";

const ok = {
  channel: "GOPAY" as const,
  amount: 50_000,
  accountNumber: "081234567890",
  accountHolder: "Toko Grosir",
  balance: 100_000,
};

describe("transferProblem", () => {
  it("accepts a complete transfer within the saldo and the limits", () => {
    expect(transferProblem(ok)).toBeNull();
    expect(
      transferProblem({ ...ok, channel: "BCA", accountNumber: "1234567890" }),
    ).toBeNull();
  });

  it.each([
    [{ accountHolder: " " }, /nama penerima/i],
    [{ accountNumber: "6281234567890" }, /diawali 08/],
    [{ channel: "BCA" as const, accountNumber: "12" }, /nomor rekening/i],
    [{ amount: 0 }, /nominal/i],
    [{ amount: 100_001 }, /saldo/i],
    [{ amount: 9_999 }, /paling sedikit Rp\s?10\.000/i],
    [{ amount: 10_000_001, balance: 20_000_000 }, /paling banyak/i],
  ])("explains what is wrong with %o", (patch, message) => {
    expect(transferProblem({ ...ok, ...patch })).toMatch(message);
  });
});

describe("transferTitle", () => {
  it("names the recipient and the destination", () => {
    expect(
      transferTitle({
        kind: "withdraw",
        bank: "GOPAY",
        accountHolder: "Toko Grosir",
        accountLast4: "7890",
      }),
    ).toBe("Kirim ke Toko Grosir · GoPay •••• 7890");
    expect(
      transferTitle({
        kind: "topup",
        bank: null,
        accountHolder: null,
        accountLast4: null,
      }),
    ).toBe("Isi saldo");
  });
});

it("names a code that paid a loan", () => {
  expect(
    transferTitle({
      kind: "topup",
      forLoan: true,
      bank: null,
      accountHolder: null,
      accountLast4: null,
    }),
  ).toBe("Bayar pinjaman lewat QRIS");
});

it("names a top-up that came from USDC", () => {
  expect(
    transferTitle({
      kind: "topup",
      bank: "USDC",
      accountHolder: null,
      accountLast4: null,
    }),
  ).toBe("Isi saldo dari USDC");
});

describe("usdcEstimate", () => {
  it("turns an amount of USDC into whole Rupiah at the given rate", () => {
    expect(usdcEstimate("10", 16_000)).toBe(160_000);
    expect(usdcEstimate("0,5", 16_000)).toBe(8_000);
    expect(usdcEstimate("1.234567", 16_000)).toBe(19_753);
  });

  it.each(["", "abc", "-1", "0"])("is nothing for %o", (raw) => {
    expect(usdcEstimate(raw, 16_000)).toBeNull();
  });
});

describe("usdcUnits", () => {
  it("reads an amount into millionths without rounding errors", () => {
    expect(usdcUnits("10")).toBe(10_000_000);
    expect(usdcUnits(" 0,5 ")).toBe(500_000);
    expect(usdcUnits("1.234567")).toBe(1_234_567);
    expect(usdcUnits("0.29")).toBe(290_000);
  });

  it.each(["", "abc", "0", "1.2345678", "1.000,5"])(
    "is nothing for %o",
    (raw) => {
      expect(usdcUnits(raw)).toBeNull();
    },
  );
});

describe("swapProblem", () => {
  const ok = { units: 10_000_000, balance: "20000000", idrPerUsdc: 18_000 };

  it("lets a covered amount through", () => {
    expect(swapProblem(ok)).toBeNull();
    expect(swapProblem({ ...ok, balance: null })).toBeNull();
  });

  it("names what stops it", () => {
    expect(swapProblem({ ...ok, units: null })).toMatch(/jumlah/i);
    expect(swapProblem({ ...ok, units: 100_000 })).toMatch(/Rp\s?10\.000/);
    expect(
      swapProblem({ ...ok, units: 2_000_000_000, balance: "3000000000" }),
    ).toMatch(/25\.000\.000/);
    expect(swapProblem({ ...ok, balance: "1000000" })).toMatch(/tidak cukup/i);
  });
});

describe("swapErrorMessage", () => {
  it("explains a refusal by the API", () => {
    expect(swapErrorMessage(new ApiError(409, "QUOTE_EXPIRED"))).toMatch(
      /harga/i,
    );
    expect(swapErrorMessage(new ApiError(503, "RATE_UNAVAILABLE"))).toMatch(
      /kurs/i,
    );
  });

  it("says when the signature was declined in the wallet", () => {
    expect(swapErrorMessage({ code: 4001 })).toMatch(/dibatalkan/i);
  });
});
