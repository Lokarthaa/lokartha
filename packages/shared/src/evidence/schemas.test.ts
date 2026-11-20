import { describe, expect, it } from "vitest";
import {
  ApplicantContext,
  BankStatement,
  BankTransaction,
  PayrollSlips,
  QrisSettlements,
} from "./schemas";

const validTx = {
  date: "2026-01-05",
  amount: 150_000,
  direction: "in",
  counterpartyName: "PEMBELI A",
  description: "QRIS settlement",
  balanceAfter: 1_150_000,
};

describe("BankTransaction", () => {
  it("accepts a valid transaction", () => {
    expect(BankTransaction.parse(validTx)).toEqual(validTx);
  });

  it("accepts a negative balanceAfter", () => {
    expect(
      BankTransaction.safeParse({ ...validTx, balanceAfter: -5_000 }).success,
    ).toBe(true);
  });

  it("rejects zero amount", () => {
    expect(BankTransaction.safeParse({ ...validTx, amount: 0 }).success).toBe(
      false,
    );
  });

  it("rejects a non zero-padded date", () => {
    expect(
      BankTransaction.safeParse({ ...validTx, date: "2026-1-5" }).success,
    ).toBe(false);
  });

  it("rejects an unknown direction", () => {
    expect(
      BankTransaction.safeParse({ ...validTx, direction: "sideways" }).success,
    ).toBe(false);
  });

  it("rejects fractional rupiah", () => {
    expect(
      BankTransaction.safeParse({ ...validTx, amount: 1000.5 }).success,
    ).toBe(false);
  });
});

describe("BankTransaction amount ceiling", () => {
  it("accepts exactly 1e12 and rejects more", () => {
    expect(
      BankTransaction.safeParse({ ...validTx, amount: 1e12 }).success,
    ).toBe(true);
    expect(
      BankTransaction.safeParse({ ...validTx, amount: 1e12 + 1 }).success,
    ).toBe(false);
  });
});

describe("BankStatement period and ordering", () => {
  const base = {
    accountHolderName: "Siti Aminah",
    accountFingerprint: "fp-123",
    periodStart: "2026-01-01",
    periodEnd: "2026-03-31",
    openingBalance: 1_000_000,
    transactions: [validTx],
  };
  const tx = (date: string) => ({ ...validTx, date });

  it("accepts a one-day period and an empty statement", () => {
    expect(
      BankStatement.safeParse({
        ...base,
        periodStart: "2026-01-05",
        periodEnd: "2026-01-05",
        transactions: [tx("2026-01-05")],
      }).success,
    ).toBe(true);
    expect(BankStatement.safeParse({ ...base, transactions: [] }).success).toBe(
      true,
    );
  });

  it("rejects periodStart after periodEnd", () => {
    expect(
      BankStatement.safeParse({
        ...base,
        periodStart: "2026-04-01",
        periodEnd: "2026-03-31",
        transactions: [],
      }).success,
    ).toBe(false);
  });

  it("rejects transactions before the start or after the end of the period", () => {
    expect(
      BankStatement.safeParse({ ...base, transactions: [tx("2025-12-31")] })
        .success,
    ).toBe(false);
    expect(
      BankStatement.safeParse({ ...base, transactions: [tx("2026-04-01")] })
        .success,
    ).toBe(false);
  });

  it("accepts same-day rows but rejects decreasing dates", () => {
    expect(
      BankStatement.safeParse({
        ...base,
        transactions: [tx("2026-01-05"), tx("2026-01-05"), tx("2026-01-06")],
      }).success,
    ).toBe(true);
    expect(
      BankStatement.safeParse({
        ...base,
        transactions: [tx("2026-01-06"), tx("2026-01-05")],
      }).success,
    ).toBe(false);
  });
});

describe("BankStatement", () => {
  const statement = {
    accountHolderName: "Siti Aminah",
    accountFingerprint: "fp-123",
    periodStart: "2026-01-01",
    periodEnd: "2026-03-31",
    openingBalance: 1_000_000,
    transactions: [validTx],
  };

  it("accepts a statement without accountOpenedAt", () => {
    expect(BankStatement.safeParse(statement).success).toBe(true);
  });

  it("accepts an optional accountOpenedAt", () => {
    expect(
      BankStatement.safeParse({ ...statement, accountOpenedAt: "2024-05-01" })
        .success,
    ).toBe(true);
  });

  it("accepts a negative opening balance (overdraft)", () => {
    expect(
      BankStatement.safeParse({ ...statement, openingBalance: -1 }).success,
    ).toBe(true);
  });

  it("rejects a fractional opening balance", () => {
    expect(
      BankStatement.safeParse({ ...statement, openingBalance: 1.5 }).success,
    ).toBe(false);
  });
});

describe("QrisSettlements", () => {
  const settlements = {
    merchantName: "Warung Siti",
    settlements: [
      {
        date: "2026-01-06",
        grossAmount: 1_000_000,
        netAmount: 993_000,
        transactionCount: 40,
      },
      {
        date: "2026-01-07",
        grossAmount: 500_000,
        netAmount: 496_500,
        transactionCount: 20,
        uniquePayers: 18,
      },
    ],
  };

  it("accepts settlements with and without uniquePayers", () => {
    expect(QrisSettlements.safeParse(settlements).success).toBe(true);
  });

  it("rejects fractional netAmount", () => {
    const bad = {
      ...settlements,
      settlements: [{ ...settlements.settlements[0], netAmount: 10.5 }],
    };
    expect(QrisSettlements.safeParse(bad).success).toBe(false);
  });
});

describe("PayrollSlips", () => {
  it("accepts valid slips", () => {
    const slips = {
      employerName: "PT Maju",
      slips: [{ month: "2026-10", netSalary: 3_000_000 }],
    };
    expect(PayrollSlips.safeParse(slips).success).toBe(true);
  });

  it.each(["2026-10-01", "2026-13", "2026-00", "2026-1"])(
    "rejects month %s",
    (month) => {
      const slips = {
        employerName: "PT Maju",
        slips: [{ month, netSalary: 3_000_000 }],
      };
      expect(PayrollSlips.safeParse(slips).success).toBe(false);
    },
  );
});

describe("ApplicantContext", () => {
  it("accepts a valid context", () => {
    const ctx = {
      ekycName: "Siti Aminah",
      applicationDate: "2026-04-01",
      accountReusedByOtherApplicant: false,
    };
    expect(ApplicantContext.parse(ctx)).toEqual(ctx);
  });

  it("rejects a non-boolean reuse flag", () => {
    expect(
      ApplicantContext.safeParse({
        ekycName: "A",
        applicationDate: "2026-04-01",
        accountReusedByOtherApplicant: "no",
      }).success,
    ).toBe(false);
  });
});
