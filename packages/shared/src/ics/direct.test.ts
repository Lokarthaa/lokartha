/** Level 1 score from the PRD §4 variables a bank statement can prove. */
import { describe, expect, it } from "vitest";
import { externalCheckOf } from "../credit/external-check";
import { monthlyInstallmentUnits } from "../economics";
import { addDays, extractHistory, RuleBasedExtractor } from "../features";
import { toUnits } from "../money";
import { generatePersona, type PersonaId, sixMonthHistory } from "../personas";
import { DIRECT_RULES, qrisMonths, scoreDirect, utilityMonths } from "./direct";

function evidence(
  id: PersonaId,
  options: { name?: string; reused?: boolean } = {},
) {
  const { statement } = sixMonthHistory(generatePersona(id, 1));
  const features = extractHistory(new RuleBasedExtractor(), {
    statement,
    applicant: {
      ekycName: options.name ?? statement.accountHolderName,
      applicationDate: addDays(statement.periodEnd, 1),
      accountReusedByOtherApplicant: options.reused ?? false,
    },
  });
  return { statement, features };
}

const ask = { requested: 5_000_000, termMonths: 6, defaultedBefore: false };

describe("rules version", () => {
  it("is l1-3.0.0: monthly terms and sizing at the 12% ceiling changed the result of the same input", () => {
    expect(DIRECT_RULES.version).toBe("l1-3.0.0");
    expect(
      scoreDirect({ ...evidence("warung_qris_lancar"), ...ask }).rulesVersion,
    ).toBe("l1-3.0.0");
  });
});

describe("weights (PRD §4.1)", () => {
  it("keeps the PRD weights of the variables level 1 can measure", () => {
    // Koperasi field validation (20) needs a koperasi, which level 1 has none of.
    expect(DIRECT_RULES.weights).toEqual({
      stability: 35,
      cashflow: 25,
      utility: 10,
      external: 10,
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

describe("a lender sets the rate, so the loan is sized at the highest one", () => {
  const sum = (values: readonly number[]) => values.reduce((a, b) => a + b, 0);
  /** Free cash flow and existing debt service per month, as scoreDirect reads them. */
  function cashflow(shop: ReturnType<typeof evidence>) {
    const { features } = shop;
    const months = DIRECT_RULES.months;
    return {
      free: Math.max(
        0,
        sum(features.inferred.monthlyIncome) / months -
          sum(features.observed.weeklyOut) / months,
      ),
      debt:
        sum(
          features.creditObservations
            .filter((tx) => tx.direction === "out")
            .map((tx) => tx.amount),
        ) / months,
    };
  }
  const installmentAtMax = (principal: number, termMonths: number) =>
    Number(monthlyInstallmentUnits(toUnits(principal), 1200, termMonths)) / 100;

  it("has no rate in its result, granted or refused", () => {
    const granted = scoreDirect({ ...evidence("warung_qris_lancar"), ...ask });
    const refused = scoreDirect({
      ...evidence("warung_qris_lancar"),
      ...ask,
      defaultedBefore: true,
    });
    expect(granted.principal).toBeGreaterThan(0);
    expect("aprBps" in granted).toBe(false);
    expect("aprBps" in refused).toBe(false);
  });

  it("measures DSCR at 12% for a 12-month term", () => {
    const shop = evidence("warung_qris_lancar");
    const result = scoreDirect({ ...shop, ...ask, termMonths: 12 });
    const { free, debt } = cashflow(shop);
    expect(result.principal).toBe(5_000_000);
    expect(result.dscr).toBeCloseTo(
      free / (debt + installmentAtMax(result.principal, 12)),
      9,
    );
  });

  /** A shop whose costs leave so little free cash flow that debt service, not revenue, limits the loan. */
  function stretched(id: PersonaId) {
    const shop = evidence(id);
    return {
      ...shop,
      features: {
        ...shop.features,
        observed: {
          ...shop.features.observed,
          weeklyOut: shop.features.observed.weeklyOut.map((v) => v * 1.33),
        },
      },
    };
  }
  const lent = (shop: ReturnType<typeof stretched>, termMonths: number) =>
    scoreDirect({ ...shop, ...ask, requested: 25_000_000, termMonths });

  it("lends the largest step that still covers 1,3x at 12%", () => {
    const shop = stretched("warung_qris_lancar");
    const { free, debt } = cashflow(shop);
    const dscr = (principal: number, months: number) =>
      free / (debt + installmentAtMax(principal, months));
    for (const termMonths of [3, 12, 36]) {
      const result = lent(shop, termMonths);
      expect(result.principal).toBeGreaterThan(0);
      expect(dscr(result.principal, termMonths)).toBeGreaterThanOrEqual(
        DIRECT_RULES.minDscr,
      );
    }
    // Over 3 months debt service is what limits the loan: one more step would break 1,3x.
    const short = lent(shop, 3).principal;
    expect(short).toBeLessThan(25_000_000);
    expect(dscr(short + DIRECT_RULES.principalStep, 3)).toBeLessThan(
      DIRECT_RULES.minDscr,
    );
  });

  it("lends more over a longer term, since the monthly installment is smaller", () => {
    const shop = stretched("warung_qris_lancar");
    expect(lent(shop, 12).principal).toBeGreaterThan(lent(shop, 3).principal);
    expect(lent(shop, 36).principal).toBeGreaterThan(lent(shop, 12).principal);
  });

  it("throws RangeError for a term outside 3..36 months", () => {
    const shop = { ...evidence("warung_qris_lancar"), ...ask };
    for (const termMonths of [0, 2, 37, 6.5]) {
      expect(() => scoreDirect({ ...shop, termMonths })).toThrow(RangeError);
    }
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

describe("credit history check (PRD §4.1, 10%)", () => {
  const facility = (collectibility: 1 | 2 | 3 | 4 | 5) => ({
    lender: "Bank Contoh",
    type: "kredit modal kerja",
    outstanding: 1_000_000,
    collectibility,
    daysPastDue: collectibility === 1 ? 0 : 45,
  });
  const scored = (facilities?: ReturnType<typeof facility>[]) =>
    scoreDirect({
      ...evidence("warung_qris_lancar"),
      ...ask,
      ...(facilities ? { externalCheck: externalCheckOf({ facilities }) } : {}),
    });

  it("is left out of the weights when it was not checked", () => {
    expect(scored().subscores.external).toBeUndefined();
  });

  it("adds its 10% weight when it was", () => {
    const result = scored([facility(1)]);
    const { stability, cashflow, utility, external } = result.subscores;
    expect(external).toBe(100);
    expect(result.score).toBe(
      Math.round(
        (35 * stability + 25 * cashflow + 10 * utility + 10 * 100) / 80,
      ),
    );
  });

  it("scores a clean report with no loans in full", () => {
    expect(scored([]).subscores.external).toBe(100);
  });

  it("halves it for a loan under special mention", () => {
    expect(scored([facility(1), facility(2)]).subscores.external).toBe(50);
  });

  it.each([3, 4, 5] as const)(
    "refuses active arrears (collectibility %i)",
    (collectibility) => {
      expect(scored([facility(collectibility)])).toMatchObject({
        grade: "D",
        principal: 0,
        rejectReason: "ARREARS",
      });
    },
  );

  it("ignores a bad facility that is already paid off", () => {
    expect(
      scored([{ ...facility(5), outstanding: 0 }]).rejectReason,
    ).toBeNull();
  });
});

describe("the QRIS gate (6 months)", () => {
  const settlements = (months: number) =>
    Array.from({ length: months }, (_, i) => ({
      date: addDays("2026-05-03", (6 - months + i) * 30),
    }));
  const window = { start: "2026-05-03", end: "2026-10-31" };

  it("refuses a shop below six months, whatever its score", () => {
    const shop = { ...evidence("warung_qris_lancar"), ...ask };
    expect(scoreDirect({ ...shop, qrisMonths: 5 })).toMatchObject({
      principal: 0,
      rejectReason: "QRIS_REQUIRED",
    });
    expect(scoreDirect({ ...shop, qrisMonths: 6 }).rejectReason).toBeNull();
  });

  it("counts the months of the window with QRIS money", () => {
    expect(qrisMonths(settlements(6), window)).toBe(6);
    expect(qrisMonths(settlements(3), window)).toBe(3);
    expect(qrisMonths([{ date: "2025-01-01" }], window)).toBe(0);
  });
});
