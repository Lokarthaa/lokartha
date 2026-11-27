import type { IdebReport } from "./ideb";

/**
 * The verdict of the cross-check against other lenders (PRD §4.1). Only this
 * leaves the credit module: the score never reads the report itself.
 */
export type ExternalCheck = "clear" | "special_mention" | "arrears";

/**
 * ASSUMPTION (PRD says only "active arrears"): an open loan at collectibility 3
 * or worse is arrears; one at 2 is special mention.
 */
const ARREARS_FROM = 3;

export function externalCheckOf(report: IdebReport): ExternalCheck {
  const worst = Math.max(
    1,
    ...report.facilities
      .filter((facility) => facility.outstanding > 0)
      .map((facility) => facility.collectibility),
  );
  if (worst >= ARREARS_FROM) return "arrears";
  return worst === 2 ? "special_mention" : "clear";
}
