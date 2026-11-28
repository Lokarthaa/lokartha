import { describe, expect, it } from "vitest";
import { generatePersona } from "../personas";
import { sixMonthHistory } from "../personas/history";
import { extractHistory, HISTORY_DAYS } from "./history";
import { RuleBasedExtractor } from "./rule-based";
import { addDays, daysBetween, windowOf } from "./window";

const { statement, qris } = sixMonthHistory(
  generatePersona("warung_qris_lancar", 1),
);
const applicationDate = addDays(statement.periodEnd, 1);
const applicant = {
  ekycName: statement.accountHolderName,
  applicationDate,
  accountReusedByOtherApplicant: false,
};
const extractor = new RuleBasedExtractor();
const input = { statement, ...(qris ? { qris } : {}), applicant };

describe("sixMonthHistory", () => {
  it("covers at least 182 days with balances that add up", () => {
    expect(
      daysBetween(statement.periodStart, statement.periodEnd) + 1,
    ).toBeGreaterThanOrEqual(HISTORY_DAYS);
    let balance = statement.openingBalance;
    for (const tx of statement.transactions) {
      balance += tx.direction === "in" ? tx.amount : -tx.amount;
      expect(tx.balanceAfter).toBe(balance);
      expect(balance).toBeGreaterThanOrEqual(0);
    }
    expect(qris?.settlements.at(0)?.date.slice(0, 7)).toBe(
      statement.periodStart.slice(0, 7),
    );
  });
});

describe("extractHistory", () => {
  const features = extractHistory(extractor, input);
  const recent = extractor.extract(input);

  it("reads 26 weeks and 6 months", () => {
    expect(features.window).toEqual({
      start: addDays(windowOf(applicationDate).start, -91),
      end: windowOf(applicationDate).end,
    });
    expect(features.observed.weeklyOut).toHaveLength(26);
    expect(features.inferred.weeklyIncome).toHaveLength(26);
    expect(features.inferred.monthlyIncome).toHaveLength(6);
    expect(features.observed.coverageDays).toBe(HISTORY_DAYS);
  });

  it("keeps the recent half as it is and adds the one before", () => {
    expect(features.inferred.monthlyIncome.slice(3)).toEqual(
      recent.inferred.monthlyIncome,
    );
    expect(features.inferred.incomeAll).toBeGreaterThan(
      recent.inferred.incomeAll * 1.5,
    );
  });

  it("names each anomaly once", () => {
    const codes = features.anomalies.map((a) => a.code);
    expect(new Set(codes).size).toBe(codes.length);
  });
});
