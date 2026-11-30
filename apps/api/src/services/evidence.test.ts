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
  type VerifiedPayrollPayload,
  type VerifiedQrisPayload,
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
  claimIdentifier: `claim-${month}-${timestampS}`,
  verifierKind: 0,
  data: statementOfMonth(statement, month),
});
const full = (
  data: BankStatement,
  timestampS: number,
): VerifiedBankPayload => ({
  month: null,
  timestampS,
  claimIdentifier: `claim-full-${timestampS}`,
  verifierKind: 0,
  data,
});

/** The assembled data of `assembleBankStatement`, or its INCOMPLETE. */
const bankData = (
  proofs: VerifiedBankPayload[],
  date: string,
): BankStatement | "INCOMPLETE" => {
  const result = assembleBankStatement(proofs, date);
  return result === "INCOMPLETE" ? result : result.data;
};
const qrisData = (
  proofs: VerifiedQrisPayload[],
  date: string,
): QrisSettlements | "INCOMPLETE" | undefined => {
  const result = assembleQris(proofs, date);
  return result === undefined || result === "INCOMPLETE" ? result : result.data;
};
const payrollData = (proofs: VerifiedPayrollPayload[]) =>
  newestPayroll(proofs)?.data;

const THREE = ["2026-08", "2026-09", "2026-10"];

describe("assembleBankStatement", () => {
  it("merges three consecutive months into the full statement of those months", () => {
    const merged = bankData(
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
    expect(bankData(shuffled, APPLIED)).toEqual(
      bankData(
        THREE.map((m) => monthly(m)),
        APPLIED,
      ),
    );
  });

  it("uses the newest proof of a month when it was submitted twice", () => {
    const older = monthly("2026-09", FULL, 10);
    const newer = monthly("2026-09", FULL, 20);
    const merged = bankData(
      [monthly("2026-08"), older, newer, monthly("2026-10")],
      APPLIED,
    );
    expect(merged).not.toBe("INCOMPLETE");
  });

  it("prefers the newest full-period proof over monthly proofs", () => {
    const older = full({ ...FULL, accountHolderName: "OLD" }, 10);
    const newer = full({ ...FULL, accountHolderName: "NEW" }, 20);
    expect(
      bankData([older, newer, ...THREE.map((m) => monthly(m))], APPLIED),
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
    const merged = bankData(
      [
        monthly("2026-08"),
        {
          month: "2026-09",
          timestampS: 1,
          claimIdentifier: "c1quiet",
          verifierKind: 0,
          data: quiet,
        },
        {
          month: "2026-10",
          timestampS: 1,
          claimIdentifier: "c1afterQuiet",
          verifierKind: 0,
          data: afterQuiet,
        },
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
    expect(bankData(proofs, APPLIED)).toBe("INCOMPLETE");
  });

  it("is INCOMPLETE when the account fingerprint differs", () => {
    const other = monthly("2026-09");
    other.data = { ...other.data, accountFingerprint: "fp-other" };
    expect(
      bankData([monthly("2026-08"), other, monthly("2026-10")], APPLIED),
    ).toBe("INCOMPLETE");
  });

  it("is INCOMPLETE when the balance chain breaks", () => {
    const broken = monthly("2026-09");
    broken.data = {
      ...broken.data,
      openingBalance: broken.data.openingBalance + 1,
    };
    expect(
      bankData([monthly("2026-08"), broken, monthly("2026-10")], APPLIED),
    ).toBe("INCOMPLETE");
  });

  it("is INCOMPLETE when a monthly statement does not cover its whole month", () => {
    const short = monthly("2026-09");
    short.data = { ...short.data, periodEnd: "2026-09-20" };
    expect(
      bankData([monthly("2026-08"), short, monthly("2026-10")], APPLIED),
    ).toBe("INCOMPLETE");
  });

  it("is INCOMPLETE when the months do not end the month before the application month", () => {
    const old = ["2026-05", "2026-06", "2026-07"].map((m) => monthly(m));
    expect(bankData(old, APPLIED)).toBe("INCOMPLETE");
    // Aug-Oct are the three months before November, not before December.
    expect(
      bankData(
        THREE.map((m) => monthly(m)),
        "2026-12-01",
      ),
    ).toBe("INCOMPLETE");
  });

  it("accepts the three prior months of an application dated at a month end", () => {
    const months = ["2026-09", "2026-10", "2026-11"].map((m) => monthly(m));
    expect(bankData(months, "2026-12-31")).not.toBe("INCOMPLETE");
    expect(
      bankData(
        THREE.map((m) => monthly(m)),
        "2026-11-30",
      ),
    ).not.toBe("INCOMPLETE");
  });

  it("is INCOMPLETE for February to April before a May application in a non-leap year: 89 days", () => {
    const months = ["2027-02", "2027-03", "2027-04"].map((m) => monthly(m));
    expect(bankData(months, "2027-05-15")).toBe("INCOMPLETE");
  });

  it("accepts January to April for that May application", () => {
    const months = ["2027-01", "2027-02", "2027-03", "2027-04"].map((m) =>
      monthly(m),
    );
    expect(bankData(months, "2027-05-15")).not.toBe("INCOMPLETE");
  });

  it("needs November for a March application: December to February is 90 days", () => {
    const winter = ["2025-12", "2026-01", "2026-02"].map((m) => monthly(m));
    expect(bankData(winter, "2026-03-10")).toBe("INCOMPLETE");
    const withNovember = ["2025-11", "2025-12", "2026-01", "2026-02"].map((m) =>
      monthly(m),
    );
    const merged = bankData(withNovember, "2026-03-10");
    expect(merged).toMatchObject({
      periodStart: "2025-11-01",
      periodEnd: "2026-02-28",
    });
  });

  it("accepts September to November for a December application: exactly 91 days", () => {
    const months = ["2026-09", "2026-10", "2026-11"].map((m) => monthly(m));
    expect(bankData(months, "2026-12-01")).not.toBe("INCOMPLETE");
  });

  it("is INCOMPLETE when four months skip one, or do not end the month before", () => {
    const skipping = ["2026-07", "2026-08", "2026-10"].map((m) => monthly(m));
    expect(bankData(skipping, APPLIED)).toBe("INCOMPLETE");
    const early = ["2026-06", "2026-07", "2026-08", "2026-09"].map((m) =>
      monthly(m),
    );
    expect(bankData(early, APPLIED)).toBe("INCOMPLETE");
  });

  it("merges four consecutive months", () => {
    const months = ["2026-07", "2026-08", "2026-09", "2026-10"].map((m) =>
      monthly(m),
    );
    expect(bankData(months, APPLIED)).toMatchObject({
      periodStart: "2026-07-01",
      periodEnd: "2026-10-31",
    });
  });
});

const qrisMonth = (month: string, timestampS = 1_000): VerifiedQrisPayload => ({
  month,
  timestampS,
  claimIdentifier: `claim-qris-${month}-${timestampS}`,
  verifierKind: 0,
  data: {
    ...QRIS,
    settlements: QRIS.settlements.filter((s) => s.date.startsWith(`${month}-`)),
  },
});

describe("assembleQris", () => {
  it("is undefined without any QRIS proof", () => {
    expect(qrisData([], APPLIED)).toBeUndefined();
  });

  it("merges three consecutive months", () => {
    const merged = qrisData(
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
      qrisData(
        [
          {
            month: null,
            timestampS: 1,
            claimIdentifier: "c1QRIS",
            verifierKind: 0,
            data: QRIS,
          },
          {
            month: null,
            timestampS: 2,
            claimIdentifier: "c2newer",
            verifierKind: 0,
            data: newer,
          },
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
      qrisData(
        months.map((m) => qrisMonth(m)),
        APPLIED,
      ),
    ).toBe("INCOMPLETE");
  });

  it("is INCOMPLETE when a month holds settlements of another month", () => {
    const stray = qrisMonth("2026-09");
    stray.data = { ...stray.data, settlements: QRIS.settlements };
    expect(
      qrisData([qrisMonth("2026-08"), stray, qrisMonth("2026-10")], APPLIED),
    ).toBe("INCOMPLETE");
  });

  it("is INCOMPLETE for QRIS months spanning under 91 days", () => {
    expect(
      qrisData(
        ["2027-02", "2027-03", "2027-04"].map((m) => qrisMonth(m)),
        "2027-05-15",
      ),
    ).toBe("INCOMPLETE");
    expect(
      qrisData(
        ["2027-01", "2027-02", "2027-03", "2027-04"].map((m) => qrisMonth(m)),
        "2027-05-15",
      ),
    ).not.toBe("INCOMPLETE");
  });

  it("is INCOMPLETE when the months are not the prior months", () => {
    expect(
      qrisData(
        ["2026-05", "2026-06", "2026-07"].map((m) => qrisMonth(m)),
        APPLIED,
      ),
    ).toBe("INCOMPLETE");
  });

  it("is INCOMPLETE when the months carry different merchants", () => {
    const other = qrisMonth("2026-09");
    other.data = { ...other.data, merchantName: "WARUNG LAIN" };
    expect(
      qrisData([qrisMonth("2026-08"), other, qrisMonth("2026-10")], APPLIED),
    ).toBe("INCOMPLETE");
  });
});

describe("newestPayroll", () => {
  const payroll = generatePersona("pekerja_informal_bergaji").payroll;
  it("is undefined without payroll proofs", () => {
    expect(payrollData([])).toBeUndefined();
  });
  it("picks the newest proof", () => {
    if (!payroll) throw new Error("persona has no payroll");
    const newer = { ...payroll, employerName: "NEWER" };
    expect(
      payrollData([
        {
          month: null,
          timestampS: 5,
          claimIdentifier: "c5newer",
          verifierKind: 0,
          data: newer,
        },
        {
          month: null,
          timestampS: 1,
          claimIdentifier: "c1payroll",
          verifierKind: 0,
          data: payroll,
        },
      ]),
    ).toEqual(newer);
  });
});

describe("the proofs an assembly reports as used", () => {
  it("is the newest full-period proof alone", () => {
    const old = full(FULL, 1);
    const newer = full(FULL, 2);
    const result = assembleBankStatement(
      [old, newer, monthly("2026-10")],
      APPLIED,
    );
    if (result === "INCOMPLETE") throw new Error("incomplete");
    expect(result.used).toEqual([newer]);
  });

  it("is the newest proof of each month of a merge, oldest month first", () => {
    const stale = monthly("2026-09", FULL, 1);
    const fresh = monthly("2026-09", FULL, 2);
    const months = [monthly("2026-08"), stale, fresh, monthly("2026-10")];
    const result = assembleBankStatement(months, APPLIED);
    if (result === "INCOMPLETE") throw new Error("incomplete");
    expect(result.used.map((p) => p.claimIdentifier)).toEqual([
      "claim-2026-08-1000",
      fresh.claimIdentifier,
      "claim-2026-10-1000",
    ]);
  });

  it("is the newest payroll proof", () => {
    const payroll = generatePersona("pekerja_informal_bergaji").payroll;
    if (!payroll) throw new Error("persona has no payroll");
    const older = {
      month: null,
      timestampS: 1,
      claimIdentifier: "p1",
      verifierKind: 0 as const,
      data: payroll,
    };
    const newer = {
      month: null,
      timestampS: 2,
      claimIdentifier: "p2",
      verifierKind: 0 as const,
      data: payroll,
    };
    expect(newestPayroll([older, newer])?.used).toEqual([newer]);
  });
});
