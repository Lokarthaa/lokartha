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
  termWeeks: number;
}

// Seed 1. Score, limit and term were re-derived by hand from the extracted aggregates.
// warung_transfer_berputar scores 90 (grade A) before the CIRCULAR_TRANSFER cap lowers it to C.
const TABLE: readonly Expected[] = [
  {
    id: "warung_qris_lancar",
    grade: "A",
    score: 98,
    limit: 15_300_000,
    termWeeks: 12,
  },
  {
    id: "warung_kol3_arus_kas_bagus",
    grade: "A",
    score: 98,
    limit: 14_700_000,
    termWeeks: 12,
  },
  {
    id: "warung_tanpa_qris",
    grade: "B",
    score: 71,
    limit: 6_000_000,
    termWeeks: 12,
  },
  {
    id: "warung_pinjol_tersembunyi",
    grade: "B",
    score: 75,
    limit: 6_200_000,
    termWeeks: 12,
  },
  {
    id: "pekerja_informal_bergaji",
    grade: "B",
    score: 73,
    limit: 3_400_000,
    termWeeks: 5,
  },
  {
    id: "warung_celah_10_hari",
    grade: "C",
    score: 59,
    limit: 6_100_000,
    termWeeks: 12,
  },
  {
    id: "warung_transfer_berputar",
    grade: "C",
    score: 90,
    limit: 6_500_000,
    termWeeks: 9,
  },
  {
    id: "rekening_dipakai_dua_pemohon",
    grade: "D",
    score: 98,
    limit: 0,
    termWeeks: 0,
  },
];

describe("persona test table (F-09)", () => {
  it("covers every persona exactly once", () => {
    expect(new Set(TABLE.map((e) => e.id)).size).toBe(TABLE.length);
    expect(TABLE).toHaveLength(8);
  });

  it.each(TABLE)(
    "$id scores $score, grade $grade, limit $limit, term $termWeeks",
    ({ id, grade, score, limit, termWeeks }) => {
      const result = scoreIcs(toIcsInput(extract(id)));
      expect({
        grade: result.grade,
        score: result.score,
        limit: result.limit,
        termWeeks: result.termWeeks,
      }).toStrictEqual({ grade, score, limit, termWeeks });
    },
  );

  it("pekerja_informal_bergaji is salary-dominated so stability uses monthly CV", () => {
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
