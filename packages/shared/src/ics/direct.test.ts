/** Level 1 score from the PRD §4 variables a bank statement can prove. */
import { describe, expect, it } from "vitest";
import { addDays, RuleBasedExtractor } from "../features";
import { generatePersona, type PersonaId } from "../personas";
import { DIRECT_RULES, scoreDirect, utilityMonths } from "./direct";

function evidence(
  id: PersonaId,
  options: { name?: string; reused?: boolean } = {},
) {
  const { statement } = generatePersona(id, 1);
  const features = new RuleBasedExtractor().extract({
    statement,
    applicant: {
      ekycName: options.name ?? statement.accountHolderName,
      applicationDate: addDays(statement.periodEnd, 1),
      accountReusedByOtherApplicant: options.reused ?? false,
    },
  });
  return { statement, features };
}

const ask = { requested: 5_000_000, tenorDays: 28, defaultedBefore: false };

describe("weights (PRD §4.1)", () => {
  it("keeps the PRD weights of the variables level 1 can measure", () => {
    // Koperasi (20) is level 2; the FDC check (10) has no data source yet.
    expect(DIRECT_RULES.weights).toEqual({
      stability: 35,
      cashflow: 25,
      utility: 10,
    });
  });

  it("scores the weighted average over those weights", () => {
    const result = scoreDirect({ ...evidence("warung_qris_lancar"), ...ask });
    const { stability, cashflow, utility } = result.subscores;
    expect(result.score).toBe(
      Math.round((35 * stability + 25 * cashflow + 10 * utility) / 70),
    );
  });
});

describe("utility discipline (10%)", () => {
  const row = (date: string, description: string) => ({
    date,
    amount: 100_000,
    direction: "out" as const,
    counterpartyName: "x",
    description,
    balanceAfter: 0,
  });

  it("counts the months of the window with an electricity or phone payment", () => {
    const window = { start: "2026-07-01", end: "2026-09-29" };
    expect(
      utilityMonths(
        [
          row("2026-07-05", "PEMBELIAN TOKEN LISTRIK"),
          row("2026-07-20", "TAGIHAN INTERNET"),
          row("2026-09-02", "Pulsa Telkomsel"),
        ],
        window,
      ),
    ).toBe(2);
  });

  it("ignores money coming in and unrelated spending", () => {
    const window = { start: "2026-07-01", end: "2026-09-29" };
    expect(
      utilityMonths(
        [
          { ...row("2026-07-05", "TOKEN LISTRIK"), direction: "in" },
          row("2026-08-05", "BELANJA STOK"),
        ],
        window,
      ),
    ).toBe(0);
  });
});

describe("DSCR (PRD §4.1, minimum 1,3x)", () => {
  it("never lends more than a free cash flow of 1,3x covers", () => {
    const result = scoreDirect({
      ...evidence("warung_transfer_berputar"),
      ...ask,
      requested: 25_000_000,
    });
    expect(result.dscr).toBeGreaterThanOrEqual(DIRECT_RULES.minDscr);
    expect(result.principal).toBeLessThan(25_000_000);
  });

  it("refuses when there is no free cash flow", () => {
    const { statement, features } = evidence("warung_qris_lancar");
    const spent = {
      ...features,
      observed: {
        ...features.observed,
        weeklyOut: features.inferred.weeklyIncome.map((value) => value * 2),
      },
    };
    const result = scoreDirect({ statement, features: spent, ...ask });
    expect(result).toMatchObject({
      principal: 0,
      rejectReason: "DSCR_TOO_LOW",
    });
  });
});

describe("grades (PRD §4.2)", () => {
  it("grades a steady shop A and lends what it asks", () => {
    expect(
      scoreDirect({ ...evidence("warung_qris_lancar"), ...ask }),
    ).toMatchObject({
      grade: "A",
      principal: 5_000_000,
      rejectReason: null,
    });
  });

  it("limits the loan to the grade's share of monthly revenue", () => {
    const result = scoreDirect({
      ...evidence("pekerja_informal_bergaji"),
      ...ask,
      requested: 25_000_000,
    });
    if (result.grade !== "D") {
      const share = DIRECT_RULES.limitBps[result.grade];
      expect(result.principal).toBeLessThanOrEqual(
        Math.floor((result.monthlyRevenue * share) / 10_000),
      );
    }
  });

  it.each([
    ["another person's account", { name: "NAMA ORANG LAIN SAMA SEKALI" }],
    ["an account another borrower used", { reused: true }],
  ])("refuses %s as data anomaly", (_name, options) => {
    expect(
      scoreDirect({ ...evidence("warung_qris_lancar", options), ...ask }),
    ).toMatchObject({ grade: "D", principal: 0, rejectReason: "ANOMALY" });
  });

  it("refuses a borrower who defaulted before", () => {
    expect(
      scoreDirect({
        ...evidence("warung_qris_lancar"),
        ...ask,
        defaultedBefore: true,
      }),
    ).toMatchObject({ grade: "D", principal: 0, rejectReason: "DEFAULTED" });
  });

  it("caps circular transfers at C", () => {
    expect(
      scoreDirect({ ...evidence("warung_transfer_berputar"), ...ask }).grade,
    ).toBe("C");
  });
});
