import { describe, expect, it } from "vitest";
import type { BankStatement, BankTransaction } from "../evidence";
import type { Category } from "../features";
import { MOCK_LENDERS, RuleBasedExtractor } from "../features";
import {
  generatePersona,
  PERSONA_IDS,
  type PersonaData,
  type PersonaId,
} from "../personas";
import { scoreIcs, toIcsInput } from "./index";
import type { IcsResult } from "./types";

const SEEDS = Array.from({ length: 20 }, (_, i) => i + 1);
const extractor = new RuleBasedExtractor();

type Row = BankTransaction;

/** Rebuilds a statement from rows and recomputes every balanceAfter so balances still chain. */
function rechained(
  statement: BankStatement,
  rows: readonly Row[],
): BankStatement {
  let balance = statement.openingBalance;
  const transactions = rows.map((tx) => {
    balance += tx.direction === "in" ? tx.amount : -tx.amount;
    return { ...tx, balanceAfter: balance };
  });
  return { ...statement, transactions };
}

function features(p: PersonaData, statement: BankStatement) {
  return extractor.extract({
    statement,
    ...(p.qris ? { qris: p.qris } : {}),
    ...(p.payroll ? { payroll: p.payroll } : {}),
    applicant: p.applicant,
  });
}

function score(p: PersonaData, statement: BankStatement): IcsResult {
  return scoreIcs(toIcsInput(features(p, statement)));
}

function loanIndices(labels: readonly Category[]): number[] {
  return labels.flatMap((label, i) => (label === "pinjaman" ? [i] : []));
}

/** Ground truth (labels) and the extractor must agree on which in-window rows are loans. */
function expectExtractorSeesLoans(p: PersonaData): void {
  const loans = new Set(loanIndices(p.labels));
  const base = features(p, p.statement);
  const seen = base.creditObservations.map((t) => t.index);
  for (const i of seen) expect(loans.has(i)).toBe(true);
  const window = base.window;
  p.statement.transactions.forEach((tx, i) => {
    if (loans.has(i) && tx.date >= window.start && tx.date <= window.end) {
      expect(seen).toContain(i);
    }
  });
}

/** Statement with an extra loan row inserted by date, stable after same-day rows. */
function withAddedLoans(p: PersonaData): BankStatement {
  const lender = MOCK_LENDERS[0] ?? "PINJAM KILAT TIRUAN";
  const day = (offset: number): string => {
    const d = new Date(`${p.statement.periodStart}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + offset);
    return d.toISOString().slice(0, 10);
  };
  const extra = (
    date: string,
    direction: "in" | "out",
    amount: number,
    description: string,
  ): Row => ({
    date,
    amount,
    direction,
    counterpartyName: lender,
    description,
    balanceAfter: 0,
  });
  const additions: Row[] = [
    extra(day(70), "in", 7_500_000, "PENCAIRAN PINJAMAN"),
    extra(day(85), "out", 900_000, "ANGSURAN PINJAMAN"),
    extra(day(110), "in", 3_000_000, "PENCAIRAN PINJAMAN"),
  ];
  const rows = [...p.statement.transactions];
  for (const add of additions) {
    let at = rows.length;
    while (at > 0 && (rows[at - 1]?.date ?? "") > add.date) at -= 1;
    rows.splice(at, 0, add);
  }
  return rechained(p.statement, rows);
}

describe.each([...PERSONA_IDS])(
  "credit-data invariance (F-10): %s",
  (id: PersonaId) => {
    it.each(SEEDS)("seed %i: loan rows never change the ICS result", (seed) => {
      const p = generatePersona(id, seed);
      const base = features(p, p.statement);
      const baseline = scoreIcs(toIcsInput(base));
      const loans = loanIndices(p.labels);
      if (id === "warung_pinjol_tersembunyi") {
        expect(loans.length).toBeGreaterThan(0);
      } else {
        expect(loans).toHaveLength(0);
      }
      expectExtractorSeesLoans(p);

      // The unmodified statement already chains, so recomputing balances is a no-op.
      expect(rechained(p.statement, p.statement.transactions)).toStrictEqual(
        p.statement,
      );

      // Change the value of every loan row.
      const changedStatement = rechained(
        p.statement,
        p.statement.transactions.map((tx, i) =>
          loans.includes(i) ? { ...tx, amount: tx.amount * 3 + 12_345 } : tx,
        ),
      );
      const changed = features(p, changedStatement);

      // Remove every loan row.
      const removedStatement = rechained(
        p.statement,
        p.statement.transactions.filter((_, i) => !loans.includes(i)),
      );
      const removed = features(p, removedStatement);

      if (loans.length > 0) {
        // The mutations must really change the statement and the credit observations.
        expect(changedStatement).not.toStrictEqual(p.statement);
        expect(removedStatement).not.toStrictEqual(p.statement);
        expect(base.creditObservations.length).toBeGreaterThan(0);
        expect(changed.creditObservations).not.toStrictEqual(
          base.creditObservations,
        );
        expect(removed.creditObservations).not.toStrictEqual(
          base.creditObservations,
        );
      }
      expect(removed.creditObservations).toHaveLength(0);
      expect(scoreIcs(toIcsInput(changed))).toStrictEqual(baseline);
      expect(scoreIcs(toIcsInput(removed))).toStrictEqual(baseline);

      // Add new loan rows from a mock lender; the extractor must file them as credit data.
      const addedStatement = withAddedLoans(p);
      expect(addedStatement.transactions).toHaveLength(
        p.statement.transactions.length + 3,
      );
      const added = features(p, addedStatement);
      expect(added.creditObservations).toHaveLength(
        base.creditObservations.length + 3,
      );
      expect(scoreIcs(toIcsInput(added))).toStrictEqual(baseline);
    });

    it.each(SEEDS)(
      "seed %i: iDeb data never changes the ICS result",
      (seed) => {
        const p = generatePersona(id, seed);
        const baseline = score(p, p.statement);
        const variants: PersonaData["ideb"][] = [
          { facilities: [] },
          {
            facilities: [
              {
                lender: "PINJAM KILAT TIRUAN",
                type: "pinjaman online",
                outstanding: 90_000_000,
                collectibility: 5,
                daysPastDue: 400,
              },
            ],
          },
          {
            facilities: p.ideb.facilities.map((f) => ({
              ...f,
              collectibility: 1 as const,
              daysPastDue: 0,
              outstanding: f.outstanding * 2,
            })),
          },
        ];
        for (const ideb of variants) {
          const mutated: PersonaData = { ...p, ideb };
          expect(score(mutated, mutated.statement)).toStrictEqual(baseline);
        }
      },
    );
  },
);
