// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Test} from "forge-std/Test.sol";
import {LoanMath} from "../src/libraries/LoanMath.sol";
import {Limits} from "../src/types/LokarthaTypes.sol";

/// @dev Exposes the internal LoanMath functions so tests can call and expect reverts.
contract LoanMathHarness {
    function weeklyInstallment(uint256 principal, uint16 aprBps, uint8 termWeeks) external pure returns (uint256) {
        return LoanMath.weeklyInstallment(principal, aprBps, termWeeks);
    }

    function daysPastDue(
        uint256 scheduleStart,
        uint256 scheduleDue,
        uint8 scheduleWeeks,
        uint256 paidSinceSchedule,
        uint256 nowTs
    ) external pure returns (uint256) {
        return LoanMath.daysPastDue(scheduleStart, scheduleDue, scheduleWeeks, paidSinceSchedule, nowTs);
    }

    function interestPart(uint256 amount, uint256 totalInterest, uint256 totalDue) external pure returns (uint256) {
        return LoanMath.interestPart(amount, totalInterest, totalDue);
    }
}

contract LoanMathTest is Test {
    LoanMathHarness internal h;

    uint256 internal constant T = 1_700_000_000;
    uint256 internal constant DUE = 509_129_600;
    uint256 internal constant INSTALLMENT = 63_641_200;

    function setUp() public {
        h = new LoanMathHarness();
    }

    // ---- weeklyInstallment: reference values from exact rational arithmetic ----

    function test_weeklyInstallment_reference() public view {
        assertEq(h.weeklyInstallment(500_000_000, 2100, 8), 63_641_200);
        assertEq(h.weeklyInstallment(200_000_000, 1800, 2), 100_519_600);
        assertEq(h.weeklyInstallment(2_500_000_000, 2400, 12), 214_636_100);
        assertEq(h.weeklyInstallment(500_000_000, 0, 8), 62_500_000);
        assertEq(h.weeklyInstallment(1_200_000_000, 1800, 12), 102_264_300);
        assertEq(h.weeklyInstallment(1_000_000_000, 2100, 4), 252_529_200);
    }

    function test_weeklyInstallment_zeroAprRoundsUpToRupiah() public view {
        // 200_000_001 / 3 = 66_666_667 (ceil) -> 66_666_700
        assertEq(h.weeklyInstallment(200_000_001, 0, 3), 66_666_700);
    }

    function test_weeklyInstallment_revertsOnTermOutOfRange() public {
        vm.expectRevert(LoanMath.InvalidTerm.selector);
        h.weeklyInstallment(500_000_000, 2100, 1);
        vm.expectRevert(LoanMath.InvalidTerm.selector);
        h.weeklyInstallment(500_000_000, 2100, 13);
        vm.expectRevert(LoanMath.InvalidTerm.selector);
        h.weeklyInstallment(500_000_000, 0, 0);
    }

    function test_weeklyInstallment_revertsOnAprAboveMax() public {
        vm.expectRevert(LoanMath.InvalidApr.selector);
        h.weeklyInstallment(500_000_000, 3601, 8);
    }

    function testFuzz_installmentCoversPrincipal(uint256 principal, uint16 aprBps, uint8 termWeeks) public view {
        principal = bound(principal, 200_000_000, 2_500_000_000);
        aprBps = uint16(bound(aprBps, 0, 3600));
        termWeeks = uint8(bound(termWeeks, 2, 12));

        uint256 inst = h.weeklyInstallment(principal, aprBps, termWeeks);

        assertEq(inst % Limits.RUPIAH, 0, "multiple of 100");
        assertGe(inst * termWeeks, principal, "covers principal");
    }

    function test_weeklyInstallment_maxAprDoesNotRevert() public view {
        h.weeklyInstallment(2_500_000_000, 3600, 12);
        h.weeklyInstallment(200_000_000, 3600, 2);
    }

    // ---- daysPastDue ----

    function test_daysPastDue_notYetDue() public view {
        assertEq(h.daysPastDue(T, DUE, 8, 0, T + 7 days), 0);
    }

    function test_daysPastDue_firstInstallmentLate() public view {
        assertEq(h.daysPastDue(T, DUE, 8, 0, T + 10 days), 3);
    }

    function test_daysPastDue_firstPaidSecondNotDue() public view {
        assertEq(h.daysPastDue(T, DUE, 8, INSTALLMENT, T + 10 days), 0);
    }

    function test_daysPastDue_firstPaidSecondLate() public view {
        assertEq(h.daysPastDue(T, DUE, 8, INSTALLMENT, T + 20 days), 6);
    }

    function test_daysPastDue_fullyPaid() public view {
        assertEq(h.daysPastDue(T, DUE, 8, DUE, T + 999 days), 0);
    }

    function test_daysPastDue_zeroDueIsZero() public view {
        assertEq(h.daysPastDue(T, 0, 0, 0, T + 999 days), 0);
    }

    function test_daysPastDue_revertsOnZeroWeeks() public {
        vm.expectRevert(LoanMath.InvalidSchedule.selector);
        h.daysPastDue(T, DUE, 0, 0, T + 10 days);
    }

    // ---- interestPart ----

    function test_interestPart_reference() public view {
        assertEq(h.interestPart(INSTALLMENT, 9_129_600, DUE), 1_141_200);
    }

    function test_interestPart_zeroInterest() public view {
        assertEq(h.interestPart(123_456, 0, 1_000_000), 0);
    }

    function testFuzz_interestPartNeverExceedsAmount(uint128 amount, uint128 interest, uint128 extra) public view {
        uint256 totalDue = uint256(interest) + uint256(extra) + 1;
        uint256 amt = bound(amount, 0, totalDue);
        assertLe(h.interestPart(amt, interest, totalDue), amt);
    }
}
