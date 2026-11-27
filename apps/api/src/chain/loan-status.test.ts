import { describe, expect, it } from "vitest";
import { CHAIN_LOAN_STATUS_NAMES, disbursedStatusOf } from "./loan-status";

describe("the contract's loan statuses", () => {
  it("names a loan that has been paid out by its value on chain", () => {
    expect(
      CHAIN_LOAN_STATUS_NAMES.map((_, code) => disbursedStatusOf(code)),
    ).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      "Active",
      "Restructured",
      "Repaid",
      "Defaulted",
      "WrittenOff",
    ]);
    expect(disbursedStatusOf(11)).toBeUndefined();
  });
});
