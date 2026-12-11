import { describe, expect, it } from "vitest";
import type { BankStatement, BankTransaction } from "../evidence";
import { RuleBasedExtractor } from "../features";
import { generatePersona, type PersonaId } from "../personas";
import { scoreIcs, toIcsInput } from "./index";
import type { Grade } from "./types";

function extract(id: PersonaId) {
  const p = generatePersona(id, 1);
  return new RuleBasedExtractor().extract({
    statement: p.statement,
    ...(p.qris ? { qris: p.qris } : {}),
    ...(p.payroll ? { payroll: p.payroll } : {}),
    applicant: p.applicant,
  });
}

interface Expected {
  id: PersonaId;
  grade: Grade;
  score: number;
  limit: number;
  recommendedMonths: number;
}

// Seed 1. Score, limit and term were re-derived by hand from the extracted aggregates (the term with an independent bigint reimplementation of LoanMath).
// warung_transfer_berputar scores 90 (grade A) before the CIRCULAR_TRANSFER cap lowers it to C.
const TABLE: readonly Expected[] = [
  {
    id: "warung_qris_lancar",
    grade: "A",
    score: 98,
    limit: 15_300_000,
    recommendedMonths: 3,
  },
  {
    id: "warung_kol3_arus_kas_bagus",
    grade: "A",
    score: 98,
    limit: 15_000_000,
    recommendedMonths: 3,
  },
  {
    id: "warung_tanpa_qris",
    grade: "B",
    score: 71,
    limit: 10_400_000,
    recommendedMonths: 5,
  },
  {
    id: "warung_pinjol_tersembunyi",
    grade: "B",
    score: 75,
    limit: 10_000_000,
    recommendedMonths: 5,
  },
  {
    id: "pekerja_informal_bergaji",
    grade: "B",
    score: 68,
    limit: 3_400_000,
    recommendedMonths: 3,
  },
  {
    id: "warung_celah_10_hari",
    grade: "C",
    score: 59,
    limit: 6_100_000,
    recommendedMonths: 3,
  },
  {
    id: "warung_transfer_berputar",
    grade: "C",
    score: 90,
    limit: 6_500_000,
    recommendedMonths: 3,
  },
  {
    id: "rekening_dipakai_dua_pemohon",
    grade: "D",
    score: 98,
    limit: 0,
    recommendedMonths: 0,
  },
];

describe("persona test table (F-09)", () => {
  it("covers every persona exactly once", () => {
    expect(new Set(TABLE.map((e) => e.id)).size).toBe(TABLE.length);
    expect(TABLE).toHaveLength(8);
  });

  it.each(TABLE)(
    "$id scores $score, grade $grade, limit $limit, term $recommendedMonths",
    ({ id, grade, score, limit, recommendedMonths }) => {
      const result = scoreIcs(toIcsInput(extract(id)));
      expect({
        grade: result.grade,
        score: result.score,
        limit: result.limit,
        recommendedMonths: result.recommendedMonths,
      }).toStrictEqual({ grade, score, limit, recommendedMonths });
    },
  );

  it("pekerja_informal_bergaji is salary-dominated, so stability follows pay amounts", () => {
    expect(
      toIcsInput(extract("pekerja_informal_bergaji")).salaryShare,
    ).toBeGreaterThanOrEqual(0.5);
  });

  it("warung_pinjol_tersembunyi keeps its hidden loans as credit observations only", () => {
    const features = extract("warung_pinjol_tersembunyi");
    expect(features.creditObservations.length).toBeGreaterThan(0);
    expect(
      features.inferred.transactions.some((t) => t.category === "pinjaman"),
    ).toBe(false);
  });
});

/** Adds rows by date (stable after same-day rows) and recomputes every balanceAfter. */
function withRows(
  statement: BankStatement,
  extra: readonly BankTransaction[],
): BankStatement {
  const rows = [...statement.transactions];
  for (const add of extra) {
    let at = rows.length;
    while (at > 0 && (rows[at - 1]?.date ?? "") > add.date) at -= 1;
    rows.splice(at, 0, add);
  }
  let balance = statement.openingBalance;
  const transactions = rows.map((tx) => {
    balance += tx.direction === "in" ? tx.amount : -tx.amount;
    return { ...tx, balanceAfter: balance };
  });
  return { ...statement, transactions };
}

describe("cash deposits and withdrawals are not circular transfers", () => {
  it("three nameless deposit and withdrawal pairs change neither anomalies nor grade", () => {
    const p = generatePersona("warung_qris_lancar", 1);
    const base = new RuleBasedExtractor().extract({
      statement: p.statement,
      ...(p.qris ? { qris: p.qris } : {}),
      applicant: p.applicant,
    });
    const day = (offset: number): string => {
      const d = new Date(`${base.window.start}T00:00:00Z`);
      d.setUTCDate(d.getUTCDate() + offset);
      return d.toISOString().slice(0, 10);
    };
    const row = (
      offset: number,
      direction: "in" | "out",
      amount: number,
      description: string,
    ): BankTransaction => ({
      date: day(offset),
      amount,
      direction,
      counterpartyName: "",
      description,
      balanceAfter: 0,
    });
    const extra = [20, 45, 70].flatMap((o) => [
      row(o, "in", 1_500_000, "SETOR TUNAI 1.5jt"),
      row(o + 3, "out", 1_480_000, "TARIK TUNAI ATM 1.48jt"),
    ]);
    const statement = withRows(p.statement, extra);
    const out = new RuleBasedExtractor().extract({
      statement,
      ...(p.qris ? { qris: p.qris } : {}),
      applicant: p.applicant,
    });
    expect(out.anomalies.map((a) => a.code)).not.toContain("CIRCULAR_TRANSFER");
    expect(out.anomalies.map((a) => a.code)).toStrictEqual(
      base.anomalies.map((a) => a.code),
    );
    expect(scoreIcs(toIcsInput(out)).grade).toBe("A");
  });
});

describe("empty evidence sources do not count", () => {
  it("empty QRIS settlements still earn the SINGLE_SOURCE penalty", () => {
    const p = generatePersona("warung_tanpa_qris", 1);
    const run = (qris?: { merchantName: string; settlements: never[] }) =>
      scoreIcs(
        toIcsInput(
          new RuleBasedExtractor().extract({
            statement: p.statement,
            ...(qris ? { qris } : {}),
            applicant: p.applicant,
          }),
        ),
      );
    const without = run();
    const emptyQris = run({ merchantName: "Warung Kosong", settlements: [] });
    expect(emptyQris.reasons.map((r) => r.code)).toContain("SINGLE_SOURCE");
    expect(emptyQris.subscores.evidence).toBe(without.subscores.evidence);
  });
});

describe("salary-dominant applicant is not penalised for the application day", () => {
  /** Pay on the 25th of every month, small daily sales, supplier buys, QRIS-free. */
  function applicantOn(applicationDate: string): ReturnType<typeof scoreIcs> {
    const end = new Date(`${applicationDate}T00:00:00Z`);
    end.setUTCDate(end.getUTCDate() - 1);
    const dayStr = (d: Date): string => d.toISOString().slice(0, 10);
    const start = new Date(end);
    start.setUTCDate(start.getUTCDate() - 90);
    const rows: Omit<BankTransaction, "balanceAfter">[] = [];
    for (
      const d = new Date(start);
      d <= end;
      d.setUTCDate(d.getUTCDate() + 1)
    ) {
      const date = dayStr(d);
      rows.push({
        date,
        amount: 50_000,
        direction: "in",
        counterpartyName: `PEMBELI ${d.getUTCDate() % 6}`,
        description: "transfer masuk",
      });
      if (d.getUTCDate() === 25) {
        rows.push({
          date,
          amount: 6_000_000,
          direction: "in",
          counterpartyName: "PT MAJU BERSAMA",
          description: "gaji",
        });
      }
      if (d.getUTCDay() === 1) {
        rows.push({
          date,
          amount: 100_000,
          direction: "out",
          counterpartyName: "TOKO GROSIR MAKMUR",
          description: "belanja",
        });
      }
    }
    let balance = 5_000_000;
    const transactions = rows.map((r) => {
      balance += r.direction === "in" ? r.amount : -r.amount;
      return { ...r, balanceAfter: balance };
    });
    const features = new RuleBasedExtractor().extract({
      statement: {
        accountHolderName: "Budi Santoso",
        accountFingerprint: "fp-payday",
        accountOpenedAt: "2024-01-01",
        periodStart: dayStr(start),
        periodEnd: dayStr(end),
        openingBalance: 5_000_000,
        transactions,
      },
      payroll: {
        employerName: "PT Maju Bersama",
        slips: [{ month: dayStr(end).slice(0, 7), netSalary: 6_000_000 }],
      },
      applicant: {
        ekycName: "Budi Santoso",
        applicationDate,
        accountReusedByOtherApplicant: false,
      },
    });
    expect(features.inferred.salaryShare).toBeGreaterThan(0.5);
    return scoreIcs(toIcsInput(features));
  }

  it("scores the same grade applying on payday as in mid-month", () => {
    const onPayday = applicantOn("2026-11-25");
    const midMonth = applicantOn("2026-11-10");
    expect(onPayday.grade).toBe(midMonth.grade);
    expect(Math.abs(onPayday.score - midMonth.score)).toBeLessThanOrEqual(5);
    expect(onPayday.subscores.stability).toBeCloseTo(
      midMonth.subscores.stability,
      0,
    );
  });
});

describe("cash-heavy warung", () => {
  const specs = Array.from({ length: 91 }, (_, d) => [
    {
      date: "",
      offset: d,
      amount: 420_000,
      desc: "SETOR TUNAI",
      party: "",
    },
    {
      date: "",
      offset: d,
      amount: 180_000,
      desc: "transfer masuk",
      party: `PEMBELI ${d % 7}`,
    },
  ]).flat();

  function run() {
    const p = generatePersona("warung_tanpa_qris", 1);
    const first = new RuleBasedExtractor().extract({
      statement: p.statement,
      applicant: p.applicant,
    }).window.start;
    const day = (offset: number): string => {
      const d = new Date(`${first}T00:00:00Z`);
      d.setUTCDate(d.getUTCDate() + offset);
      return d.toISOString().slice(0, 10);
    };
    let balance = 5_000_000;
    const transactions = specs.map((s) => {
      balance += s.amount;
      return {
        date: day(s.offset),
        amount: s.amount,
        direction: "in" as const,
        counterpartyName: s.party,
        description: s.desc,
        balanceAfter: balance,
      };
    });
    const features = new RuleBasedExtractor().extract({
      statement: {
        ...p.statement,
        periodStart: first,
        openingBalance: 5_000_000,
        transactions,
      },
      applicant: p.applicant,
    });
    return { features, result: scoreIcs(toIcsInput(features)) };
  }

  it("gets a limit because deposits count at half in the base", () => {
    const { features, result } = run();
    // 70% of every day is cash: 38_220_000 deposits and 16_380_000 other credits.
    expect(features.inferred.incomeAll).toBe(54_600_000);
    expect(features.inferred.incomeConfident).toBe(16_380_000 + 19_110_000);
    // Band lower bound = (confident * 30 / 91) floored; without the 50% it would be 5_400_000.
    expect(result.confidenceBand.lower).toBe(
      Math.floor(((16_380_000 + 19_110_000) * 30) / 91),
    );
    expect(result.confidenceBand.upper).toBe(
      Math.floor((54_600_000 * 30) / 91),
    );
    expect(result.limit).toBeGreaterThanOrEqual(2_000_000);
    expect(result.recommendation).not.toBe("reject");
  });
});
