/** How many calendar months before the application a monthly proof may cover. */
export const MONTHLY_PROOF_MONTHS = 4;

const pad2 = (n: number): string => String(n).padStart(2, "0");

/** The `count` calendar months before the month of `date`, as `YYYY-MM`, nearest first. */
export function priorMonths(date: string, count: number): string[] {
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(5, 7));
  const months: string[] = [];
  for (let back = 1; back <= count; back++) {
    const index = year * 12 + (month - 1) - back;
    months.push(`${Math.floor(index / 12)}-${pad2((index % 12) + 1)}`);
  }
  return months;
}
