import { DAYS_PER_MONTH } from "../lending/params";
import { type LoanState, loanTotals, splitRepayment } from "./annuity";

const SECONDS_PER_MONTH = DAYS_PER_MONTH * 86_400;

export interface ScheduleRow {
  /** 1-based installment number; installment `k` is due at start + k * 30 days. */
  month: number;
  dueUnix: number;
  installment: bigint;
  principalPart: bigint;
  interestPart: bigint;
  remainingPrincipal: bigint;
}

/**
 * Monthly schedule of a loan disbursed at `startUnix`, split between principal and interest
 * exactly as the contract books each on-time installment.
 */
export function installmentSchedule(
  principalUnits: bigint,
  aprBps: number,
  termMonths: number,
  startUnix: number,
): ScheduleRow[] {
  const { installment, totalDue, totalInterest } = loanTotals(
    principalUnits,
    aprBps,
    termMonths,
  );
  let state: LoanState = {
    principal: principalUnits,
    totalDue,
    totalInterest,
    paid: 0n,
    principalRepaid: 0n,
  };
  const rows: ScheduleRow[] = [];
  for (let month = 1; month <= termMonths; month++) {
    const split = splitRepayment(state, installment);
    state = {
      ...state,
      paid: state.paid + installment,
      principalRepaid: state.principalRepaid + split.principalPart,
    };
    rows.push({
      month,
      dueUnix: startUnix + month * SECONDS_PER_MONTH,
      installment,
      principalPart: split.principalPart,
      interestPart: split.interestPart,
      remainingPrincipal: state.principal - state.principalRepaid,
    });
  }
  return rows;
}
