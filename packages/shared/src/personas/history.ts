import type { PersonaData } from "./generate";

/** One analysis window; the sample data is repeated by this much. */
const BLOCK_DAYS = 91;
const DAY_MS = 86_400_000;

const shift = (date: string, days: number): string =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS)
    .toISOString()
    .slice(0, 10);

/**
 * The same persona with a longer past, so six months can be shown: the first 13
 * weeks of its statement and QRIS sales are repeated 13 weeks earlier, keeping
 * the weekday pattern. Balances are recomputed and stay non-negative.
 */
export function sixMonthHistory(data: PersonaData): PersonaData {
  const { statement, qris } = data;
  const cut = shift(statement.periodStart, BLOCK_DAYS);
  const earlier = <T extends { date: string }>(rows: readonly T[]): T[] =>
    rows
      .filter((row) => row.date < cut)
      .map((row) => ({ ...row, date: shift(row.date, -BLOCK_DAYS) }))
      .filter((row) => row.date < statement.periodStart);

  const rows = [...earlier(statement.transactions), ...statement.transactions];
  const change = (row: (typeof rows)[number]) =>
    row.direction === "in" ? row.amount : -row.amount;
  // The later balances stay as they were unless that would sink an earlier one.
  const added = rows.length - statement.transactions.length;
  let opening =
    statement.openingBalance -
    rows.slice(0, added).reduce((total, row) => total + change(row), 0);
  let running = opening;
  let lowest = opening;
  for (const row of rows) {
    running += change(row);
    lowest = Math.min(lowest, running);
  }
  if (lowest < 0) opening -= lowest;
  let balance = opening;
  const transactions = rows.map((row) => {
    balance += change(row);
    return { ...row, balanceAfter: balance };
  });

  const periodStart = shift(statement.periodStart, -BLOCK_DAYS);
  const opened = statement.accountOpenedAt;
  return {
    ...data,
    statement: {
      ...statement,
      periodStart,
      openingBalance: opening,
      transactions,
      ...(opened && opened > periodStart
        ? { accountOpenedAt: shift(periodStart, -30) }
        : {}),
    },
    ...(qris
      ? {
          qris: {
            ...qris,
            settlements: [...earlier(qris.settlements), ...qris.settlements],
          },
        }
      : {}),
  };
}
