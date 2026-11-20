import { EXTRACTOR_RULES_HASH, EXTRACTOR_RULES_VERSION } from "../features";
import type { IcsInput } from "./types";

/** A strong, steady stall: Rp7 juta every week, healthy margin, clean evidence. */
export function strongInput(overrides: Partial<IcsInput> = {}): IcsInput {
  return {
    weeklyIncome: new Array<number>(13).fill(7_000_000),
    monthlyIncome: [30_000_000, 30_000_000, 30_000_000],
    weeklySalaryIncome: new Array<number>(13).fill(0),
    salaryPayments: [],
    salaryShare: 0,
    incomeConfident: 91_000_000,
    incomeAll: 91_000_000,
    businessExpense: 40_000_000,
    otherDebits: 0,
    negativeMonths: 0,
    avgIncomingConfidence: 0.95,
    uniquePayersPerMonth: 40,
    activeDaysPerWeek: new Array<number>(13).fill(6),
    sourceCount: 2,
    accountAgeMonths: 24,
    anomalies: [],
    extractorVersion: EXTRACTOR_RULES_VERSION,
    extractorHash: EXTRACTOR_RULES_HASH,
    ...overrides,
  };
}
