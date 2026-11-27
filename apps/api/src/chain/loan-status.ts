import { CHAIN_LOAN_STATUSES } from "@lokartha/shared";

/** The contract's `LoanStatus` names, by value. */
export const CHAIN_LOAN_STATUS_NAMES = [
  "None",
  "Submitted",
  "UnderReview",
  "Approved",
  "Rejected",
  "Cancelled",
  "Active",
  "Restructured",
  "Repaid",
  "Defaulted",
  "WrittenOff",
] as const;

type DisbursedStatus = (typeof CHAIN_LOAN_STATUSES)[number];

/** The name of a loan that has been paid out, by its status on chain; undefined for a status before the payout. */
export function disbursedStatusOf(code: number): DisbursedStatus | undefined {
  const name: string | undefined = CHAIN_LOAN_STATUS_NAMES[code];
  return CHAIN_LOAN_STATUSES.find((status) => status === name);
}
