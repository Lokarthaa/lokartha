// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {Limits} from "../types/LokarthaTypes.sol";

/// @title LoanMath
/// @notice Fixed-point helpers for the monthly annuity schedule of a loan.
/// @dev Monthly rate is `aprBps / 10_000 / 12` on the outstanding principal. Installments
///      are rounded up to whole Rupiah (multiples of 100 units), which favors the lender or pool.
library LoanMath {
    /// @dev Fixed-point scale for the monthly rate.
    uint256 private constant WAD = 1e18;
    /// @dev `BPS * 12`: converts an APR in bps to a monthly rate.
    uint256 private constant BPS_TIMES_MONTHS_PER_YEAR = 120_000;

    /// @notice The term is outside the supported range.
    error InvalidTerm();
    /// @notice The APR is outside the protocol range.
    error InvalidApr();
    /// @notice A schedule with an amount due must have at least one month.
    error InvalidSchedule();

    /// @notice Equal monthly installment that amortizes `principal` over `termMonths`.
    /// @param principal Loan principal in token units.
    /// @param aprBps Effective annual rate in basis points, 750 to 1200.
    /// @param termMonths Number of monthly installments, 3 to 36.
    /// @return Installment in token units, rounded up to a multiple of 100.
    function monthlyInstallment(uint256 principal, uint16 aprBps, uint8 termMonths) internal pure returns (uint256) {
        if (termMonths < Limits.MIN_MONTHS || termMonths > Limits.MAX_MONTHS) revert InvalidTerm();
        if (aprBps < Limits.MIN_APR_BPS || aprBps > Limits.MAX_APR_BPS) revert InvalidApr();

        uint256 r = (uint256(aprBps) * WAD) / BPS_TIMES_MONTHS_PER_YEAR;
        uint256 growth = WAD + r;
        uint256 pow = WAD;
        for (uint256 i = 0; i < termMonths; ++i) {
            pow = Math.mulDiv(pow, growth, WAD);
        }
        // installment = P * r * pow / (pow - 1); one mulDiv avoids an early truncation of P * r.
        // The monthly rate `r` is a deliberately truncated WAD fraction; the multiply below is intended.
        // slither-disable-start divide-before-multiply
        // forge-lint: disable-next-line(divide-before-multiply)
        uint256 raw = Math.mulDiv(principal, r * pow, (pow - WAD) * WAD, Math.Rounding.Ceil);
        // slither-disable-end divide-before-multiply
        return Math.ceilDiv(raw, Limits.RUPIAH) * Limits.RUPIAH;
    }

    /// @notice Days the oldest unpaid installment is overdue.
    /// @param scheduleStart Timestamp the current schedule started.
    /// @param scheduleDue Total amount due over the schedule (principal plus interest).
    /// @param scheduleMonths Number of monthly installments in the schedule.
    /// @param paidSinceSchedule Amount repaid since the schedule started.
    /// @param nowTs Current timestamp.
    /// @return Whole days past due, 0 when current or fully paid.
    function daysPastDue(
        uint256 scheduleStart,
        uint256 scheduleDue,
        uint8 scheduleMonths,
        uint256 paidSinceSchedule,
        uint256 nowTs
    ) internal pure returns (uint256) {
        if (scheduleDue == 0) return 0;
        if (scheduleMonths == 0) revert InvalidSchedule();

        uint256 k = (paidSinceSchedule * scheduleMonths) / scheduleDue + 1;
        if (k > scheduleMonths) return 0;

        uint256 dueTs = scheduleStart + k * Limits.DAYS_PER_MONTH * 1 days;
        return nowTs > dueTs ? (nowTs - dueTs) / 1 days : 0;
    }

    /// @notice Interest share of a repayment, pro rata to the schedule, rounded down.
    /// @param amount Repayment amount.
    /// @param totalInterest Total interest of the schedule.
    /// @param totalDue Total amount due of the schedule.
    /// @return Interest portion of `amount`.
    function interestPart(uint256 amount, uint256 totalInterest, uint256 totalDue) internal pure returns (uint256) {
        return Math.mulDiv(amount, totalInterest, totalDue);
    }
}
