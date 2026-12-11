import { toUnits } from "@lokartha/shared";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../config";
import { chainPaymentUnits, unsupportedReason } from "./pool-chain";

const due = toUnits(2_015_000);

describe("chainPaymentUnits: what one repayment mints into the pool", () => {
  const base = { totalDue: due, termMonths: 3, closing: false, committed: 0n };

  it("is the amount paid, in token units", () => {
    expect(chainPaymentUnits({ ...base, paid: 500_000 })).toBe(
      toUnits(500_000),
    );
  });

  it("never exceeds what the loan on chain still owes", () => {
    expect(
      chainPaymentUnits({ ...base, committed: due - 100n, paid: 500_000 }),
    ).toBe(100n);
    expect(chainPaymentUnits({ ...base, committed: due, paid: 1 })).toBe(0n);
  });

  it("closes the chain loan on the last payment when only rounding is left", () => {
    expect(
      chainPaymentUnits({
        ...base,
        committed: due - toUnits(500_003),
        paid: 500_000,
        closing: true,
      }),
    ).toBe(toUnits(500_003));
  });

  it("does not invent money when the gap is more than rounding", () => {
    expect(
      chainPaymentUnits({
        ...base,
        committed: due - toUnits(600_000),
        paid: 500_000,
        closing: true,
      }),
    ).toBe(toUnits(500_000));
  });
});

describe("unsupportedReason: which loans the pool contract can hold", () => {
  const loan = {
    segment: "micro",
    principal: 5_000_000,
    repayment: "monthly",
  } as const;

  it("takes a monthly micro loan of 3 to 36 months", () => {
    for (const months of [3, 12, 36]) {
      expect(unsupportedReason(loan, months)).toBeNull();
    }
  });

  it("refuses a term outside 3 to 36 months", () => {
    expect(unsupportedReason(loan, 2)).toBe("OUT_OF_CONTRACT_RANGE");
    expect(unsupportedReason(loan, 37)).toBe("OUT_OF_CONTRACT_RANGE");
  });

  it("refuses a bullet loan, a small-segment loan and a principal out of range", () => {
    expect(unsupportedReason({ ...loan, repayment: "bullet" }, 3)).toBe(
      "BULLET_NOT_SUPPORTED",
    );
    expect(unsupportedReason({ ...loan, segment: "small" }, 3)).toBe(
      "BULLET_NOT_SUPPORTED",
    );
    expect(unsupportedReason({ ...loan, principal: 1_000_000 }, 3)).toBe(
      "OUT_OF_CONTRACT_RANGE",
    );
  });
});

describe("POOL_ONCHAIN", () => {
  const env = (value?: string) => {
    const hex = (byte: string) => `0x${byte.repeat(32)}`;
    return {
      DATABASE_URL: "postgres://localhost/x",
      PRIVY_APP_ID: "app",
      NULLIFIER_HMAC_KEY: "11".repeat(32),
      ACCOUNT_FINGERPRINT_HMAC_KEY: "22".repeat(32),
      COLUMN_ENCRYPTION_KEY: "33".repeat(32),
      CHAIN_RPC_URL: "http://127.0.0.1:8545",
      CHAIN_ID: "84532",
      DEPLOYMENTS_FILE: "contracts/deployments/84532.json",
      FEE_RECIPIENT_ADDRESS: "0x1111111111111111111111111111111111111111",
      RELAYER_PRIVATE_KEY: hex("a1"),
      ATTESTOR_PRIVATE_KEY: hex("a2"),
      SCORER_PRIVATE_KEY: hex("a3"),
      BRIDGE_PRIVATE_KEY: hex("a4"),
      ...(value === undefined ? {} : { POOL_ONCHAIN: value }),
    };
  };

  it("is off unless it is exactly true", () => {
    expect(loadConfig(env()).poolOnchain).toBe(false);
    expect(loadConfig(env("1")).poolOnchain).toBe(false);
    expect(loadConfig(env("true")).poolOnchain).toBe(true);
  });
});
