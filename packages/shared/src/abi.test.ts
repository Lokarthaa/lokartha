import { describe, expect, it } from "vitest";
import {
  attestationRegistryAbi,
  directLoanBookAbi,
  invoiceBookAbi,
  koperasiPoolAbi,
  koperasiPoolFactoryAbi,
  lokarthaCreditSftAbi,
  mockIdrxAbi,
  mockUsdcSwapAbi,
  poolGovernanceAbi,
} from "./index";

type AbiItem = { type: string; name?: string };

const cases: [string, readonly AbiItem[], string][] = [
  ["mockIdrxAbi", mockIdrxAbi, "mintToPool"],
  ["attestationRegistryAbi", attestationRegistryAbi, "record"],
  ["poolGovernanceAbi", poolGovernanceAbi, "verifyApprovals"],
  ["koperasiPoolAbi", koperasiPoolAbi, "disburse"],
  ["koperasiPoolFactoryAbi", koperasiPoolFactoryAbi, "createPool"],
  ["directLoanBookAbi", directLoanBookAbi, "create"],
  ["invoiceBookAbi", invoiceBookAbi, "fund"],
  ["lokarthaCreditSftAbi", lokarthaCreditSftAbi, "slotOf"],
  ["mockIdrxAbi", mockIdrxAbi, "settleRedemption"],
  ["mockUsdcSwapAbi", mockUsdcSwapAbi, "swap"],
];

describe("contract abis", () => {
  it.each(cases)("%s is non-empty and has %s", (_name, abi, fn) => {
    expect(abi.length).toBeGreaterThan(0);
    expect(abi.some((i) => i.type === "function" && i.name === fn)).toBe(true);
  });
});
