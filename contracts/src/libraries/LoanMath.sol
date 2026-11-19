// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {Limits} from "../types/LokarthaTypes.sol";

/// @title LoanMath
/// @notice Fixed-point helpers for the weekly annuity schedule of a pool loan.
/// @dev Weekly rate is `aprBps / 10_000 / 52` on the outstanding principal. Installments
///      are rounded up to whole Rupiah (multiples of 100 units), which favors the pool.
library LoanMath {
    /// @dev Fixed-point scale for the weekly rate.
    uint256 private constant WAD = 1e18;
    /// @dev `BPS * 52`: converts an APR in bps to a weekly rate.
    uint256 private constant BPS_TIMES_WEEKS_PER_YEAR = 520_000;

    /// @notice The term is outside the supported range.
    error InvalidTerm();
    /// @notice The APR exceeds the protocol maximum.
    error InvalidApr();
    /// @notice A schedule with an amount due must have at least one week.
    error InvalidSchedule();

    /// @notice Equal weekly installment that amortizes `principal` over `termWeeks`.
    /// @param principal Loan principal in token units.
    /// @param aprBps Effective annual rate in basis points.
    /// @param termWeeks Number of weekly installments, 2 to 12.
    /// @return Installment in token units, rounded up to a multiple of 100.
    function weeklyInstallment(uint256 principal, uint16 aprBps, uint8 termWeeks) internal pure returns (uint256) {
        if (termWeeks < Limits.MIN_WEEKS || termWeeks > Limits.MAX_WEEKS) revert InvalidTerm();
        if (aprBps > Limits.MAX_APR_BPS) revert InvalidApr();

        uint256 raw;
        if (aprBps == 0) {
            raw = Math.ceilDiv(principal, termWeeks);
        } else {
            uint256 r = (uint256(aprBps) * WAD) / BPS_TIMES_WEEKS_PER_YEAR;
            uint256 growth = WAD + r;
            uint256 pow = WAD;
            for (uint256 i = 0; i < termWeeks; ++i) {
                pow = Math.mulDiv(pow, growth, WAD);
            }
            // installment = P * r * pow / (pow - 1); one mulDiv avoids an early truncation of P * r.
            // The weekly rate `r` is a deliberately truncated WAD fraction; the multiply below is intended.
            // slither-disable-start divide-before-multiply
            // forge-lint: disable-next-line(divide-before-multiply)
            raw = Math.mulDiv(principal, r * pow, (pow - WAD) * WAD, Math.Rounding.Ceil);
            // slither-disable-end divide-before-multiply
        }
        return Math.ceilDiv(raw, Limits.RUPIAH) * Limits.RUPIAH;
    }

    /// @notice Days the oldest unpaid installment is overdue.
    /// @param scheduleStart Timestamp the current schedule started.
    /// @param scheduleDue Total amount due over the schedule (principal plus interest).
    /// @param scheduleWeeks Number of weekly installments in the schedule.
    /// @param paidSinceSchedule Amount repaid since the schedule started.
    /// @param nowTs Current timestamp.
    /// @return Whole days past due, 0 when current or fully paid.
    function daysPastDue(
        uint256 scheduleStart,
        uint256 scheduleDue,
        uint8 scheduleWeeks,
        uint256 paidSinceSchedule,
        uint256 nowTs
    ) internal pure returns (uint256) {
        if (scheduleDue == 0) return 0;
        if (scheduleWeeks == 0) revert InvalidSchedule();

        uint256 k = (paidSinceSchedule * scheduleWeeks) / scheduleDue + 1;
        if (k > scheduleWeeks) return 0;

        uint256 dueTs = scheduleStart + k * 7 days;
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
