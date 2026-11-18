// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {KoperasiPool} from "../src/KoperasiPool.sol";
import {PoolGovernance} from "../src/PoolGovernance.sol";
import {Loan} from "../src/interfaces/IKoperasiPool.sol";
import {Action, Grade, LoanStatus, MintKind, PoolParams, SignedApproval} from "../src/types/LokarthaTypes.sol";
import {Fixture} from "./utils/Fixture.sol";

contract KoperasiPoolServicingTest is Fixture {
    uint256 internal constant START_TIME = 1_800_000_000;
    /// @dev Rp50 million.
    uint256 internal constant POOL_FUNDS = 5_000_000_000;
    /// @dev Rp5 million, in token units.
    uint256 internal constant PRINCIPAL = 500_000_000;
    /// @dev Installment of Rp5 million, grade B, 8 weeks.
    uint256 internal constant INSTALLMENT = 63_641_200;
    uint256 internal constant TOTAL_DUE = 509_129_600;
    uint256 internal constant TOTAL_INTEREST = 9_129_600;
    bytes32 internal constant LOAN = keccak256("loan-1");
    bytes32 internal constant REASON = keccak256("reason-1");

    event LoanRepaid(
        bytes32 indexed loanId,
        uint256 amount,
        uint256 principalPart,
        uint256 interestPart,
        uint256 fee,
        bytes32 paymentRef
    );
    event LoanFullyRepaid(bytes32 indexed loanId);
    event LoanRestructured(bytes32 indexed loanId, uint8 newWeeks, uint256 scheduleDue, bytes32 reasonCommitment);
    event LoanDefaulted(bytes32 indexed loanId, uint256 daysPastDue);
    event LoanWrittenDown(bytes32 indexed loanId, uint256 amount, uint256 remainingPrincipal);

    /// @dev Default pool (no service fee) with `LOAN` active; the loan is disbursed at `START_TIME`.
    function setUp() public {
        vm.warp(START_TIME);
        deployAll();
        deposit(POOL_FUNDS, keccak256("deposit-1"));
        _activate(LOAN);
    }

    // -- repayment -------------------------------------------------------------

    function test_repay_eightInstallmentsWithServiceFee() public {
        _useFeePool();
        bytes32 loanId = keccak256("loan-fee");
        _activate(loanId);

        for (uint256 i = 0; i < 8; ++i) {
            vm.expectEmit(true, false, false, false);
            emit LoanRepaid(loanId, INSTALLMENT, 0, 0, 0, keccak256(abi.encode("pay", i)));
            repay(loanId, INSTALLMENT, keccak256(abi.encode("pay", i)));
            _assertEscrowInvariant();
        }

        assertEq(token.balanceOf(feeRecipientAddr), 912_960);
        assertEq(koperasiPool.idleCash(), 5_008_216_640);
        assertEq(koperasiPool.outstandingPrincipal(), 0);
        Loan memory loan = koperasiPool.getLoan(loanId);
        assertEq(uint8(loan.status), uint8(LoanStatus.Repaid));
        assertEq(loan.paid, TOTAL_DUE);
        assertEq(loan.principalRepaid, PRINCIPAL);

        vm.expectRevert(abi.encodeWithSelector(KoperasiPool.InvalidStatus.selector, LoanStatus.Repaid));
        repay(loanId, INSTALLMENT, keccak256("pay-9"));
    }

    function test_repay_splitsInterestProRataAndSendsFeeToRecipient() public {
        _useFeePool();
        bytes32 loanId = keccak256("loan-fee");
        _activate(loanId);

        uint256 interestPart = INSTALLMENT * TOTAL_INTEREST / TOTAL_DUE;
        uint256 fee = interestPart * 1000 / 10_000;
        bytes32 ref = keccak256("pay-1");
        vm.expectEmit(true, false, false, true);
        emit LoanRepaid(loanId, INSTALLMENT, INSTALLMENT - interestPart, interestPart, fee, ref);
        repay(loanId, INSTALLMENT, ref);

        Loan memory loan = koperasiPool.getLoan(loanId);
        assertEq(loan.paid, INSTALLMENT);
        assertEq(loan.paidSinceSchedule, INSTALLMENT);
        assertEq(loan.principalRepaid, INSTALLMENT - interestPart);
        assertEq(koperasiPool.outstandingPrincipal(), PRINCIPAL - (INSTALLMENT - interestPart));
        assertEq(token.balanceOf(feeRecipientAddr), fee);
        assertEq(koperasiPool.idleCash(), POOL_FUNDS - PRINCIPAL + INSTALLMENT - fee);
        _assertEscrowInvariant();
    }

    function test_repay_noFeeTransferWhenFeeIsZero() public {
        repay(LOAN, INSTALLMENT, keccak256("pay-1"));
        assertEq(token.balanceOf(feeRecipientAddr), 0);
        assertEq(koperasiPool.idleCash(), POOL_FUNDS - PRINCIPAL + INSTALLMENT);
        _assertEscrowInvariant();
    }

    function test_repay_inOnePaymentSettlesAndEmitsFullyRepaid() public {
        bytes32 ref = keccak256("pay-all");
        vm.expectEmit(true, false, false, true);
        emit LoanRepaid(LOAN, TOTAL_DUE, PRINCIPAL, TOTAL_INTEREST, 0, ref);
        vm.expectEmit(true, false, false, false);
        emit LoanFullyRepaid(LOAN);
        repay(LOAN, TOTAL_DUE, ref);

        assertEq(uint8(koperasiPool.getLoan(LOAN).status), uint8(LoanStatus.Repaid));
        assertEq(koperasiPool.outstandingPrincipal(), 0);
        _assertEscrowInvariant();
    }

    function test_repay_revertsAboveRemainingDue() public {
        repay(LOAN, TOTAL_DUE - 100, keccak256("pay-1"));
        vm.expectRevert(abi.encodeWithSelector(KoperasiPool.RepaymentExceedsDue.selector, 101, 100));
        repay(LOAN, 101, keccak256("pay-2"));
        // the exact remainder still goes through
        repay(LOAN, 100, keccak256("pay-3"));
        assertEq(uint8(koperasiPool.getLoan(LOAN).status), uint8(LoanStatus.Repaid));
    }

    function test_repay_revertsOnZeroAmount() public {
        vm.expectRevert(KoperasiPool.ZeroAmount.selector);
        repay(LOAN, 0, keccak256("pay-0"));
    }

    function test_repay_revertsForLoanNotYetActive() public {
        bytes32 submitted = keccak256("loan-submitted");
        vm.prank(operatorAddr);
        koperasiPool.submit(submitted, keccak256("application"), keccak256("consent"));
        vm.expectRevert(abi.encodeWithSelector(KoperasiPool.InvalidStatus.selector, LoanStatus.Submitted));
        repay(submitted, INSTALLMENT, keccak256("pay-1"));

        bytes32 approved = keccak256("loan-approved");
        originate(approved, Grade.B, PRINCIPAL, PRINCIPAL, 8);
        vm.expectRevert(abi.encodeWithSelector(KoperasiPool.InvalidStatus.selector, LoanStatus.Approved));
        repay(approved, INSTALLMENT, keccak256("pay-2"));
    }

    function test_repay_revertsForUnknownLoan() public {
        vm.expectRevert(KoperasiPool.UnknownLoan.selector);
        repay(keccak256("nope"), INSTALLMENT, keccak256("pay-1"));
    }

    function test_repay_revertsOnReusedPaymentRef() public {
        bytes32 ref = keccak256("pay-1");
        repay(LOAN, INSTALLMENT, ref);
        vm.expectRevert();
        repay(LOAN, INSTALLMENT, ref);
        assertEq(koperasiPool.getLoan(LOAN).paid, INSTALLMENT);
    }

    function test_repay_revertsForLoanOfAnotherPool() public {
        KoperasiPool poolA = koperasiPool;
        _useFeePool();
        bytes32 loanB = keccak256("loan-b");
        _activate(loanB);

        vm.expectRevert(KoperasiPool.UnknownLoan.selector);
        repayTo(address(poolA), loanB, INSTALLMENT, keccak256("pay-1"));
        assertEq(koperasiPool.getLoan(loanB).paid, 0);
    }

    function test_repay_worksWhilePoolPaused() public {
        vm.prank(pauserAddr);
        koperasiPool.pause();
        repay(LOAN, INSTALLMENT, keccak256("pay-1"));
        assertEq(koperasiPool.getLoan(LOAN).paid, INSTALLMENT);

        vm.prank(pauserAddr);
        factory.pauseAll();
        repay(LOAN, INSTALLMENT, keccak256("pay-2"));
        assertEq(koperasiPool.getLoan(LOAN).paid, 2 * INSTALLMENT);
        _assertEscrowInvariant();
    }

    function test_onMint_repaymentFromNonTokenReverts() public {
        vm.expectRevert(KoperasiPool.NotToken.selector);
        koperasiPool.onMint(INSTALLMENT, MintKind.Repayment, keccak256("pay-1"), LOAN);
    }

    // -- daysPastDue -----------------------------------------------------------

    function test_daysPastDue_zeroBeforeFirstDueDate() public {
        assertEq(koperasiPool.daysPastDue(LOAN), 0);
        vm.warp(START_TIME + 7 days);
        assertEq(koperasiPool.daysPastDue(LOAN), 0);
    }

    function test_daysPastDue_threeAfterTenDaysUnpaid() public {
        vm.warp(START_TIME + 10 days);
        assertEq(koperasiPool.daysPastDue(LOAN), 3);
    }

    function test_daysPastDue_zeroForNonServicingStatuses() public {
        assertEq(koperasiPool.daysPastDue(keccak256("nope")), 0);
        vm.warp(START_TIME + 10 days);
        repay(LOAN, TOTAL_DUE, keccak256("pay-all"));
        assertEq(koperasiPool.daysPastDue(LOAN), 0);
    }

    function test_daysPastDue_dropsWhenInstallmentPaid() public {
        vm.warp(START_TIME + 10 days);
        repay(LOAN, INSTALLMENT, keccak256("pay-1"));
        assertEq(koperasiPool.daysPastDue(LOAN), 0);
    }

    // -- restructure -----------------------------------------------------------

    function test_restructure_resetsScheduleAndKeepsTotalDue() public {
        repay(LOAN, INSTALLMENT, keccak256("pay-1"));
        vm.warp(START_TIME + 30 days);
        assertGt(koperasiPool.daysPastDue(LOAN), 0);

        vm.expectEmit(true, false, false, true);
        emit LoanRestructured(LOAN, 4, TOTAL_DUE - INSTALLMENT, REASON);
        _restructure(LOAN, 4, REASON);

        Loan memory loan = koperasiPool.getLoan(LOAN);
        assertEq(uint8(loan.status), uint8(LoanStatus.Restructured));
        assertEq(loan.restructureCount, 1);
        assertEq(loan.scheduleStart, START_TIME + 30 days);
        assertEq(loan.scheduleDue, TOTAL_DUE - INSTALLMENT);
        assertEq(loan.scheduleWeeks, 4);
        assertEq(loan.paidSinceSchedule, 0);
        assertEq(loan.totalDue, TOTAL_DUE);
        assertEq(loan.paid, INSTALLMENT);
        // ceil((509_129_600 - 63_641_200) / 4) = 111_372_100, already a multiple of 100
        assertEq(loan.weeklyInstallment, 111_372_100);
        assertEq(koperasiPool.daysPastDue(LOAN), 0);
    }

    function test_restructure_roundsInstallmentUpToWholeRupiah() public {
        vm.warp(START_TIME + 10 days);
        _restructure(LOAN, 11, REASON);
        // ceil(509_129_600 / 11) = 46_284_510, rounded up to a multiple of 100
        assertEq(koperasiPool.getLoan(LOAN).weeklyInstallment, 46_284_600);
    }

    function test_restructure_repaymentAfterwardsKeepsLoanRestructuredUntilPaid() public {
        vm.warp(START_TIME + 10 days);
        _restructure(LOAN, 4, REASON);
        repay(LOAN, 100_000_000, keccak256("pay-1"));
        assertEq(uint8(koperasiPool.getLoan(LOAN).status), uint8(LoanStatus.Restructured));
        repay(LOAN, TOTAL_DUE - 100_000_000, keccak256("pay-2"));
        assertEq(uint8(koperasiPool.getLoan(LOAN).status), uint8(LoanStatus.Repaid));
        assertEq(koperasiPool.outstandingPrincipal(), 0);
        _assertEscrowInvariant();
    }

    function test_restructure_revertsWhenNotPastDue() public {
        vm.warp(START_TIME + 7 days); // exactly due, 0 days past
        SignedApproval memory a = _officerApproval(Action.Restructure, LOAN, _restructureHash(4, REASON));
        vm.prank(operatorAddr);
        vm.expectRevert(abi.encodeWithSelector(KoperasiPool.RestructureNotAllowed.selector, 0));
        koperasiPool.restructure(LOAN, 4, REASON, a);
    }

    function test_restructure_allowedAtDay90RevertsAtDay91() public {
        vm.warp(START_TIME + 7 days + 91 days);
        SignedApproval memory a = _officerApproval(Action.Restructure, LOAN, _restructureHash(4, REASON));
        vm.prank(operatorAddr);
        vm.expectRevert(abi.encodeWithSelector(KoperasiPool.RestructureNotAllowed.selector, 91));
        koperasiPool.restructure(LOAN, 4, REASON, a);

        vm.warp(START_TIME + 7 days + 90 days);
        _restructure(LOAN, 4, REASON);
        assertEq(uint8(koperasiPool.getLoan(LOAN).status), uint8(LoanStatus.Restructured));
    }

    function test_restructure_thirdTimeReverts() public {
        vm.warp(START_TIME + 10 days);
        _restructure(LOAN, 4, REASON);
        vm.warp(vm.getBlockTimestamp() + 10 days);
        _restructure(LOAN, 4, REASON);
        assertEq(koperasiPool.getLoan(LOAN).restructureCount, 2);

        vm.warp(vm.getBlockTimestamp() + 10 days);
        SignedApproval memory a = _officerApproval(Action.Restructure, LOAN, _restructureHash(4, REASON));
        vm.prank(operatorAddr);
        vm.expectRevert(KoperasiPool.RestructureLimitReached.selector);
        koperasiPool.restructure(LOAN, 4, REASON, a);
    }

    function test_restructure_revertsOnInvalidInputs() public {
        vm.warp(START_TIME + 10 days);
        SignedApproval memory a = _officerApproval(Action.Restructure, LOAN, _restructureHash(1, REASON));
        vm.prank(operatorAddr);
        vm.expectRevert(KoperasiPool.InvalidTermWeeks.selector);
        koperasiPool.restructure(LOAN, 1, REASON, a);

        a = _officerApproval(Action.Restructure, LOAN, _restructureHash(13, REASON));
        vm.prank(operatorAddr);
        vm.expectRevert(KoperasiPool.InvalidTermWeeks.selector);
        koperasiPool.restructure(LOAN, 13, REASON, a);

        a = _officerApproval(Action.Restructure, LOAN, _restructureHash(4, bytes32(0)));
        vm.prank(operatorAddr);
        vm.expectRevert(KoperasiPool.ZeroCommitment.selector);
        koperasiPool.restructure(LOAN, 4, bytes32(0), a);
    }

    function test_restructure_revertsWhenApprovalBindsOtherParams() public {
        vm.warp(START_TIME + 10 days);
        SignedApproval memory a = _officerApproval(Action.Restructure, LOAN, _restructureHash(4, REASON));
        vm.prank(operatorAddr);
        vm.expectRevert();
        koperasiPool.restructure(LOAN, 5, REASON, a);
    }

    function test_restructure_revertsForNonOperatorAndWrongStatus() public {
        vm.warp(START_TIME + 10 days);
        SignedApproval memory a = _officerApproval(Action.Restructure, LOAN, _restructureHash(4, REASON));
        vm.expectRevert(KoperasiPool.NotOperator.selector);
        koperasiPool.restructure(LOAN, 4, REASON, a);

        bytes32 approved = keccak256("loan-approved");
        originate(approved, Grade.B, PRINCIPAL, PRINCIPAL, 8);
        a = _officerApproval(Action.Restructure, approved, _restructureHash(4, REASON));
        vm.prank(operatorAddr);
        vm.expectRevert(abi.encodeWithSelector(KoperasiPool.InvalidStatus.selector, LoanStatus.Approved));
        koperasiPool.restructure(approved, 4, REASON, a);
    }

    function test_restructure_worksWhilePaused() public {
        vm.warp(START_TIME + 10 days);
        vm.prank(pauserAddr);
        factory.pauseAll();
        _restructure(LOAN, 4, REASON);
        assertEq(uint8(koperasiPool.getLoan(LOAN).status), uint8(LoanStatus.Restructured));
    }

    // -- default ---------------------------------------------------------------

    function test_markDefault_revertsAtDay90() public {
        vm.warp(START_TIME + 7 days + 90 days);
        assertEq(koperasiPool.daysPastDue(LOAN), 90);
        SignedApproval memory a = _officerApproval(Action.MarkDefault, LOAN, bytes32(0));
        vm.prank(operatorAddr);
        vm.expectRevert(abi.encodeWithSelector(KoperasiPool.DefaultNotReached.selector, 90));
        koperasiPool.markDefault(LOAN, a);
    }

    function test_markDefault_succeedsAtDay91() public {
        vm.warp(START_TIME + 7 days + 91 days);
        vm.expectEmit(true, false, false, true);
        emit LoanDefaulted(LOAN, 91);
        _markDefault(LOAN);

        assertEq(uint8(koperasiPool.getLoan(LOAN).status), uint8(LoanStatus.Defaulted));
        assertEq(koperasiPool.daysPastDue(LOAN), 0);
        // principal stays outstanding until written down or recovered
        assertEq(koperasiPool.outstandingPrincipal(), PRINCIPAL);
    }

    function test_markDefault_worksForRestructuredLoanAndWhilePaused() public {
        vm.warp(START_TIME + 10 days);
        _restructure(LOAN, 4, REASON);
        vm.warp(vm.getBlockTimestamp() + 7 days + 91 days);
        vm.prank(pauserAddr);
        koperasiPool.pause();
        _markDefault(LOAN);
        assertEq(uint8(koperasiPool.getLoan(LOAN).status), uint8(LoanStatus.Defaulted));
    }

    function test_markDefault_revertsForNonOperatorAndWrongStatus() public {
        vm.warp(START_TIME + 7 days + 91 days);
        SignedApproval memory a = _officerApproval(Action.MarkDefault, LOAN, bytes32(0));
        vm.expectRevert(KoperasiPool.NotOperator.selector);
        koperasiPool.markDefault(LOAN, a);

        _markDefault(LOAN);
        a = _officerApproval(Action.MarkDefault, LOAN, bytes32(0));
        vm.prank(operatorAddr);
        vm.expectRevert(abi.encodeWithSelector(KoperasiPool.InvalidStatus.selector, LoanStatus.Defaulted));
        koperasiPool.markDefault(LOAN, a);
    }

    // -- write-down ------------------------------------------------------------

    function test_writeDown_partialThenRemainder() public {
        _defaultLoan(LOAN);

        vm.expectEmit(true, false, false, true);
        emit LoanWrittenDown(LOAN, 100_000_000, PRINCIPAL - 100_000_000);
        _writeDown(LOAN, 100_000_000);
        Loan memory loan = koperasiPool.getLoan(LOAN);
        assertEq(uint8(loan.status), uint8(LoanStatus.WrittenOff));
        assertEq(loan.writtenDown, 100_000_000);
        assertEq(koperasiPool.outstandingPrincipal(), PRINCIPAL - 100_000_000);

        _writeDown(LOAN, PRINCIPAL - 100_000_000);
        assertEq(koperasiPool.getLoan(LOAN).writtenDown, PRINCIPAL);
        assertEq(koperasiPool.outstandingPrincipal(), 0);
        // writing down moves no cash
        assertEq(koperasiPool.idleCash(), POOL_FUNDS - PRINCIPAL);
        _assertEscrowInvariant();
    }

    function test_writeDown_revertsAboveRemainingPrincipalOrZero() public {
        _defaultLoan(LOAN);
        SignedApproval memory a = _officerApproval(Action.WriteDown, LOAN, _amountHash(PRINCIPAL + 1));
        vm.prank(operatorAddr);
        vm.expectRevert(
            abi.encodeWithSelector(KoperasiPool.WriteDownExceedsPrincipal.selector, PRINCIPAL + 1, PRINCIPAL)
        );
        koperasiPool.writeDown(LOAN, PRINCIPAL + 1, a);

        a = _officerApproval(Action.WriteDown, LOAN, _amountHash(0));
        vm.prank(operatorAddr);
        vm.expectRevert(KoperasiPool.ZeroAmount.selector);
        koperasiPool.writeDown(LOAN, 0, a);

        _writeDown(LOAN, PRINCIPAL);
        a = _officerApproval(Action.WriteDown, LOAN, _amountHash(1));
        vm.prank(operatorAddr);
        vm.expectRevert(abi.encodeWithSelector(KoperasiPool.WriteDownExceedsPrincipal.selector, 1, 0));
        koperasiPool.writeDown(LOAN, 1, a);
    }

    function test_writeDown_revertsForActiveLoanAndNonOperator() public {
        SignedApproval memory a = _officerApproval(Action.WriteDown, LOAN, _amountHash(1));
        vm.prank(operatorAddr);
        vm.expectRevert(abi.encodeWithSelector(KoperasiPool.InvalidStatus.selector, LoanStatus.Active));
        koperasiPool.writeDown(LOAN, 1, a);

        _defaultLoan(LOAN);
        a = _officerApproval(Action.WriteDown, LOAN, _amountHash(1));
        vm.expectRevert(KoperasiPool.NotOperator.selector);
        koperasiPool.writeDown(LOAN, 1, a);
    }

    function test_writeDown_worksWhilePaused() public {
        _defaultLoan(LOAN);
        vm.prank(pauserAddr);
        factory.pauseAll();
        _writeDown(LOAN, 1);
        assertEq(koperasiPool.getLoan(LOAN).writtenDown, 1);
    }

    // -- recovery after default ------------------------------------------------

    function test_repay_afterDefaultReducesPrincipalFirstWithoutFee() public {
        _useFeePool();
        bytes32 loanId = keccak256("loan-fee");
        _activate(loanId);
        vm.warp(START_TIME + 7 days + 91 days);
        _markDefault(loanId);

        // 300M recovers principal only; the status stays Defaulted
        bytes32 ref1 = keccak256("rec-1");
        vm.expectEmit(true, false, false, true);
        emit LoanRepaid(loanId, 300_000_000, 300_000_000, 0, 0, ref1);
        repay(loanId, 300_000_000, ref1);
        assertEq(koperasiPool.outstandingPrincipal(), PRINCIPAL - 300_000_000);
        assertEq(uint8(koperasiPool.getLoan(loanId).status), uint8(LoanStatus.Defaulted));

        // the remaining 209_129_600: 200M principal, 9_129_600 surplus; still no fee
        bytes32 ref2 = keccak256("rec-2");
        vm.expectEmit(true, false, false, true);
        emit LoanRepaid(loanId, 209_129_600, 200_000_000, 9_129_600, 0, ref2);
        repay(loanId, 209_129_600, ref2);
        assertEq(koperasiPool.outstandingPrincipal(), 0);
        assertEq(token.balanceOf(feeRecipientAddr), 0);
        assertEq(koperasiPool.idleCash(), POOL_FUNDS - PRINCIPAL + TOTAL_DUE);
        assertEq(uint8(koperasiPool.getLoan(loanId).status), uint8(LoanStatus.Defaulted));
        _assertEscrowInvariant();
    }

    function test_repay_afterWriteDownReducesRemainingPrincipalThenSurplusIsCash() public {
        _defaultLoan(LOAN);
        _writeDown(LOAN, 100_000_000);

        repay(LOAN, 450_000_000, keccak256("rec-1"));

        Loan memory loan = koperasiPool.getLoan(LOAN);
        assertEq(uint8(loan.status), uint8(LoanStatus.WrittenOff));
        assertEq(loan.principalRepaid, 400_000_000);
        assertEq(loan.paid, 450_000_000);
        assertEq(koperasiPool.outstandingPrincipal(), 0);
        assertEq(koperasiPool.idleCash(), POOL_FUNDS - PRINCIPAL + 450_000_000);
        assertEq(token.balanceOf(feeRecipientAddr), 0);
        _assertEscrowInvariant();

        vm.expectRevert(
            abi.encodeWithSelector(KoperasiPool.RepaymentExceedsDue.selector, TOTAL_DUE, TOTAL_DUE - 450_000_000)
        );
        repay(LOAN, TOTAL_DUE, keccak256("rec-2"));
    }

    // -- helpers ---------------------------------------------------------------

    /// @dev Points the fixture at a second pool whose service fee is 10% of interest.
    function _useFeePool() private {
        PoolParams memory params = defaultParams();
        params.serviceFeeBps = 1000;
        vm.prank(adminAddr);
        (address poolAddr, address governanceAddr) = factory.createPool(
            keccak256("koperasi-2"), defaultSigners(), params, offRampAddr, feeRecipientAddr, WITHDRAWAL_ACCOUNT_REF
        );
        koperasiPool = KoperasiPool(poolAddr);
        poolGovernance = PoolGovernance(governanceAddr);
        deposit(POOL_FUNDS, keccak256("deposit-fee-pool"));
    }

    /// @dev Originates and disburses a Rp5 million, grade B, 8-week loan in the fixture pool.
    function _activate(bytes32 loanId) private {
        originate(loanId, Grade.B, PRINCIPAL, PRINCIPAL, 8);
        vm.prank(operatorAddr);
        koperasiPool.disburse(loanId, keccak256(abi.encode("payout", loanId)));
        assertEq(koperasiPool.getLoan(loanId).weeklyInstallment, INSTALLMENT);
        assertEq(koperasiPool.getLoan(loanId).totalDue, TOTAL_DUE);
    }

    function _defaultLoan(bytes32 loanId) private {
        vm.warp(START_TIME + 7 days + 91 days);
        _markDefault(loanId);
    }

    function _officerApproval(Action a, bytes32 subject, bytes32 paramsHash) private returns (SignedApproval memory) {
        return
            signApproval(
                officerPk, address(poolGovernance), address(koperasiPool), a, subject, paramsHash, freshNonce()
            );
    }

    function _restructureHash(uint8 newWeeks, bytes32 reason) private pure returns (bytes32) {
        return keccak256(abi.encode(newWeeks, reason));
    }

    function _amountHash(uint256 amount) private pure returns (bytes32) {
        return keccak256(abi.encode(amount));
    }

    function _restructure(bytes32 loanId, uint8 newWeeks, bytes32 reason) private {
        SignedApproval memory a = _officerApproval(Action.Restructure, loanId, _restructureHash(newWeeks, reason));
        vm.prank(operatorAddr);
        koperasiPool.restructure(loanId, newWeeks, reason, a);
    }

    function _markDefault(bytes32 loanId) private {
        SignedApproval memory a = _officerApproval(Action.MarkDefault, loanId, bytes32(0));
        vm.prank(operatorAddr);
        koperasiPool.markDefault(loanId, a);
    }

    function _writeDown(bytes32 loanId, uint256 amount) private {
        SignedApproval memory a = _officerApproval(Action.WriteDown, loanId, _amountHash(amount));
        vm.prank(operatorAddr);
        koperasiPool.writeDown(loanId, amount, a);
    }

    /// @dev Invariant 1: the pool's token balance equals idle cash plus pending withdrawals.
    function _assertEscrowInvariant() private view {
        assertEq(token.balanceOf(address(koperasiPool)), koperasiPool.idleCash() + koperasiPool.pendingWithdrawals());
    }
}
