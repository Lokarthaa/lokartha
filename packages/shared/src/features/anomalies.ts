import type {
  ApplicantContext,
  BankStatement,
  QrisSettlements,
} from "../evidence";
import { isCashDeposit, isQrisCredit } from "./categorize";
import { roundConfidence } from "./confidence";
import { namesMatch, normalizeName } from "./normalize";
import type { CategorizedTx } from "./types";
import { dayNumber, WINDOW_DAYS } from "./window";

export type AnomalyCode =
  | "ACCOUNT_NAME_MISMATCH"
  | "ACCOUNT_REUSED"
  | "CIRCULAR_TRANSFER"
  | "PRE_APPLICATION_SPIKE"
  | "PERIOD_GAP"
  | "BALANCE_DISCONTINUITY"
  | "QRIS_MISMATCH"
  | "LOW_CONFIDENCE";

export interface Anomaly {
  code: AnomalyCode;
  severity: "blocking" | "high" | "medium";
  evidence: Record<string, string | number>;
}

export interface AnomalyInput {
  statement: BankStatement;
  qris?: QrisSettlements;
  applicant: ApplicantContext;
  window: { start: string; end: string };
  /** In-window transactions with the credit data (pinjaman) already removed. */
  creditFree: readonly CategorizedTx[];
  coverageDays: number;
  activeDaysPerWeek: readonly number[];
  avgIncomingConfidence: number;
}

const CIRCULAR_MIN_AMOUNT = 1_000_000;
const CIRCULAR_MAX_DAYS = 7;
const CIRCULAR_MAX_DIFF = 0.05;
const CIRCULAR_MIN_PAIRS = 2;
const SPIKE_FACTOR = 1.5;
const GAP_MIN_DAYS = 7;
const GAP_MIN_MEDIAN_ACTIVE_DAYS = 4;
const QRIS_MAX_DIFF = 0.1;
const LOW_CONFIDENCE_BELOW = 0.8;

/** Stable key for a counterparty: normalized name, else trimmed lowercase text. */
export function partyKey(name: string): string {
  const n = normalizeName(name);
  return n !== "" ? n : name.trim().toLowerCase();
}

function sum(values: readonly number[]): number {
  return values.reduce((a, b) => a + b, 0);
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const hi = sorted[mid] ?? 0;
  if (sorted.length % 2 === 1) return hi;
  return ((sorted[mid - 1] ?? 0) + hi) / 2;
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

/** Relative difference against the larger value; 0 when both are 0. */
function relativeDiff(a: number, b: number): number {
  const larger = Math.max(a, b);
  return larger === 0 ? 0 : Math.abs(a - b) / larger;
}

/** Matches each credit to at most one debit of a similar size within a week. */
function countCircularPairs(
  ins: readonly CategorizedTx[],
  outs: readonly CategorizedTx[],
): number {
  const used = new Set<number>();
  let pairs = 0;
  for (const credit of ins) {
    let best = -1;
    let bestDays = Number.POSITIVE_INFINITY;
    outs.forEach((debit, i) => {
      if (used.has(i)) return;
      const days = Math.abs(dayNumber(debit.date) - dayNumber(credit.date));
      if (
        days <= CIRCULAR_MAX_DAYS &&
        relativeDiff(credit.amount, debit.amount) <= CIRCULAR_MAX_DIFF &&
        days < bestDays
      ) {
        best = i;
        bestDays = days;
      }
    });
    if (best >= 0) {
      used.add(best);
      pairs += 1;
    }
  }
  return pairs;
}

function circularTransfer(input: AnomalyInput): Anomaly | null {
  const byParty = new Map<
    string,
    { ins: CategorizedTx[]; outs: CategorizedTx[] }
  >();
  for (const tx of input.creditFree) {
    // Own-account moves are not a loop with a third party.
    if (tx.category === "transfer_pribadi") continue;
    // Cash moves and nameless rows have no real counterparty to loop with.
    if (tx.category === "tarik_tunai" || isCashDeposit(tx)) continue;
    if (tx.amount < CIRCULAR_MIN_AMOUNT) continue;
    const key = partyKey(tx.counterpartyName);
    if (key === "") continue;
    const entry = byParty.get(key) ?? { ins: [], outs: [] };
    (tx.direction === "in" ? entry.ins : entry.outs).push(tx);
    byParty.set(key, entry);
  }
  const flagged: number[] = [];
  for (const { ins, outs } of byParty.values()) {
    const pairs = countCircularPairs(ins, outs);
    if (pairs >= CIRCULAR_MIN_PAIRS) flagged.push(pairs);
  }
  if (flagged.length === 0) return null;
  return {
    code: "CIRCULAR_TRANSFER",
    severity: "high",
    evidence: { parties: flagged.length, pairs: sum(flagged) },
  };
}

function preApplicationSpike(input: AnomalyInput): Anomaly | null {
  const startDay = dayNumber(input.window.start);
  let last30 = 0;
  let prior60 = 0;
  for (const tx of input.creditFree) {
    if (tx.direction !== "in") continue;
    const offset = dayNumber(tx.date) - startDay;
    if (offset >= WINDOW_DAYS - 30) last30 += tx.amount;
    else if (offset >= 1) prior60 += tx.amount;
  }
  const priorAvg30 = prior60 / 2;
  if (last30 > SPIKE_FACTOR * priorAvg30 && last30 > 0) {
    return {
      code: "PRE_APPLICATION_SPIKE",
      severity: "medium",
      evidence: { last30Days: last30, priorAvg30Days: round4(priorAvg30) },
    };
  }
  return null;
}

function longestSilence(
  creditFree: readonly CategorizedTx[],
  start: string,
): number {
  const startDay = dayNumber(start);
  const active = new Set<number>();
  for (const tx of creditFree) active.add(dayNumber(tx.date) - startDay);
  let longest = 0;
  let run = 0;
  for (let d = 0; d < WINDOW_DAYS; d++) {
    run = active.has(d) ? 0 : run + 1;
    longest = Math.max(longest, run);
  }
  return longest;
}

function periodGap(input: AnomalyInput): Anomaly | null {
  const medianActive = median(input.activeDaysPerWeek);
  const silence = longestSilence(input.creditFree, input.window.start);
  const incomplete = input.coverageDays < WINDOW_DAYS;
  const silent =
    medianActive >= GAP_MIN_MEDIAN_ACTIVE_DAYS && silence >= GAP_MIN_DAYS;
  if (!incomplete && !silent) return null;
  return {
    code: "PERIOD_GAP",
    severity: "high",
    evidence: {
      coverageDays: input.coverageDays,
      longestSilenceDays: silence,
      medianActiveDaysPerWeek: medianActive,
    },
  };
}

/** Checks balanceAfter chaining over every statement row, loans included. */
function balanceDiscontinuity(statement: BankStatement): Anomaly | null {
  let previous = statement.openingBalance;
  let breaks = 0;
  let firstIndex = -1;
  statement.transactions.forEach((tx, i) => {
    const expected =
      tx.direction === "in" ? previous + tx.amount : previous - tx.amount;
    if (expected !== tx.balanceAfter) {
      breaks += 1;
      if (firstIndex < 0) firstIndex = i;
    }
    previous = tx.balanceAfter;
  });
  if (breaks === 0) return null;
  return {
    code: "BALANCE_DISCONTINUITY",
    severity: "high",
    evidence: { breaks, firstIndex },
  };
}

function qrisMismatch(input: AnomalyInput): Anomaly | null {
  if (!input.qris) return null;
  const { start, end } = input.window;
  const settled = sum(
    input.qris.settlements
      .filter((s) => s.date >= start && s.date <= end)
      .map((s) => s.netAmount),
  );
  const credited = sum(
    input.creditFree
      .filter((tx) => tx.category === "penjualan" && isQrisCredit(tx))
      .map((tx) => tx.amount),
  );
  const diff = relativeDiff(settled, credited);
  if (diff <= QRIS_MAX_DIFF) return null;
  return {
    code: "QRIS_MISMATCH",
    severity: "medium",
    evidence: {
      qrisNetTotal: settled,
      statementQrisTotal: credited,
      relativeDiff: round4(diff),
    },
  };
}

/** Anomalies in fixed code order. Everything but balance chaining sees credit-free data. */
export function detectAnomalies(input: AnomalyInput): Anomaly[] {
  const out: Anomaly[] = [];
  const { statement, applicant } = input;

  if (!namesMatch(statement.accountHolderName, applicant.ekycName)) {
    out.push({
      code: "ACCOUNT_NAME_MISMATCH",
      severity: "blocking",
      evidence: { reason: "name_mismatch" },
    });
  }
  if (applicant.accountReusedByOtherApplicant) {
    out.push({
      code: "ACCOUNT_REUSED",
      severity: "blocking",
      evidence: { reusedByOtherApplicant: 1 },
    });
  }
  const checks: (Anomaly | null)[] = [
    circularTransfer(input),
    preApplicationSpike(input),
    periodGap(input),
    balanceDiscontinuity(statement),
    qrisMismatch(input),
  ];
  for (const a of checks) if (a) out.push(a);

  const incoming = input.creditFree.filter((tx) => tx.direction === "in");
  if (
    incoming.length > 0 &&
    roundConfidence(input.avgIncomingConfidence) < LOW_CONFIDENCE_BELOW
  ) {
    out.push({
      code: "LOW_CONFIDENCE",
      severity: "medium",
      evidence: {
        avgIncomingConfidence: roundConfidence(input.avgIncomingConfidence),
        incomingCount: incoming.length,
      },
    });
  }
  return out;
}
