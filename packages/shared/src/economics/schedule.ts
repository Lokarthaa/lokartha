import { type LoanState, loanTotals, splitRepayment } from "./annuity";

const SECONDS_PER_WEEK = 7 * 86_400;

export interface ScheduleRow {
  week: number;
  dueUnix: number;
  installment: bigint;
  principalPart: bigint;
  interestPart: bigint;
  remainingPrincipal: bigint;
}

/**
 * Weekly schedule of a loan disbursed at `startUnix`, split between principal and interest
 * exactly as the contract books each on-time installment.
 */
export function installmentSchedule(
  principalUnits: bigint,
  aprBps: number,
  termWeeks: number,
  startUnix: number,
): ScheduleRow[] {
  const { installment, totalDue, totalInterest } = loanTotals(
    principalUnits,
    aprBps,
    termWeeks,
  );
  let state: LoanState = {
    principal: principalUnits,
    totalDue,
    totalInterest,
    paid: 0n,
    principalRepaid: 0n,
  };
  const rows: ScheduleRow[] = [];
  for (let week = 1; week <= termWeeks; week++) {
    const split = splitRepayment(state, installment);
    state = {
      ...state,
      paid: state.paid + installment,
      principalRepaid: state.principalRepaid + split.principalPart,
    };
    rows.push({
      week,
      dueUnix: startUnix + week * SECONDS_PER_WEEK,
      installment,
      principalPart: split.principalPart,
      interestPart: split.interestPart,
      remainingPrincipal: state.principal - state.principalRepaid,
    });
  }
  return rows;
}
