import { describe, expect, it } from "vitest";
import { IdebReport } from "../credit/ideb";
import {
  ApplicantContext,
  BankStatement,
  PayrollSlips,
  QrisSettlements,
} from "../evidence";
import {
  addDays,
  categorize,
  dayNumber,
  MOCK_LENDERS,
  namesMatch,
  RuleBasedExtractor,
  windowOf,
} from "../features";
import { generatePersona, PERSONA_IDS } from "./index";

const APPLICATION_DATE = "2026-11-01";

describe("PERSONA_IDS", () => {
  it("lists the eight personas", () => {
    expect([...PERSONA_IDS].sort()).toEqual(
      [
        "pekerja_informal_bergaji",
        "rekening_dipakai_dua_pemohon",
        "warung_celah_10_hari",
        "warung_kol3_arus_kas_bagus",
        "warung_pinjol_tersembunyi",
        "warung_qris_lancar",
        "warung_tanpa_qris",
        "warung_transfer_berputar",
      ].sort(),
    );
  });
});

describe.each([...PERSONA_IDS])("generatePersona(%s)", (id) => {
  it("is deterministic for a given seed", () => {
    expect(generatePersona(id, 1)).toEqual(generatePersona(id, 1));
    expect(generatePersona(id, 5)).toEqual(generatePersona(id, 5));
  });

  it("differs across seeds", () => {
    expect(generatePersona(id, 1).statement.transactions).not.toEqual(
      generatePersona(id, 2).statement.transactions,
    );
  });

  it("defaults to seed 1", () => {
    expect(generatePersona(id)).toEqual(generatePersona(id, 1));
  });

  it("passes every evidence and credit schema", () => {
    const p = generatePersona(id);
    expect(p.id).toBe(id);
    expect(p.seed).toBe(1);
    BankStatement.parse(p.statement);
    ApplicantContext.parse(p.applicant);
    IdebReport.parse(p.ideb);
    if (p.qris) QrisSettlements.parse(p.qris);
    if (p.payroll) PayrollSlips.parse(p.payroll);
    expect(p.applicant.applicationDate).toBe(APPLICATION_DATE);
  });

  it("has one label per transaction", () => {
    const p = generatePersona(id);
    expect(p.statement.transactions.length).toBeGreaterThan(100);
    expect(p.labels).toHaveLength(p.statement.transactions.length);
  });

  it("covers 120 days before the application date with chained balances", () => {
    const { statement } = generatePersona(id);
    expect(statement.periodStart).toBe(addDays(APPLICATION_DATE, -120));
    expect(statement.periodEnd).toBe(addDays(APPLICATION_DATE, -1));
    let balance = statement.openingBalance;
    let previousDate = statement.periodStart;
    for (const tx of statement.transactions) {
      balance += tx.direction === "in" ? tx.amount : -tx.amount;
      expect(tx.balanceAfter).toBe(balance);
      expect(tx.balanceAfter).toBeGreaterThanOrEqual(0);
      expect(tx.date >= previousDate).toBe(true);
      expect(tx.date >= statement.periodStart).toBe(true);
      expect(tx.date <= statement.periodEnd).toBe(true);
      previousDate = tx.date;
    }
  });

  it("has an eKYC name that matches the account holder", () => {
    const p = generatePersona(id);
    expect(
      namesMatch(p.statement.accountHolderName, p.applicant.ekycName),
    ).toBe(true);
  });

  it("labels every loan transaction as pinjaman and every lender from the mock list", () => {
    const p = generatePersona(id);
    p.statement.transactions.forEach((tx, i) => {
      if (p.labels[i] === "pinjaman") {
        expect(MOCK_LENDERS).toContain(tx.counterpartyName);
        const result = categorize(tx, {
          holderName: p.statement.accountHolderName,
          ...(p.payroll ? { employerName: p.payroll.employerName } : {}),
        });
        expect(result.category).toBe("pinjaman");
      }
    });
  });
});

describe("persona traits", () => {
  it("warung_kol3_arus_kas_bagus has a collectibility 3 facility", () => {
    const { ideb } = generatePersona("warung_kol3_arus_kas_bagus");
    expect(ideb.facilities.some((f) => f.collectibility === 3)).toBe(true);
  });

  it("warung_qris_lancar has no troubled facility", () => {
    const { ideb } = generatePersona("warung_qris_lancar");
    expect(ideb.facilities.every((f) => f.collectibility === 1)).toBe(true);
  });

  it("rekening_dipakai_dua_pemohon flags the reused account", () => {
    const p = generatePersona("rekening_dipakai_dua_pemohon");
    expect(p.applicant.accountReusedByOtherApplicant).toBe(true);
    for (const id of PERSONA_IDS) {
      if (id === "rekening_dipakai_dua_pemohon") continue;
      expect(generatePersona(id).applicant.accountReusedByOtherApplicant).toBe(
        false,
      );
    }
  });

  it("only warung_tanpa_qris, pekerja and the reused account vary QRIS and payroll as designed", () => {
    expect(generatePersona("warung_tanpa_qris").qris).toBeUndefined();
    expect(generatePersona("warung_qris_lancar").qris).toBeDefined();
    expect(generatePersona("pekerja_informal_bergaji").payroll).toBeDefined();
    expect(generatePersona("warung_qris_lancar").payroll).toBeUndefined();
  });

  it("warung_qris_lancar settlements reconcile with the QRIS credits", () => {
    const p = generatePersona("warung_qris_lancar");
    const credited = p.statement.transactions
      .filter((_, i) => p.labels[i] === "penjualan")
      .filter((tx) => tx.counterpartyName === "QRIS SETTLEMENT")
      .reduce((sum, tx) => sum + tx.amount, 0);
    const settled = (p.qris?.settlements ?? []).reduce(
      (sum, s) => sum + s.netAmount,
      0,
    );
    expect(settled).toBe(credited);
  });

  it("warung_pinjol_tersembunyi pays a mock lender weekly with a neutral description", () => {
    const p = generatePersona("warung_pinjol_tersembunyi");
    const loans = p.statement.transactions.filter(
      (_, i) => p.labels[i] === "pinjaman",
    );
    const installments = loans.filter((tx) => tx.direction === "out");
    const disbursements = loans.filter((tx) => tx.direction === "in");
    expect(disbursements).toHaveLength(1);
    expect(installments.length).toBeGreaterThanOrEqual(6);
    for (const tx of loans) {
      expect(tx.description).toBe("TRANSFER");
    }
    for (let i = 1; i < installments.length; i++) {
      const prev = installments[i - 1];
      const cur = installments[i];
      expect(
        dayNumber(cur?.date ?? "1970-01-01") -
          dayNumber(prev?.date ?? "1970-01-01"),
      ).toBe(7);
    }
    expect(p.ideb.facilities).toHaveLength(0);
  });

  it("warung_celah_10_hari has a silence of at least 10 days inside the window", () => {
    const p = generatePersona("warung_celah_10_hari");
    const window = windowOf(p.applicant.applicationDate);
    const active = new Set(p.statement.transactions.map((tx) => tx.date));
    let longest = 0;
    let run = 0;
    for (let d = dayNumber(window.start); d <= dayNumber(window.end); d += 1) {
      const date = addDays("1970-01-01", d);
      run = active.has(date) ? 0 : run + 1;
      longest = Math.max(longest, run);
    }
    expect(longest).toBeGreaterThanOrEqual(10);
  });

  it("warung_transfer_berputar has paired round trips with one counterparty", () => {
    const p = generatePersona("warung_transfer_berputar");
    const big = p.statement.transactions.filter(
      (tx, i) => tx.amount >= 1_000_000 && p.labels[i] === "lainnya",
    );
    const parties = new Set(big.map((tx) => tx.counterpartyName));
    expect(parties.size).toBe(1);
    const ins = big.filter((tx) => tx.direction === "in");
    const outs = big.filter((tx) => tx.direction === "out");
    expect(ins.length).toBeGreaterThanOrEqual(2);
    expect(outs).toHaveLength(ins.length);
  });
});

describe("persona anomalies seen by the extractor", () => {
  const expected: Record<string, string[]> = {
    warung_celah_10_hari: ["PERIOD_GAP"],
    warung_transfer_berputar: ["CIRCULAR_TRANSFER", "PRE_APPLICATION_SPIKE"],
    rekening_dipakai_dua_pemohon: ["ACCOUNT_REUSED"],
  };

  it.each([...PERSONA_IDS])("%s raises only its designed anomalies", (id) => {
    for (const seed of [1, 2, 3]) {
      const p = generatePersona(id, seed);
      const out = new RuleBasedExtractor().extract({
        statement: p.statement,
        ...(p.qris ? { qris: p.qris } : {}),
        ...(p.payroll ? { payroll: p.payroll } : {}),
        applicant: p.applicant,
      });
      expect(out.anomalies.map((a) => a.code).sort()).toEqual(
        expected[id] ?? [],
      );
    }
  });

  it("warung_tanpa_qris keeps incoming confidence above the low-confidence line", () => {
    const p = generatePersona("warung_tanpa_qris");
    const out = new RuleBasedExtractor().extract({
      statement: p.statement,
      applicant: p.applicant,
    });
    expect(out.inferred.avgIncomingConfidence).toBeGreaterThan(0.8);
  });
});
