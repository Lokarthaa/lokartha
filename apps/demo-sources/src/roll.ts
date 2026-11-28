import {
  addDays,
  type BankStatement,
  type PersonaData,
} from "@lokartha/shared";

const DAY_MS = 86_400_000;

/**
 * The sample statements end on a fixed date, so they would go stale. This moves
 * one forward by whole weeks (keeping its weekday pattern) so it ends within
 * the week before `today`. Amounts, balances and order are kept.
 */
export function rollStatement(
  statement: BankStatement,
  today: string,
): BankStatement {
  const behind =
    (Date.parse(`${addDays(today, -1)}T00:00:00Z`) -
      Date.parse(`${statement.periodEnd}T00:00:00Z`)) /
    DAY_MS;
  const days = Math.floor(behind / 7) * 7;
  if (days <= 0) return statement;
  const move = (iso: string) => addDays(iso, days);
  return {
    ...statement,
    ...(statement.accountOpenedAt
      ? { accountOpenedAt: move(statement.accountOpenedAt) }
      : {}),
    periodStart: move(statement.periodStart),
    periodEnd: move(statement.periodEnd),
    transactions: statement.transactions.map((row) => ({
      ...row,
      date: move(row.date),
    })),
  };
}

/** A persona's statement rolled forward, with its QRIS sales moved alongside. */
export function rollPersona(data: PersonaData, today: string): PersonaData {
  const statement = rollStatement(data.statement, today);
  const days =
    (Date.parse(`${statement.periodEnd}T00:00:00Z`) -
      Date.parse(`${data.statement.periodEnd}T00:00:00Z`)) /
    DAY_MS;
  return {
    ...data,
    statement,
    ...(data.qris
      ? {
          qris: {
            ...data.qris,
            settlements: data.qris.settlements.map((row) => ({
              ...row,
              date: addDays(row.date, days),
            })),
          },
        }
      : {}),
  };
}
