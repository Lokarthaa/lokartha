import type { BankStatement, BankTransaction } from "../evidence";
import {
  type AnomalyCode,
  addDays,
  type Category,
  type ExtractorInput,
  windowOf,
} from "../features";
import {
  generatePersona,
  PERSONA_IDS,
  type PersonaData,
  type PersonaId,
} from "../personas";

export interface EvalCase {
  name: string;
  input: ExtractorInput;
  /** Ground truth category of each statement transaction, set by hand. */
  labels: Category[];
  expectedAnomalies: AnomalyCode[];
}

const PERSONA_SEEDS: readonly number[] = [1, 2, 3];

/** Anomalies each persona is designed to raise (same sets as the persona tests). */
const PERSONA_ANOMALIES: Record<PersonaId, AnomalyCode[]> = {
  warung_qris_lancar: [],
  warung_kol3_arus_kas_bagus: [],
  warung_tanpa_qris: [],
  warung_pinjol_tersembunyi: [],
  pekerja_informal_bergaji: [],
  warung_celah_10_hari: ["PERIOD_GAP"],
  warung_transfer_berputar: ["CIRCULAR_TRANSFER", "PRE_APPLICATION_SPIKE"],
  rekening_dipakai_dua_pemohon: ["ACCOUNT_REUSED"],
};

/** A hand-written statement row; the balance is chained by `withExtraRows`. */
interface ExtraRow {
  /** Days after the start of the 91-day window. */
  day: number;
  amount: number;
  direction: "in" | "out";
  counterpartyName: string;
  description: string;
  label: Category;
}

function inputOf(p: PersonaData, statement: BankStatement): ExtractorInput {
  return {
    statement,
    ...(p.qris ? { qris: p.qris } : {}),
    ...(p.payroll ? { payroll: p.payroll } : {}),
    applicant: p.applicant,
  };
}

/**
 * Merges hand-written rows into a persona statement by date (existing rows
 * first on a tie), then re-chains every balance. The opening balance is lifted
 * just enough to keep the balance from going negative.
 */
function withExtraRows(
  base: PersonaData,
  extras: readonly ExtraRow[],
): { statement: BankStatement; labels: Category[] } {
  const windowStart = windowOf(base.applicant.applicationDate).start;
  type Entry = { tx: BankTransaction; label: Category };
  const entries: Entry[] = [
    ...base.statement.transactions.map((tx, i) => ({
      tx,
      label: base.labels[i] ?? "lainnya",
    })),
    ...extras.map((e) => ({
      tx: {
        date: addDays(windowStart, e.day),
        amount: e.amount,
        direction: e.direction,
        counterpartyName: e.counterpartyName,
        description: e.description,
        balanceAfter: 0,
      },
      label: e.label,
    })),
  ];
  // Array.sort is stable: base rows precede extras on the same date.
  entries.sort((a, b) =>
    a.tx.date < b.tx.date ? -1 : a.tx.date > b.tx.date ? 1 : 0,
  );

  let running = 0;
  let lowest = 0;
  for (const { tx } of entries) {
    running += tx.direction === "in" ? tx.amount : -tx.amount;
    lowest = Math.min(lowest, base.statement.openingBalance + running);
  }
  const openingBalance = base.statement.openingBalance + Math.max(0, -lowest);

  let balance = openingBalance;
  const transactions = entries.map(({ tx }) => {
    balance += tx.direction === "in" ? tx.amount : -tx.amount;
    return { ...tx, balanceAfter: balance };
  });
  return {
    statement: { ...base.statement, openingBalance, transactions },
    labels: entries.map((e) => e.label),
  };
}

function hardCase(
  name: string,
  id: PersonaId,
  seed: number,
  extras: readonly ExtraRow[],
  extraAnomalies: AnomalyCode[] = [],
): EvalCase {
  const base = generatePersona(id, seed);
  const { statement, labels } = withExtraRows(base, extras);
  return {
    name: `hard/${name}`,
    input: inputOf(base, statement),
    labels,
    expectedAnomalies: [...PERSONA_ANOMALIES[id], ...extraAnomalies],
  };
}

function weekly(
  firstDay: number,
  count: number,
  row: Omit<ExtraRow, "day">,
): ExtraRow[] {
  return Array.from({ length: count }, (_, i) => ({
    ...row,
    day: firstDay + i * 7,
  }));
}

function personaCases(): EvalCase[] {
  return PERSONA_IDS.flatMap((id) =>
    PERSONA_SEEDS.map((seed): EvalCase => {
      const p = generatePersona(id, seed);
      return {
        name: `persona/${id}/seed-${seed}`,
        input: inputOf(p, p.statement),
        labels: p.labels,
        expectedAnomalies: PERSONA_ANOMALIES[id],
      };
    }),
  );
}

function hardCases(): EvalCase[] {
  return [
    // (a) Lender from the mock list, odd spelling, neutral description.
    hardCase(
      "pinjol-ejaan-samar",
      "warung_tanpa_qris",
      1,
      weekly(14, 4, {
        amount: 450_000,
        direction: "out",
        counterpartyName: "pt pinjam kilat tiruan",
        description: "TRANSFER",
        label: "pinjaman",
      }),
    ),
    hardCase(
      "pinjol-tanda-baca",
      "warung_pinjol_tersembunyi",
      2,
      weekly(20, 3, {
        amount: 380_000,
        direction: "out",
        counterpartyName: "Talangan-Instan, PT",
        description: "TRANSFER",
        label: "pinjaman",
      }),
    ),
    // (b) Mock-list suppliers paid with no purchase keyword.
    hardCase("pemasok-tanpa-kata-kunci", "warung_qris_lancar", 2, [
      ...weekly(10, 3, {
        amount: 1_200_000,
        direction: "out",
        counterpartyName: "AGEN SEMBAKO SEJAHTERA",
        description: "TRANSFER",
        label: "belanja_usaha",
      }),
      ...weekly(12, 2, {
        amount: 900_000,
        direction: "out",
        counterpartyName: "CV SUMBER PANGAN JAYA",
        description: "TRANSFER",
        label: "belanja_usaha",
      }),
    ]),
    // (c) A single large sale from a new customer, above Rp2 million.
    hardCase("penjualan-besar-tunggal", "warung_tanpa_qris", 3, [
      {
        day: 30,
        amount: 4_500_000,
        direction: "in",
        counterpartyName: "HENDRI WIJAYA",
        description: "TRANSFER",
        label: "penjualan",
      },
      {
        day: 55,
        amount: 3_200_000,
        direction: "in",
        counterpartyName: "SARI MULYANI",
        description: "TRANSFER",
        label: "penjualan",
      },
    ]),
    // (d) Cash deposits.
    hardCase("setor-tunai", "warung_kol3_arus_kas_bagus", 1, [
      {
        day: 18,
        amount: 2_500_000,
        direction: "in",
        counterpartyName: "SETOR TUNAI CDM",
        description: "SETOR TUNAI",
        label: "penjualan",
      },
      {
        day: 36,
        amount: 3_000_000,
        direction: "in",
        counterpartyName: "SETOR TUNAI CDM",
        description: "SETORAN TUNAI",
        label: "penjualan",
      },
      {
        day: 50,
        amount: 800_000,
        direction: "in",
        counterpartyName: "SETOR TUNAI CDM",
        description: "SETOR TUNAI",
        label: "penjualan",
      },
    ]),
    // (e) Two round trips with one party, each returning 6 days later within 5%.
    hardCase(
      "transfer-berputar-6-hari",
      "warung_qris_lancar",
      1,
      [
        {
          day: 20,
          amount: 3_000_000,
          direction: "in",
          counterpartyName: "PT PUTARAN DANA TIRUAN",
          description: "TRANSFER",
          label: "lainnya",
        },
        {
          day: 26,
          amount: 2_900_000,
          direction: "out",
          counterpartyName: "PT PUTARAN DANA TIRUAN",
          description: "TRANSFER",
          label: "lainnya",
        },
        {
          day: 40,
          amount: 2_500_000,
          direction: "in",
          counterpartyName: "PT PUTARAN DANA TIRUAN",
          description: "TRANSFER",
          label: "lainnya",
        },
        {
          day: 46,
          amount: 2_450_000,
          direction: "out",
          counterpartyName: "PT PUTARAN DANA TIRUAN",
          description: "TRANSFER",
          label: "lainnya",
        },
      ],
      ["CIRCULAR_TRANSFER"],
    ),
    // (f) A loan payout from a counterparty that is not on the lender list.
    hardCase("pencairan-pinjaman-nonlist", "warung_tanpa_qris", 2, [
      {
        day: 25,
        amount: 5_000_000,
        direction: "in",
        counterpartyName: "KOPERASI HARAPAN BERSAMA",
        description: "PENCAIRAN PINJAMAN",
        label: "pinjaman",
      },
      {
        day: 32,
        amount: 650_000,
        direction: "out",
        counterpartyName: "KOPERASI HARAPAN BERSAMA",
        description: "ANGSURAN KE-1",
        label: "pinjaman",
      },
    ]),
  ];
}

/** Persona statements (8 personas x seeds 1 to 3) plus hand-built hard variants. */
export function buildEvalDataset(): EvalCase[] {
  return [...personaCases(), ...hardCases()];
}
