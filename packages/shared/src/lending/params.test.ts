import { describe, expect, it } from "vitest";
import * as lending from "./index";
import {
  DAYS_PER_MONTH,
  GRADE_APR_BPS,
  LENDER_APR_BPS,
  LOAN_MONTHS,
  SEGMENT_PARAMS,
} from "./params";

describe("loan terms and rates", () => {
  it("mirror the contract Limits", () => {
    expect(LOAN_MONTHS).toEqual({ min: 3, max: 36 });
    expect(LENDER_APR_BPS).toEqual({ min: 750, max: 1200 });
    expect(DAYS_PER_MONTH).toBe(30);
  });

  it("keep the grade rates of the koperasi pool inside the lender range", () => {
    expect(GRADE_APR_BPS).toEqual({ A: 900, B: 1_050, C: 1_200 });
    for (const apr of Object.values(GRADE_APR_BPS)) {
      expect(apr).toBeGreaterThanOrEqual(LENDER_APR_BPS.min);
      expect(apr).toBeLessThanOrEqual(LENDER_APR_BPS.max);
    }
  });

  it("make a micro loan monthly, with its bounds in 30-day months", () => {
    expect(SEGMENT_PARAMS.micro.repayment).toBe("monthly");
    expect(SEGMENT_PARAMS.micro.minTenorDays).toBe(3 * 30);
    expect(SEGMENT_PARAMS.micro.maxTenorDays).toBe(36 * 30);
  });

  it("no longer export the free-form tenor of a direct loan", () => {
    expect("DIRECT_TENOR_DAYS" in lending).toBe(false);
    expect("INSTALLMENT_EVERY" in lending).toBe(false);
    expect("installmentCount" in lending).toBe(false);
  });
});
