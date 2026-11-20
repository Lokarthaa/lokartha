import type { BankStatement, BankTransaction } from "../evidence";
import { addDays, windowOf } from "./window";

export const APPLICATION_DATE = "2026-04-11";
export const WINDOW_START: string = windowOf(APPLICATION_DATE).start;
export const WINDOW_END: string = windowOf(APPLICATION_DATE).end;

export interface TxSpec {
  /** Day offset from the window start (0 = first window day). */
  offset: number;
  direction: "in" | "out";
  amount: number;
  party: string;
  desc?: string;
}

export const HOLDER = "Siti Aminah";

/** Builds a statement with consistent running balances from sorted specs. */
export function buildStatement(
  specs: readonly TxSpec[],
  opts: {
    periodStartOffset?: number;
    holder?: string;
    openingBalance?: number;
    accountOpenedAt?: string;
  } = {},
): BankStatement {
  const opening = opts.openingBalance ?? 5_000_000;
  let balance = opening;
  const sorted = [...specs].sort((a, b) => a.offset - b.offset);
  const transactions: BankTransaction[] = sorted.map((s) => {
    balance += s.direction === "in" ? s.amount : -s.amount;
    return {
      date: addDays(WINDOW_START, s.offset),
      amount: s.amount,
      direction: s.direction,
      counterpartyName: s.party,
      description:
        s.desc ?? (s.direction === "in" ? "transfer masuk" : "transfer keluar"),
      balanceAfter: balance,
    };
  });
  return {
    accountHolderName: opts.holder ?? HOLDER,
    accountFingerprint: "fp-test-1",
    ...(opts.accountOpenedAt !== undefined
      ? { accountOpenedAt: opts.accountOpenedAt }
      : {}),
    periodStart: addDays(WINDOW_START, opts.periodStartOffset ?? 0),
    periodEnd: WINDOW_END,
    openingBalance: opening,
    transactions,
  };
}

/** A healthy stall: daily small sales, QRIS every third day, weekly supplier buy. */
export function healthySpecs(from = 0, to = 90): TxSpec[] {
  const specs: TxSpec[] = [];
  for (let d = from; d <= to; d++) {
    specs.push({
      offset: d,
      direction: "in",
      amount: 150_000,
      party: `PEMBELI ${(d % 6) + 1}`,
    });
    if (d % 3 === 0) {
      specs.push({
        offset: d,
        direction: "in",
        amount: 400_000,
        party: "QRIS SETTLEMENT",
        desc: "settlement qris",
      });
    }
    if (d % 7 === 0) {
      specs.push({
        offset: d,
        direction: "out",
        amount: 300_000,
        party: "TOKO GROSIR MAKMUR",
      });
    }
  }
  return specs;
}

/** QRIS settlements matching the QRIS credits in `healthySpecs`. */
export function healthyQris(scale = 1): {
  merchantName: string;
  settlements: {
    date: string;
    grossAmount: number;
    netAmount: number;
    transactionCount: number;
  }[];
} {
  const settlements = [];
  for (let d = 0; d <= 90; d += 3) {
    settlements.push({
      date: addDays(WINDOW_START, d),
      grossAmount: Math.round(400_000 * scale),
      netAmount: Math.round(400_000 * scale),
      transactionCount: 10,
    });
  }
  return { merchantName: "Warung Siti", settlements };
}

export const APPLICANT = {
  ekycName: "Siti Aminah",
  applicationDate: APPLICATION_DATE,
  accountReusedByOtherApplicant: false,
};
