import type { IdebReport } from "../credit/ideb";
import type {
  ApplicantContext,
  BankStatement,
  BankTransaction,
  PayrollSlips,
  QrisSettlements,
} from "../evidence";
import { MOCK_SUPPLIERS } from "../features/lists";
import { namesMatch } from "../features/normalize";
import type { Category } from "../features/types";
import { addDays, dayNumber } from "../features/window";
import {
  PERSONA_CATALOG,
  type PersonaId,
  type PersonaSpec,
  type SalesSpec,
} from "./catalog";
import { mulberry32 } from "./prng";

export interface PersonaData {
  id: PersonaId;
  seed: number;
  statement: BankStatement;
  qris?: QrisSettlements;
  payroll?: PayrollSlips;
  applicant: ApplicantContext;
  ideb: IdebReport;
  /** True category of each transaction as the generator intended it. */
  labels: Category[];
}

export const APPLICATION_DATE = "2026-11-01";
/** The statement covers this many days before the application date. */
const STATEMENT_DAYS = 120;
/** First day index (from the statement start) inside the 91-day window. */
const WINDOW_FIRST_DAY = STATEMENT_DAYS - 91;
const QRIS_FEE = 0.007;
const CYCLE_DAYS = 28;

/** Sunday first; weekends sell more. */
const WEEKDAY_WEIGHT: readonly number[] = [
  1.25, 0.8, 0.85, 0.9, 0.95, 1.1, 1.2,
];
const FIRST_NAMES: readonly string[] = [
  "ANI",
  "BUDI",
  "CITRA",
  "DANI",
  "ELI",
  "FAJAR",
  "GITA",
  "HADI",
  "INDAH",
  "JOKO",
  "KIKI",
  "LARAS",
  "MARTA",
  "NINA",
  "OKTA",
  "PUTRI",
  "RINA",
  "SARI",
  "TONI",
  "UMI",
];
const LAST_NAMES: readonly string[] = [
  "CONTOH",
  "SAMPEL",
  "FIKTIF",
  "UJI",
  "DEMO",
];
const CUSTOMER_DESCRIPTIONS: readonly string[] = [
  "TRANSFER MASUK",
  "PEMBAYARAN BARANG",
  "BAYAR WARUNG",
];
const MONTH_ABBR: readonly string[] = [
  "JAN",
  "FEB",
  "MAR",
  "APR",
  "MEI",
  "JUN",
  "JUL",
  "AGU",
  "SEP",
  "OKT",
  "NOV",
  "DES",
];

interface Draft {
  day: number;
  direction: "in" | "out";
  amount: number;
  party: string;
  description: string;
  label: Category;
}

type Rng = () => number;

function hashString(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  }
  return h >>> 0;
}

function roundTo(value: number, step: number): number {
  return Math.round(value / step) * step;
}

function between(rng: Rng, low: number, high: number): number {
  return low + (high - low) * rng();
}

/** Uniform factor in [1 - spread, 1 + spread]. */
function jitter(rng: Rng, spread: number): number {
  return 1 + spread * (2 * rng() - 1);
}

function pick<T>(rng: Rng, items: readonly T[]): T {
  return items[
    Math.min(items.length - 1, Math.floor(rng() * items.length))
  ] as T;
}

function shuffled<T>(rng: Rng, items: readonly T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
}

function weekdayOf(date: string): number {
  return (dayNumber(date) + 4) % 7;
}

/** Buyer names, never the account holder (that would read as a personal transfer). */
function customerPool(rng: Rng, size: number, holder: string): string[] {
  const all = FIRST_NAMES.flatMap((first) =>
    LAST_NAMES.map((last) => `${first} ${last}`),
  ).filter((name) => !namesMatch(name, holder));
  return shuffled(rng, all).slice(0, Math.max(1, size));
}

/** Gross sales per statement day; 0 on closed or silent days. */
function dailySales(
  sales: SalesSpec,
  rng: Rng,
  dateOf: (day: number) => string,
  silent: (day: number) => boolean,
): number[] {
  const weights = sales.openWeekdays.map((d) => WEEKDAY_WEIGHT[d] ?? 1);
  const weightSum = weights.reduce((a, b) => a + b, 0);
  const weeks = Math.ceil(STATEMENT_DAYS / 7);
  const weekFactor = Array.from({ length: weeks }, () =>
    jitter(rng, sales.weeklyNoise),
  );
  const out: number[] = [];
  for (let day = 0; day < STATEMENT_DAYS; day++) {
    const weekday = weekdayOf(dateOf(day));
    if (
      silent(day) ||
      !sales.openWeekdays.includes(weekday) ||
      weightSum === 0
    ) {
      out.push(0);
      continue;
    }
    const growth = 1 + (sales.weeklyGrowth * (day - STATEMENT_DAYS / 2)) / 7;
    const base =
      (sales.weeklySales * (WEEKDAY_WEIGHT[weekday] ?? 1)) / weightSum;
    const cycle =
      1 +
      sales.cycleAmplitude *
        Math.sin(
          (2 * Math.PI * (day - WINDOW_FIRST_DAY)) / CYCLE_DAYS +
            sales.cyclePhase,
        );
    const noise =
      jitter(rng, sales.dailyNoise) *
      cycle *
      (weekFactor[Math.floor(day / 7)] ?? 1);
    out.push(roundTo(Math.max(0, base * growth * noise), 100));
  }
  return out;
}

/** Splits `total` into `parts` random positive amounts, each capped at `cap`. */
function splitAmount(
  rng: Rng,
  total: number,
  parts: number,
  cap: number,
): number[] {
  const count = Math.max(1, Math.max(parts, Math.ceil(total / cap)));
  const weights = Array.from({ length: count }, () => between(rng, 0.4, 1.6));
  const weightSum = weights.reduce((a, b) => a + b, 0);
  return weights.map((w) =>
    Math.min(cap, Math.max(5_000, roundTo((total * w) / weightSum, 500))),
  );
}

interface Built {
  drafts: Draft[];
  qrisSettlements: QrisSettlements["settlements"];
}

function buildDrafts(spec: PersonaSpec, rng: Rng, periodStart: string): Built {
  const dateOf = (day: number): string => addDays(periodStart, day);
  const silentFrom = spec.silence
    ? WINDOW_FIRST_DAY + spec.silence.fromOffset
    : -1;
  const silentTo = spec.silence ? silentFrom + spec.silence.days : -1;
  const silent = (day: number): boolean => day >= silentFrom && day < silentTo;

  const { sales, living } = spec;
  const customers = customerPool(rng, sales.customers, spec.holderName);
  const suppliers = shuffled(rng, MOCK_SUPPLIERS).slice(0, 3);
  const sold = dailySales(sales, rng, dateOf, silent);
  const drafts: Draft[] = [];
  const qrisSettlements: QrisSettlements["settlements"] = [];
  const blocks = Math.ceil(STATEMENT_DAYS / 7);
  const blockSales = Array.from({ length: blocks }, (_, b) =>
    sold.slice(b * 7, b * 7 + 7).reduce((a, v) => a + v, 0),
  );

  for (let day = 0; day < STATEMENT_DAYS; day++) {
    if (silent(day)) continue;
    const date = dateOf(day);
    const block = Math.floor(day / 7);
    const weekSales = blockSales[block] ?? 0;
    const gross = sold[day] ?? 0;

    if (gross > 0) {
      const qrisGross = roundTo(gross * sales.qrisShare, 100);
      if (qrisGross > 0) {
        const net = Math.round(qrisGross * (1 - QRIS_FEE));
        const count = Math.max(
          1,
          Math.round(qrisGross / between(rng, 30_000, 45_000)),
        );
        drafts.push({
          day,
          direction: "in",
          amount: net,
          party: "QRIS SETTLEMENT",
          description: "SETTLEMENT QRIS",
          label: "penjualan",
        });
        qrisSettlements.push({
          date,
          grossAmount: qrisGross,
          netAmount: net,
          transactionCount: count,
          uniquePayers: Math.max(
            1,
            Math.round(count * between(rng, 0.8, 0.95)),
          ),
        });
      }
      const rest = gross - qrisGross;
      if (rest >= 5_000) {
        const parts = Math.max(
          1,
          Math.round(sales.transfersPerDay * jitter(rng, 0.4)),
        );
        for (const amount of splitAmount(rng, rest, parts, 1_900_000)) {
          drafts.push({
            day,
            direction: "in",
            amount,
            party: pick(rng, customers),
            description: pick(rng, CUSTOMER_DESCRIPTIONS),
            label: "penjualan",
          });
        }
      }
    }

    const purchaseDay =
      day % 7 === 1 || (sales.purchasesPerWeek === 2 && day % 7 === 4);
    if (purchaseDay && weekSales > 0) {
      const amount = roundTo(
        ((sales.purchaseRatio * weekSales) / sales.purchasesPerWeek) *
          jitter(rng, 0.1),
        1_000,
      );
      if (amount > 0) {
        drafts.push({
          day,
          direction: "out",
          amount,
          party: pick(rng, suppliers),
          description: "PEMBELIAN STOK BARANG",
          label: "belanja_usaha",
        });
      }
    }

    if (day % 7 === 6 && weekSales > 0 && living.ownerDrawShare > 0) {
      drafts.push({
        day,
        direction: "out",
        amount: roundTo(
          living.ownerDrawShare * weekSales * jitter(rng, 0.15),
          10_000,
        ),
        party: spec.holderName,
        description: "TRANSFER KE REKENING SENDIRI",
        label: "transfer_pribadi",
      });
    }
    if (
      living.cashWithdrawalEveryDays > 0 &&
      day % living.cashWithdrawalEveryDays === 1
    ) {
      drafts.push({
        day,
        direction: "out",
        amount: roundTo(living.cashWithdrawalAmount * jitter(rng, 0.4), 50_000),
        party: "ATM",
        description: "TARIK TUNAI ATM",
        label: "tarik_tunai",
      });
    }
    if (
      living.ewalletTopupEveryDays > 0 &&
      day % living.ewalletTopupEveryDays === 3
    ) {
      drafts.push({
        day,
        direction: "out",
        amount: roundTo(living.ewalletTopupAmount * jitter(rng, 0.4), 10_000),
        party: "DOMPET DIGITAL TIRUAN",
        description: "TOP UP DOMPET DIGITAL",
        label: "transfer_pribadi",
      });
    }
    if (
      living.ownerTopupEveryDays > 0 &&
      day % living.ownerTopupEveryDays ===
        Math.min(9, living.ownerTopupEveryDays - 1)
    ) {
      drafts.push({
        day,
        direction: "in",
        amount: roundTo(between(rng, 400_000, 900_000), 100_000),
        party: spec.holderName,
        description: "TRANSFER DARI REKENING SENDIRI",
        label: "transfer_pribadi",
      });
    }
    for (const bill of living.bills) {
      if (Number(date.slice(8, 10)) === bill.dayOfMonth) {
        drafts.push({
          day,
          direction: "out",
          amount: roundTo(bill.amount * jitter(rng, 0.1), 1_000),
          party: bill.party,
          description: bill.description,
          label: "lainnya",
        });
      }
    }
    if (spec.salary && Number(date.slice(8, 10)) === spec.salary.dayOfMonth) {
      const net = spec.salary.netByMonth[date.slice(0, 7)];
      if (net !== undefined) {
        const month = MONTH_ABBR[Number(date.slice(5, 7)) - 1] ?? "";
        drafts.push({
          day,
          direction: "in",
          amount: net,
          party: spec.salary.employer,
          description: `GAJI ${month} ${date.slice(0, 4)}`,
          label: "gaji",
        });
      }
    }
  }

  if (spec.loan) {
    const loan = spec.loan;
    const first = WINDOW_FIRST_DAY + loan.disbursedOffset;
    drafts.push({
      day: first,
      direction: "in",
      amount: loan.principal,
      party: loan.lender,
      description: "TRANSFER",
      label: "pinjaman",
    });
    for (let k = 1; k <= loan.count; k++) {
      if (first + 7 * k >= STATEMENT_DAYS) break;
      drafts.push({
        day: first + 7 * k,
        direction: "out",
        amount: loan.installment,
        party: loan.lender,
        description: "TRANSFER",
        label: "pinjaman",
      });
    }
  }

  if (spec.circular) {
    const c = spec.circular;
    for (let i = 0; i < c.pairs; i++) {
      const inDay =
        WINDOW_FIRST_DAY + c.fromOffset + Math.round(i * c.everyDays);
      const credit = roundTo(c.amount * jitter(rng, 0.1), 50_000);
      drafts.push({
        day: inDay,
        direction: "in",
        amount: credit,
        party: c.party,
        description: "TRANSFER MASUK",
        label: "lainnya",
      });
      drafts.push({
        day: inDay + c.returnAfterDays,
        direction: "out",
        amount: roundTo(credit * between(rng, 0.985, 1), 100),
        party: c.party,
        description: "TRANSFER KELUAR",
        label: "lainnya",
      });
    }
  }

  return { drafts, qrisSettlements };
}

function openingBalanceFor(drafts: readonly Draft[]): number {
  let running = 0;
  let lowest = 0;
  for (const d of drafts) {
    running += d.direction === "in" ? d.amount : -d.amount;
    lowest = Math.min(lowest, running);
  }
  return Math.max(
    3_000_000,
    Math.ceil((1_000_000 - lowest) / 100_000) * 100_000,
  );
}

export function generatePersona(id: PersonaId, seed = 1): PersonaData {
  const spec = PERSONA_CATALOG[id];
  const rng = mulberry32(Math.imul(seed, 0x9e3779b1) ^ hashString(id));
  const periodStart = addDays(APPLICATION_DATE, -STATEMENT_DAYS);
  const { drafts: unsorted, qrisSettlements } = buildDrafts(
    spec,
    rng,
    periodStart,
  );

  // Array.sort is stable, so same-day rows keep their creation order.
  const drafts = [...unsorted].sort((a, b) => a.day - b.day);
  const openingBalance = openingBalanceFor(drafts);
  let balance = openingBalance;
  const transactions: BankTransaction[] = drafts.map((d) => {
    balance += d.direction === "in" ? d.amount : -d.amount;
    return {
      date: addDays(periodStart, d.day),
      amount: d.amount,
      direction: d.direction,
      counterpartyName: d.party,
      description: d.description,
      balanceAfter: balance,
    };
  });

  const statement: BankStatement = {
    accountHolderName: spec.holderName,
    accountFingerprint:
      spec.sharedFingerprint ??
      `fp-${hashString(`${id}:${seed}`).toString(16).padStart(8, "0")}`,
    accountOpenedAt: addDays(
      APPLICATION_DATE,
      -Math.round(spec.accountAgeMonths * 30.4375),
    ),
    periodStart,
    periodEnd: addDays(APPLICATION_DATE, -1),
    openingBalance,
    transactions,
  };

  const payroll: PayrollSlips | undefined = spec.salary
    ? {
        employerName: spec.salary.employer,
        slips: Object.entries(spec.salary.netByMonth)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([month, netSalary]) => ({ month, netSalary })),
      }
    : undefined;

  return {
    id,
    seed,
    statement,
    ...(qrisSettlements.length > 0
      ? {
          qris: {
            merchantName: spec.merchantName,
            settlements: qrisSettlements,
          },
        }
      : {}),
    ...(payroll ? { payroll } : {}),
    applicant: {
      ekycName: spec.ekycName,
      applicationDate: APPLICATION_DATE,
      accountReusedByOtherApplicant: spec.accountReused,
    },
    ideb: { facilities: spec.ideb.map((f) => ({ ...f })) },
    labels: drafts.map((d) => d.label),
  };
}
