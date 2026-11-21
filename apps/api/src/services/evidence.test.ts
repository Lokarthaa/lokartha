import {
  type BankStatement,
  generatePersona,
  PERSONA_APPLICATION_DATE,
  type QrisSettlements,
} from "@lokartha/shared";
import { describe, expect, it } from "vitest";
import { statementOfMonth } from "../test/proofs";
import {
  assembleBankStatement,
  assembleQris,
  newestPayroll,
  type VerifiedBankPayload,
} from "./evidence";

const lancar = generatePersona("warung_qris_lancar");
const FULL = lancar.statement;
const QRIS = lancar.qris as QrisSettlements;
const APPLIED = PERSONA_APPLICATION_DATE;

const monthly = (
  month: string,
  statement: BankStatement = FULL,
  timestampS = 1_000,
): VerifiedBankPayload => ({
  month,
  timestampS,
  data: statementOfMonth(statement, month),
});
const full = (
  data: BankStatement,
  timestampS: number,
): VerifiedBankPayload => ({
  month: null,
  timestampS,
  data,
});

const THREE = ["2026-08", "2026-09", "2026-10"];

describe("assembleBankStatement", () => {
  it("merges three consecutive months into the full statement of those months", () => {
    const merged = assembleBankStatement(
      THREE.map((m) => monthly(m)),
      APPLIED,
    );
    expect(merged).toEqual({
      ...FULL,
      periodStart: "2026-08-01",
      periodEnd: "2026-10-31",
      openingBalance: statementOfMonth(FULL, "2026-08").openingBalance,
      transactions: FULL.transactions.filter((t) => t.date >= "2026-08-01"),
    });
  });

  it("does not depend on the order the proofs arrive in", () => {
    const shuffled = [
      monthly("2026-10"),
      monthly("2026-08"),
      monthly("2026-09"),
    ];
    expect(assembleBankStatement(shuffled, APPLIED)).toEqual(
      assembleBankStatement(
        THREE.map((m) => monthly(m)),
        APPLIED,
      ),
    );
  });

  it("uses the newest proof of a month when it was submitted twice", () => {
    const older = monthly("2026-09", FULL, 10);
    const newer = monthly("2026-09", FULL, 20);
    const merged = assembleBankStatement(
      [monthly("2026-08"), older, newer, monthly("2026-10")],
      APPLIED,
    );
    expect(merged).not.toBe("INCOMPLETE");
  });

  it("prefers the newest full-period proof over monthly proofs", () => {
    const older = full({ ...FULL, accountHolderName: "OLD" }, 10);
    const newer = full({ ...FULL, accountHolderName: "NEW" }, 20);
    expect(
      assembleBankStatement(
        [older, newer, ...THREE.map((m) => monthly(m))],
        APPLIED,
      ),
    ).toEqual({ ...FULL, accountHolderName: "NEW" });
  });

  it("chains the balance across a month with no transactions", () => {
    const quiet: BankStatement = {
      ...FULL,
      periodStart: "2026-09-01",
      periodEnd: "2026-09-30",
      openingBalance: statementOfMonth(FULL, "2026-09").openingBalance,
      transactions: [],
    };
    const october = statementOfMonth(FULL, "2026-10");
    const afterQuiet: BankStatement = {
      ...october,
      openingBalance: quiet.openingBalance,
    };
    const merged = assembleBankStatement(
      [
        monthly("2026-08"),
        { month: "2026-09", timestampS: 1, data: quiet },
        { month: "2026-10", timestampS: 1, data: afterQuiet },
      ],
      APPLIED,
    );
    expect(merged).not.toBe("INCOMPLETE");
  });

  it.each([
    ["a missing middle month", [monthly("2026-08"), monthly("2026-10")]],
    ["a single month", [monthly("2026-10")]],
    ["two of the three months", [monthly("2026-09"), monthly("2026-10")]],
    ["no proofs", []],
  ])("is INCOMPLETE for %s", (_name, proofs) => {
    expect(assembleBankStatement(proofs, APPLIED)).toBe("INCOMPLETE");
  });

  it("is INCOMPLETE when the account fingerprint differs", () => {
    const other = monthly("2026-09");
    other.data = { ...other.data, accountFingerprint: "fp-other" };
    expect(
      assembleBankStatement(
        [monthly("2026-08"), other, monthly("2026-10")],
        APPLIED,
      ),
    ).toBe("INCOMPLETE");
  });

  it("is INCOMPLETE when the balance chain breaks", () => {
    const broken = monthly("2026-09");
    broken.data = {
      ...broken.data,
      openingBalance: broken.data.openingBalance + 1,
    };
    expect(
      assembleBankStatement(
        [monthly("2026-08"), broken, monthly("2026-10")],
        APPLIED,
      ),
    ).toBe("INCOMPLETE");
  });

  it("is INCOMPLETE when a monthly statement does not cover its whole month", () => {
    const short = monthly("2026-09");
    short.data = { ...short.data, periodEnd: "2026-09-20" };
    expect(
      assembleBankStatement(
        [monthly("2026-08"), short, monthly("2026-10")],
        APPLIED,
      ),
    ).toBe("INCOMPLETE");
  });

  it("is INCOMPLETE when the months are not the three before the application month", () => {
    const old = ["2026-05", "2026-06", "2026-07"].map((m) => monthly(m));
    expect(assembleBankStatement(old, APPLIED)).toBe("INCOMPLETE");
    // Aug-Oct are the three months before November, not before December.
    expect(
      assembleBankStatement(
        THREE.map((m) => monthly(m)),
        "2026-12-01",
      ),
    ).toBe("INCOMPLETE");
  });

  it("accepts the three prior months of an application dated at a month end", () => {
    const months = ["2026-09", "2026-10", "2026-11"].map((m) => monthly(m));
    expect(assembleBankStatement(months, "2026-12-31")).not.toBe("INCOMPLETE");
    expect(
      assembleBankStatement(
        THREE.map((m) => monthly(m)),
        "2026-11-30",
      ),
    ).not.toBe("INCOMPLETE");
  });

  it("accepts February to April for a May application in a non-leap year", () => {
    const months = ["2027-02", "2027-03", "2027-04"].map((m) => monthly(m));
    expect(assembleBankStatement(months, "2027-05-15")).not.toBe("INCOMPLETE");
  });
});

const qrisMonth = (
  month: string,
  timestampS = 1_000,
): { month: string; timestampS: number; data: QrisSettlements } => ({
  month,
  timestampS,
  data: {
    ...QRIS,
    settlements: QRIS.settlements.filter((s) => s.date.startsWith(`${month}-`)),
  },
});

describe("assembleQris", () => {
  it("is undefined without any QRIS proof", () => {
    expect(assembleQris([], APPLIED)).toBeUndefined();
  });

  it("merges three consecutive months", () => {
    const merged = assembleQris(
      THREE.map((m) => qrisMonth(m)),
      APPLIED,
    );
    expect(merged).toEqual({
      ...QRIS,
      settlements: QRIS.settlements.filter((s) => s.date >= "2026-08-01"),
    });
  });

  it("returns the newest full-period proof", () => {
    const newer = { ...QRIS, merchantName: "NEWER" };
    expect(
      assembleQris(
        [
          { month: null, timestampS: 1, data: QRIS },
          { month: null, timestampS: 2, data: newer },
        ],
        APPLIED,
      ),
    ).toEqual(newer);
  });

  it.each([
    ["a missing month", ["2026-08", "2026-10"]],
    ["one month", ["2026-10"]],
  ])("is INCOMPLETE for %s", (_name, months) => {
    expect(
      assembleQris(
        months.map((m) => qrisMonth(m)),
        APPLIED,
      ),
    ).toBe("INCOMPLETE");
  });

  it("is INCOMPLETE when a month holds settlements of another month", () => {
    const stray = qrisMonth("2026-09");
    stray.data = { ...stray.data, settlements: QRIS.settlements };
    expect(
      assembleQris(
        [qrisMonth("2026-08"), stray, qrisMonth("2026-10")],
        APPLIED,
      ),
    ).toBe("INCOMPLETE");
  });

  it("is INCOMPLETE when the months are not the three prior months", () => {
    expect(
      assembleQris(
        ["2026-05", "2026-06", "2026-07"].map((m) => qrisMonth(m)),
        APPLIED,
      ),
    ).toBe("INCOMPLETE");
  });

  it("is INCOMPLETE when the months carry different merchants", () => {
    const other = qrisMonth("2026-09");
    other.data = { ...other.data, merchantName: "WARUNG LAIN" };
    expect(
      assembleQris(
        [qrisMonth("2026-08"), other, qrisMonth("2026-10")],
        APPLIED,
      ),
    ).toBe("INCOMPLETE");
  });
});

describe("newestPayroll", () => {
  const payroll = generatePersona("pekerja_informal_bergaji").payroll;
  it("is undefined without payroll proofs", () => {
    expect(newestPayroll([])).toBeUndefined();
  });
  it("picks the newest proof", () => {
    if (!payroll) throw new Error("persona has no payroll");
    const newer = { ...payroll, employerName: "NEWER" };
    expect(
      newestPayroll([
        { month: null, timestampS: 5, data: newer },
        { month: null, timestampS: 1, data: payroll },
      ]),
    ).toEqual(newer);
  });
});
