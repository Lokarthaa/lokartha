// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Test} from "forge-std/Test.sol";
import {LoanMath} from "../src/libraries/LoanMath.sol";
import {Limits} from "../src/types/LokarthaTypes.sol";

/// @dev Exposes the internal LoanMath functions so tests can call and expect reverts.
contract LoanMathHarness {
    function monthlyInstallment(uint256 principal, uint16 aprBps, uint8 termMonths) external pure returns (uint256) {
        return LoanMath.monthlyInstallment(principal, aprBps, termMonths);
    }

    function daysPastDue(
        uint256 scheduleStart,
        uint256 scheduleDue,
        uint8 scheduleMonths,
        uint256 paidSinceSchedule,
        uint256 nowTs
    ) external pure returns (uint256) {
        return LoanMath.daysPastDue(scheduleStart, scheduleDue, scheduleMonths, paidSinceSchedule, nowTs);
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

    // ---- monthlyInstallment: reference values from exact rational arithmetic ----

    function test_monthlyInstallment_knownValue() public view {
        // Annuity at 1% a month over 12 months on Rp10.000.000, rounded up to whole Rupiah.
        assertEq(h.monthlyInstallment(1_000_000_000, 1200, 12), 88_848_800);
    }

    function test_monthlyInstallment_reference() public view {
        assertEq(h.monthlyInstallment(500_000_000, 750, 6), 85_165_800);
        assertEq(h.monthlyInstallment(200_000_000, 1200, 3), 68_004_500);
        assertEq(h.monthlyInstallment(2_500_000_000, 900, 36), 79_499_400);
    }

    function test_monthlyInstallment_revertsOnTermOutOfRange() public {
        vm.expectRevert(LoanMath.InvalidTerm.selector);
        h.monthlyInstallment(500_000_000, 900, 2);
        vm.expectRevert(LoanMath.InvalidTerm.selector);
        h.monthlyInstallment(500_000_000, 900, 37);
        vm.expectRevert(LoanMath.InvalidTerm.selector);
        h.monthlyInstallment(500_000_000, 900, 0);
    }

    function test_monthlyInstallment_acceptsTermBounds() public view {
        h.monthlyInstallment(500_000_000, 900, 3);
        h.monthlyInstallment(500_000_000, 900, 36);
    }

    function test_monthlyInstallment_revertsOnAprOutOfRange() public {
        vm.expectRevert(LoanMath.InvalidApr.selector);
        h.monthlyInstallment(500_000_000, 749, 6);
        vm.expectRevert(LoanMath.InvalidApr.selector);
        h.monthlyInstallment(500_000_000, 1201, 6);
        vm.expectRevert(LoanMath.InvalidApr.selector);
        h.monthlyInstallment(500_000_000, 0, 6);
    }

    function test_monthlyInstallment_acceptsAprBounds() public view {
        h.monthlyInstallment(500_000_000, 750, 6);
        h.monthlyInstallment(500_000_000, 1200, 6);
    }

    function testFuzz_installmentCoversPrincipal(uint256 principal, uint16 aprBps, uint8 termMonths) public view {
        principal = bound(principal, 200_000_000, 2_500_000_000);
        aprBps = uint16(bound(aprBps, Limits.MIN_APR_BPS, Limits.MAX_APR_BPS));
        termMonths = uint8(bound(termMonths, Limits.MIN_MONTHS, Limits.MAX_MONTHS));

        uint256 inst = h.monthlyInstallment(principal, aprBps, termMonths);

        assertEq(inst % Limits.RUPIAH, 0, "multiple of 100");
        assertGe(inst * termMonths, principal, "covers principal");
    }

    function test_monthlyInstallment_extremesDoNotRevert() public view {
        h.monthlyInstallment(2_500_000_000, 1200, 36);
        h.monthlyInstallment(2_500_000_000, 750, 36);
        h.monthlyInstallment(200_000_000, 1200, 3);
    }

    // ---- daysPastDue: installment k is due at start + k * 30 days ----

    function test_daysPastDue_notYetDue() public view {
        assertEq(h.daysPastDue(T, DUE, 8, 0, T + 30 days), 0);
    }

    function test_daysPastDue_fiveDaysLate() public view {
        assertEq(h.daysPastDue(T, DUE, 8, 0, T + 35 days), 5);
    }

    function test_daysPastDue_firstPaidSecondNotDue() public view {
        assertEq(h.daysPastDue(T, DUE, 8, INSTALLMENT, T + 40 days), 0);
    }

    function test_daysPastDue_firstPaidSecondLate() public view {
        assertEq(h.daysPastDue(T, DUE, 8, INSTALLMENT, T + 66 days), 6);
    }

    function test_daysPastDue_fullyPaid() public view {
        assertEq(h.daysPastDue(T, DUE, 8, DUE, T + 999 days), 0);
    }

    function test_daysPastDue_zeroDueIsZero() public view {
        assertEq(h.daysPastDue(T, 0, 0, 0, T + 999 days), 0);
    }

    function test_daysPastDue_revertsOnZeroMonths() public {
        vm.expectRevert(LoanMath.InvalidSchedule.selector);
        h.daysPastDue(T, DUE, 0, 0, T + 40 days);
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
