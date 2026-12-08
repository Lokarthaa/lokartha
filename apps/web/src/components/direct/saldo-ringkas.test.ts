import { describe, expect, it } from "vitest";
import type { WalletTransfer } from "@/lib/wallet";
import { arusBulanIni } from "./saldo-ringkas";

const row = (
  kind: "topup" | "withdraw",
  amount: number,
  createdAt: string,
  status: WalletTransfer["status"] = "succeeded",
): WalletTransfer => ({
  id: `${kind}-${amount}-${createdAt}`,
  kind,
  status,
  amount,
  qrString: null,
  bank: null,
  accountHolder: null,
  accountLast4: null,
  failureCode: null,
  createdAt,
});

describe("this month's money", () => {
  it("counts only finished movements of the current month", () => {
    const wallet = {
      balance: 0,
      topupAvailable: true,
      entries: [],
      transfers: [
        row("topup", 1_000, "2026-12-06T10:00:00.000Z"),
        row("withdraw", 300, "2026-12-07T10:00:00.000Z"),
        row("topup", 50, "2026-12-07T11:00:00.000Z", "pending"),
        row("topup", 9_999, "2026-11-30T10:00:00.000Z"),
      ],
    };
    expect(arusBulanIni(wallet, new Date("2026-12-08T00:00:00.000Z"))).toEqual({
      masuk: 1_000,
      keluar: 300,
    });
  });
});
