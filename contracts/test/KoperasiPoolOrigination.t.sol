// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {KoperasiPool} from "../src/KoperasiPool.sol";
import {KoperasiPoolFactory} from "../src/KoperasiPoolFactory.sol";
import {PoolGovernance} from "../src/PoolGovernance.sol";
import {ApproveInput, Loan} from "../src/interfaces/IKoperasiPool.sol";
import {
    Action,
    Grade,
    Limits,
    LoanStatus,
    MintKind,
    Score,
    SignedApproval,
    Signers
} from "../src/types/LokarthaTypes.sol";
import {Fixture} from "./utils/Fixture.sol";

contract KoperasiPoolOriginationTest is Fixture {
    uint256 internal constant START_TIME = 1_800_000_000;
    /// @dev Rp50 million.
    uint256 internal constant POOL_FUNDS = 5_000_000_000;
    /// @dev Rp5 million, in token units.
    uint256 internal constant FIVE_MILLION = 500_000_000;
    bytes32 internal constant LOAN = keccak256("loan-1");
    bytes32 internal constant OFF_RAMP_REF = keccak256("payout-1");

    event LoanSubmitted(bytes32 indexed loanId, bytes32 applicationCommitment, bytes32 consentCommitment);
    event ReviewStarted(bytes32 indexed loanId);
    event LoanApproved(bytes32 indexed loanId, uint256 principal, uint8 termMonths, uint16 aprBps, bool isOverride);
    event LoanRejected(bytes32 indexed loanId, bytes32 decisionCommitment);
    event ReverificationRequested(bytes32 indexed loanId, bytes32 reasonCommitment);
    event TermsConfirmed(bytes32 indexed loanId, bytes32 termsCommitment);
    event LoanCancelled(bytes32 indexed loanId);
    event LoanDisbursed(bytes32 indexed loanId, uint256 principal, uint256 totalDue, bytes32 offRampRef);

    /// @dev Inputs of one `approve` call, mutable by the tests before it is signed.
    struct Draft {
        bytes32 loanId;
        ApproveInput input;
        Score score;
        bytes32[] ids;
    }

    function setUp() public {
        vm.warp(START_TIME);
        deployAll();
        deposit(POOL_FUNDS, keccak256("deposit-1"));
    }

    // -- happy path ------------------------------------------------------------

    function test_flow_submitReviewApproveConfirmDisburse() public {
        vm.startPrank(operatorAddr);
        vm.expectEmit(true, false, false, true);
        emit LoanSubmitted(LOAN, keccak256("application"), keccak256("consent"));
        koperasiPool.submit(LOAN, keccak256("application"), keccak256("consent"));
        assertEq(uint8(koperasiPool.getLoan(LOAN).status), uint8(LoanStatus.Submitted));

        vm.expectEmit(true, false, false, false);
        emit ReviewStarted(LOAN);
        koperasiPool.startReview(LOAN, _approval(officerPk, Action.StartReview, LOAN, bytes32(0)));
        assertEq(uint8(koperasiPool.getLoan(LOAN).status), uint8(LoanStatus.UnderReview));
        vm.stopPrank();

        Draft memory d = _draft(LOAN, FIVE_MILLION, 8, Grade.B);
        vm.expectEmit(true, false, false, true);
        emit LoanApproved(LOAN, FIVE_MILLION, 8, 1050, false);
        _approve(d);
        Loan memory loan = koperasiPool.getLoan(LOAN);
        assertEq(uint8(loan.status), uint8(LoanStatus.Approved));
        assertEq(uint8(loan.grade), uint8(Grade.B));
        assertEq(loan.aprBps, 1050);
        assertEq(loan.termMonths, 8);
        assertEq(loan.principal, FIVE_MILLION);
        assertEq(loan.recommendedLimit, FIVE_MILLION);
        assertEq(loan.featureCommitment, d.score.featureCommitment);
        assertEq(loan.attestationsHash, d.score.attestationsHash);
        assertEq(loan.decisionCommitment, d.input.decisionCommitment);
        assertEq(loan.termsCommitment, bytes32(0));

        vm.expectEmit(true, false, false, true);
        emit TermsConfirmed(LOAN, keccak256("terms"));
        vm.prank(operatorAddr);
        koperasiPool.confirmTerms(LOAN, keccak256("terms"));
        assertEq(koperasiPool.getLoan(LOAN).termsCommitment, keccak256("terms"));

        vm.expectEmit(true, false, false, true);
        emit LoanDisbursed(LOAN, FIVE_MILLION, 519_888_000, OFF_RAMP_REF);
        vm.prank(operatorAddr);
        koperasiPool.disburse(LOAN, OFF_RAMP_REF);

        loan = koperasiPool.getLoan(LOAN);
        assertEq(uint8(loan.status), uint8(LoanStatus.Active));
        assertEq(loan.totalDue, 519_888_000);
        assertEq(loan.monthlyInstallment, 519_888_000 / 8);
        assertEq(loan.totalInterest, 519_888_000 - FIVE_MILLION);
        assertEq(loan.disbursedAt, START_TIME);
        assertEq(loan.scheduleStart, START_TIME);
        assertEq(loan.scheduleMonths, 8);
        assertEq(loan.scheduleDue, 519_888_000);
        assertEq(koperasiPool.idleCash(), 4_500_000_000);
        assertEq(koperasiPool.outstandingPrincipal(), FIVE_MILLION);
        assertEq(koperasiPool.poolValue(), POOL_FUNDS);
        assertEq(token.balanceOf(offRampAddr), FIVE_MILLION);
        assertEq(token.balanceOf(address(koperasiPool)), 4_500_000_000);
    }

    function test_originate_leavesLoanApprovedWithTermsConfirmed() public {
        originate(LOAN, Grade.A, FIVE_MILLION, FIVE_MILLION, 4);
        Loan memory loan = koperasiPool.getLoan(LOAN);
        assertEq(uint8(loan.status), uint8(LoanStatus.Approved));
        assertEq(loan.aprBps, 900);
        assertEq(loan.termsCommitment, keccak256("terms"));
    }

    function test_approve_flagsOverrideAboveRecommendedLimit() public {
        _submitAndReview(LOAN);
        Draft memory d = _draft(LOAN, 600_000_000, 8, Grade.C);
        d.score.recommendedLimit = FIVE_MILLION;
        vm.expectEmit(true, false, false, true);
        emit LoanApproved(LOAN, 600_000_000, 8, 1200, true);
        _approve(d);
    }

    function test_approve_aboveSingleApprovalLimitNeedsManager() public {
        deposit(POOL_FUNDS, keccak256("deposit-2"));
        _submitAndReview(LOAN);
        Draft memory d = _draft(LOAN, 1_500_000_000, 8, Grade.A);
        d.score.recommendedLimit = 1_500_000_000;
        bytes32 paramsHash = _paramsHash(d);
        SignedApproval[] memory officerOnly = new SignedApproval[](1);
        officerOnly[0] = _approval(officerPk, Action.Approve, LOAN, paramsHash);
        _expectApproveRevert(d, officerOnly, PoolGovernance.ApprovalCountMismatch.selector);

        SignedApproval[] memory both = new SignedApproval[](2);
        both[0] = _approval(officerPk, Action.Approve, LOAN, paramsHash);
        both[1] = _approval(managerPk, Action.Approve, LOAN, paramsHash);
        _approveWith(d, both);
        assertEq(uint8(koperasiPool.getLoan(LOAN).status), uint8(LoanStatus.Approved));
    }

    function test_approve_atSingleApprovalLimitNeedsOnlyOfficer() public {
        deposit(POOL_FUNDS, keccak256("deposit-2"));
        _submitAndReview(LOAN);
        Draft memory d = _draft(LOAN, 1_000_000_000, 8, Grade.A);
        d.score.recommendedLimit = 1_000_000_000;
        _approve(d);
        assertEq(uint8(koperasiPool.getLoan(LOAN).status), uint8(LoanStatus.Approved));
    }

    // -- approve checks --------------------------------------------------------

    function test_approve_revertsWhenScoreIsForAnotherApplication() public {
        _submitAndReview(LOAN);
        Draft memory d = _draft(LOAN, FIVE_MILLION, 8, Grade.B);
        d.score.applicationRef = keccak256("other");
        _expectApproveRevert(d, _approvals(d), KoperasiPool.ScoreApplicationMismatch.selector);
    }

    function test_approve_revertsOnExpiredScore() public {
        _submitAndReview(LOAN);
        Draft memory d = _draft(LOAN, FIVE_MILLION, 8, Grade.B);
        vm.warp(d.score.deadline + 1);
        _expectApproveRevert(
            d, _approvals(d), abi.encodeWithSelector(KoperasiPoolFactory.ScoreExpired.selector, d.score.deadline)
        );
    }

    function test_approve_revertsOnForgedScoreSignature() public {
        _submitAndReview(LOAN);
        Draft memory d = _draft(LOAN, FIVE_MILLION, 8, Grade.B);
        bytes memory forged = signScore(strangerPk, address(factory), d.score);
        SignedApproval[] memory approvals = _approvals(d);
        vm.prank(operatorAddr);
        vm.expectRevert(KoperasiPoolFactory.InvalidScoreSignature.selector);
        koperasiPool.approve(LOAN, d.input, d.score, forged, d.ids, approvals);
    }

    function test_approve_revertsWhenScoreNonceReused() public {
        _submitAndReview(LOAN);
        Draft memory d = _draft(LOAN, FIVE_MILLION, 8, Grade.B);
        // Another loan of this pool burns the same scorer nonce first.
        _submitAndReview(keccak256("loan-2"));
        Draft memory other = _draft(keccak256("loan-2"), FIVE_MILLION, 8, Grade.B);
        other.score.nonce = d.score.nonce;
        _approve(other);
        _expectApproveRevert(
            d, _approvals(d), abi.encodeWithSelector(KoperasiPoolFactory.ScoreNonceUsed.selector, d.score.nonce)
        );
    }

    function test_approve_revertsForGradeD() public {
        _submitAndReview(LOAN);
        Draft memory d = _draft(LOAN, FIVE_MILLION, 8, Grade.D);
        _expectApproveRevert(d, _approvals(d), KoperasiPool.GradeDeclined.selector);
    }

    function test_approve_revertsWhenAttestationsHashDiffers() public {
        _submitAndReview(LOAN);
        Draft memory d = _draft(LOAN, FIVE_MILLION, 8, Grade.B);
        d.score.attestationsHash = keccak256("something else");
        _expectApproveRevert(d, _approvals(d), KoperasiPool.AttestationsHashMismatch.selector);
    }

    function test_approve_revertsWithoutAttestations() public {
        _submitAndReview(LOAN);
        Draft memory d = _draft(LOAN, FIVE_MILLION, 8, Grade.B);
        d.ids = new bytes32[](0);
        d.score.attestationsHash = keccak256(abi.encodePacked(d.ids));
        _expectApproveRevert(d, _approvals(d), KoperasiPool.NoAttestations.selector);
    }

    function test_approve_revertsWhenAttestationBelongsToAnotherApplication() public {
        _submitAndReview(LOAN);
        Draft memory d = _draft(LOAN, FIVE_MILLION, 8, Grade.B);
        bytes32 foreign = recordAttestation(keccak256("other-application"), keccak256("foreign-nullifier"));
        d.ids[0] = foreign;
        d.score.attestationsHash = keccak256(abi.encodePacked(d.ids));
        _expectApproveRevert(
            d, _approvals(d), abi.encodeWithSelector(KoperasiPool.AttestationInvalid.selector, foreign)
        );
    }

    function test_approve_revertsWhenAttestationUnknown() public {
        _submitAndReview(LOAN);
        Draft memory d = _draft(LOAN, FIVE_MILLION, 8, Grade.B);
        d.ids[0] = keccak256("never-recorded");
        d.score.attestationsHash = keccak256(abi.encodePacked(d.ids));
        _expectApproveRevert(
            d, _approvals(d), abi.encodeWithSelector(KoperasiPool.AttestationInvalid.selector, d.ids[0])
        );
    }

    function test_approve_revertsWhenAttestationExpired() public {
        _submitAndReview(LOAN);
        Draft memory d = _draft(LOAN, FIVE_MILLION, 8, Grade.B);
        vm.warp(START_TIME + 31 days);
        d.score.deadline = vm.getBlockTimestamp() + 1 hours;
        _expectApproveRevert(
            d, _approvals(d), abi.encodeWithSelector(KoperasiPool.AttestationInvalid.selector, d.ids[0])
        );
    }

    function test_approve_revertsOnTermOutsideRange() public {
        _submitAndReview(LOAN);
        Draft memory d = _draft(LOAN, FIVE_MILLION, 2, Grade.B);
        _expectApproveRevert(d, _approvals(d), KoperasiPool.InvalidTermMonths.selector);
        d = _draft(LOAN, FIVE_MILLION, 37, Grade.B);
        _expectApproveRevert(d, _approvals(d), KoperasiPool.InvalidTermMonths.selector);
    }

    function test_approve_acceptsTermBounds() public {
        _submitAndReview(LOAN);
        _submitAndReview(keccak256("loan-2"));
        _approve(_draft(LOAN, FIVE_MILLION, 3, Grade.B));
        _approve(_draft(keccak256("loan-2"), FIVE_MILLION, 36, Grade.B));
    }

    function test_approve_revertsOnPrincipalOutsideRange() public {
        deposit(POOL_FUNDS * 10, keccak256("deposit-big"));
        _submitAndReview(LOAN);
        Draft memory d = _draft(LOAN, 199_999_999, 8, Grade.B);
        d.score.recommendedLimit = 5_000_000_000;
        _expectApproveRevert(d, _approvals(d), KoperasiPool.PrincipalOutOfRange.selector);
        d = _draft(LOAN, 2_500_000_001, 8, Grade.B);
        d.score.recommendedLimit = 5_000_000_000;
        _expectApproveRevert(d, _approvals(d), KoperasiPool.PrincipalOutOfRange.selector);
    }

    function test_approve_revertsAboveOverrideLimit() public {
        _submitAndReview(LOAN);
        // 120% of 5,000,000 is exactly 6,000,000.
        Draft memory d = _draft(LOAN, 600_000_001, 8, Grade.B);
        d.score.recommendedLimit = FIVE_MILLION;
        _expectApproveRevert(d, _approvals(d), KoperasiPool.ExceedsOverrideLimit.selector);
    }

    function test_approve_revertsAbovePoolLimit() public {
        _submitAndReview(LOAN);
        // Pool value is Rp50 million, so the cap is 20% = Rp10 million.
        Draft memory d = _draft(LOAN, 1_000_000_001, 8, Grade.B);
        d.score.recommendedLimit = 2_000_000_000;
        _expectApproveRevert(d, _approvals(d), KoperasiPool.ExceedsPoolLimit.selector);
    }

    function test_approve_revertsWhenApprovalCoversOtherTerms() public {
        _submitAndReview(LOAN);
        Draft memory d = _draft(LOAN, FIVE_MILLION, 8, Grade.B);
        SignedApproval[] memory approvals = new SignedApproval[](1);
        approvals[0] = _approval(
            officerPk,
            Action.Approve,
            LOAN,
            keccak256(abi.encode(FIVE_MILLION, uint8(8), d.input.decisionCommitment, bytes32(uint256(1))))
        );
        _expectApproveRevert(
            d, approvals, abi.encodeWithSelector(PoolGovernance.InvalidSignature.selector, vm.addr(officerPk))
        );
    }

    function test_approve_revertsWithoutApprovals() public {
        _submitAndReview(LOAN);
        Draft memory d = _draft(LOAN, FIVE_MILLION, 8, Grade.B);
        _expectApproveRevert(d, new SignedApproval[](0), PoolGovernance.NoApprovals.selector);
    }

    function test_approve_revertsWhenSignerIsNotAnOfficer() public {
        _submitAndReview(LOAN);
        Draft memory d = _draft(LOAN, FIVE_MILLION, 8, Grade.B);
        SignedApproval[] memory approvals = new SignedApproval[](1);
        approvals[0] = _approval(strangerPk, Action.Approve, LOAN, _paramsHash(d));
        _expectApproveRevert(
            d, approvals, abi.encodeWithSelector(PoolGovernance.SignerNotRegistered.selector, stranger)
        );
    }

    function test_approve_revertsOnZeroDecisionCommitment() public {
        _submitAndReview(LOAN);
        Draft memory d = _draft(LOAN, FIVE_MILLION, 8, Grade.B);
        d.input.decisionCommitment = bytes32(0);
        _expectApproveRevert(d, _approvals(d), KoperasiPool.ZeroCommitment.selector);
    }

    // -- submit ----------------------------------------------------------------

    function test_submit_revertsOnReusedApplicationRef() public {
        _submit(LOAN);
        vm.prank(operatorAddr);
        vm.expectRevert(abi.encodeWithSelector(KoperasiPoolFactory.LoanIdUsed.selector, LOAN));
        koperasiPool.submit(LOAN, keccak256("application"), keccak256("consent"));
    }

    function test_submit_revertsWhenRefUsedInAnotherPool() public {
        vm.prank(adminAddr);
        (address otherPool,) = factory.createPool(
            keccak256("koperasi-2"),
            defaultSigners(),
            defaultParams(),
            offRampAddr,
            feeRecipientAddr,
            WITHDRAWAL_ACCOUNT_REF
        );
        vm.prank(operatorAddr);
        KoperasiPool(otherPool).submit(LOAN, keccak256("application"), keccak256("consent"));

        vm.prank(operatorAddr);
        vm.expectRevert(abi.encodeWithSelector(KoperasiPoolFactory.LoanIdUsed.selector, LOAN));
        koperasiPool.submit(LOAN, keccak256("application"), keccak256("consent"));
    }

    function test_submit_revertsOnZeroArguments() public {
        vm.startPrank(operatorAddr);
        vm.expectRevert(KoperasiPoolFactory.ZeroLoanId.selector);
        koperasiPool.submit(bytes32(0), keccak256("application"), keccak256("consent"));
        vm.expectRevert(KoperasiPool.ZeroCommitment.selector);
        koperasiPool.submit(LOAN, bytes32(0), keccak256("consent"));
        vm.expectRevert(KoperasiPool.ZeroCommitment.selector);
        koperasiPool.submit(LOAN, keccak256("application"), bytes32(0));
        vm.stopPrank();
    }

    // -- review, reject, reverify, cancel --------------------------------------

    function test_startReview_revertsWithWrongApprovalAction() public {
        _submit(LOAN);
        SignedApproval memory wrong = _approval(officerPk, Action.Reject, LOAN, bytes32(0));
        vm.prank(operatorAddr);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.InvalidSignature.selector, officer));
        koperasiPool.startReview(LOAN, wrong);
    }

    function test_startReview_revertsWhenNotSubmitted() public {
        _submitAndReview(LOAN);
        _expectStartReviewRevert(LOAN, LoanStatus.UnderReview);
        _expectStartReviewRevert(keccak256("unknown"), LoanStatus.None);
    }

    function test_reject_fromSubmittedAndUnderReview() public {
        _submit(LOAN);
        bytes32 decision = keccak256("rejected");
        SignedApproval memory a = _approval(officerPk, Action.Reject, LOAN, keccak256(abi.encode(decision)));
        vm.expectEmit(true, false, false, true);
        emit LoanRejected(LOAN, decision);
        vm.prank(operatorAddr);
        koperasiPool.reject(LOAN, decision, a);
        assertEq(uint8(koperasiPool.getLoan(LOAN).status), uint8(LoanStatus.Rejected));

        bytes32 second = keccak256("loan-2");
        _submitAndReview(second);
        a = _approval(officerPk, Action.Reject, second, keccak256(abi.encode(decision)));
        vm.prank(operatorAddr);
        koperasiPool.reject(second, decision, a);
        assertEq(uint8(koperasiPool.getLoan(second).status), uint8(LoanStatus.Rejected));
    }

    function test_reject_revertsFromApprovedAndOnZeroCommitment() public {
        originate(LOAN, Grade.B, FIVE_MILLION, FIVE_MILLION, 8);
        bytes32 decision = keccak256("rejected");
        SignedApproval memory a = _approval(officerPk, Action.Reject, LOAN, keccak256(abi.encode(decision)));
        vm.prank(operatorAddr);
        vm.expectRevert(abi.encodeWithSelector(KoperasiPool.InvalidStatus.selector, LoanStatus.Approved));
        koperasiPool.reject(LOAN, decision, a);

        _submit(keccak256("loan-2"));
        vm.prank(operatorAddr);
        vm.expectRevert(KoperasiPool.ZeroCommitment.selector);
        koperasiPool.reject(keccak256("loan-2"), bytes32(0), a);
    }

    function test_requestReverification_emitsAndKeepsStatus() public {
        _submitAndReview(LOAN);
        bytes32 reason = keccak256("blurry statement");
        SignedApproval memory a = _approval(officerPk, Action.Reverify, LOAN, keccak256(abi.encode(reason)));
        vm.expectEmit(true, false, false, true);
        emit ReverificationRequested(LOAN, reason);
        vm.prank(operatorAddr);
        koperasiPool.requestReverification(LOAN, reason, a);
        assertEq(uint8(koperasiPool.getLoan(LOAN).status), uint8(LoanStatus.UnderReview));
    }

    function test_requestReverification_revertsOutsideReviewOrWithZeroReason() public {
        _submit(LOAN);
        bytes32 reason = keccak256("blurry statement");
        SignedApproval memory a = _approval(officerPk, Action.Reverify, LOAN, keccak256(abi.encode(reason)));
        vm.startPrank(operatorAddr);
        vm.expectRevert(abi.encodeWithSelector(KoperasiPool.InvalidStatus.selector, LoanStatus.Submitted));
        koperasiPool.requestReverification(LOAN, reason, a);
        vm.stopPrank();

        _submitAndReview(keccak256("loan-2"));
        vm.prank(operatorAddr);
        vm.expectRevert(KoperasiPool.ZeroCommitment.selector);
        koperasiPool.requestReverification(keccak256("loan-2"), bytes32(0), a);
    }

    function test_cancel_onlyFromApproved() public {
        _submitAndReview(LOAN);
        SignedApproval memory a = _approval(officerPk, Action.Cancel, LOAN, bytes32(0));
        vm.prank(operatorAddr);
        vm.expectRevert(abi.encodeWithSelector(KoperasiPool.InvalidStatus.selector, LoanStatus.UnderReview));
        koperasiPool.cancel(LOAN, a);

        bytes32 second = keccak256("loan-2");
        originate(second, Grade.B, FIVE_MILLION, FIVE_MILLION, 8);
        a = _approval(officerPk, Action.Cancel, second, bytes32(0));
        vm.expectEmit(true, false, false, false);
        emit LoanCancelled(second);
        vm.prank(operatorAddr);
        koperasiPool.cancel(second, a);
        assertEq(uint8(koperasiPool.getLoan(second).status), uint8(LoanStatus.Cancelled));
    }

    // -- confirm terms ---------------------------------------------------------

    function test_confirmTerms_revertsOutsideApproved() public {
        _submitAndReview(LOAN);
        vm.prank(operatorAddr);
        vm.expectRevert(abi.encodeWithSelector(KoperasiPool.InvalidStatus.selector, LoanStatus.UnderReview));
        koperasiPool.confirmTerms(LOAN, keccak256("terms"));
    }

    function test_confirmTerms_revertsWhenAlreadySetOrZero() public {
        _submitAndReview(LOAN);
        _approve(_draft(LOAN, FIVE_MILLION, 8, Grade.B));
        vm.startPrank(operatorAddr);
        vm.expectRevert(KoperasiPool.ZeroCommitment.selector);
        koperasiPool.confirmTerms(LOAN, bytes32(0));
        koperasiPool.confirmTerms(LOAN, keccak256("terms"));
        vm.expectRevert(KoperasiPool.TermsAlreadyConfirmed.selector);
        koperasiPool.confirmTerms(LOAN, keccak256("other terms"));
        vm.stopPrank();
    }

    // -- disburse --------------------------------------------------------------

    function test_disburse_revertsWhenUnderReview() public {
        _submitAndReview(LOAN);
        vm.prank(operatorAddr);
        vm.expectRevert(abi.encodeWithSelector(KoperasiPool.InvalidStatus.selector, LoanStatus.UnderReview));
        koperasiPool.disburse(LOAN, OFF_RAMP_REF);
    }

    function test_disburse_revertsWithoutConfirmedTerms() public {
        _submitAndReview(LOAN);
        _approve(_draft(LOAN, FIVE_MILLION, 8, Grade.B));
        vm.prank(operatorAddr);
        vm.expectRevert(KoperasiPool.TermsNotConfirmed.selector);
        koperasiPool.disburse(LOAN, OFF_RAMP_REF);
    }

    function test_disburse_revertsTwiceAndAfterCancel() public {
        originate(LOAN, Grade.B, FIVE_MILLION, FIVE_MILLION, 8);
        vm.startPrank(operatorAddr);
        koperasiPool.disburse(LOAN, OFF_RAMP_REF);
        vm.expectRevert(abi.encodeWithSelector(KoperasiPool.InvalidStatus.selector, LoanStatus.Active));
        koperasiPool.disburse(LOAN, OFF_RAMP_REF);
        vm.stopPrank();
    }

    function test_disburse_revertsWhenIdleCashIsShort() public {
        // Five Rp10 million loans take all of the Rp50 million. Pool value stays Rp50 million, so a sixth,
        // approved against the same value, finds no idle cash left.
        bytes32[6] memory ids;
        for (uint256 i = 0; i < 6; ++i) {
            ids[i] = keccak256(abi.encode("bulk", i));
            originate(ids[i], Grade.A, 1_000_000_000, i < 5 ? 1_000_000_000 : 200_000_000, 8);
        }
        vm.startPrank(operatorAddr);
        for (uint256 i = 0; i < 5; ++i) {
            koperasiPool.disburse(ids[i], keccak256(abi.encode("payout", i)));
        }
        assertEq(koperasiPool.idleCash(), 0);
        vm.expectRevert(KoperasiPool.InsufficientIdleCash.selector);
        koperasiPool.disburse(ids[5], OFF_RAMP_REF);
        vm.stopPrank();
    }

    function test_disburse_atExactlyApprovalTtlSucceeds() public {
        originate(LOAN, Grade.B, FIVE_MILLION, FIVE_MILLION, 8);
        assertEq(koperasiPool.getLoan(LOAN).approvedAt, START_TIME);

        vm.warp(START_TIME + Limits.APPROVAL_TTL);
        vm.prank(operatorAddr);
        koperasiPool.disburse(LOAN, OFF_RAMP_REF);
        assertEq(uint8(koperasiPool.getLoan(LOAN).status), uint8(LoanStatus.Active));
    }

    function test_disburse_afterApprovalTtlReverts() public {
        originate(LOAN, Grade.B, FIVE_MILLION, FIVE_MILLION, 8);

        vm.warp(START_TIME + Limits.APPROVAL_TTL + 1);
        vm.prank(operatorAddr);
        vm.expectRevert(abi.encodeWithSelector(KoperasiPool.ApprovalExpired.selector, START_TIME));
        koperasiPool.disburse(LOAN, OFF_RAMP_REF);
        assertEq(uint8(koperasiPool.getLoan(LOAN).status), uint8(LoanStatus.Approved));
    }

    function test_disburse_revertsWhenPoolShrankBelowConcentrationLimit() public {
        // Reviewer scenario: pool Rp100 million, Rp20 million approved (exactly the 20% cap), then the koperasi
        // withdraws Rp70 million through the real withdrawal flow. The stale approval is now 66% of the pool.
        deposit(POOL_FUNDS, keccak256("deposit-2"));
        originate(LOAN, Grade.A, 2_000_000_000, 2_000_000_000, 8);

        uint256 seventyMillion = 7_000_000_000;
        bytes32 payout = keccak256("payout-drain");
        bytes32 requestId = requestPoolWithdrawal(seventyMillion, payout);
        vm.warp(vm.getBlockTimestamp() + Limits.DEFAULT_WITHDRAW_DELAY);
        vm.prank(operatorAddr);
        koperasiPool.executeWithdrawal(requestId);
        assertEq(koperasiPool.poolValue(), 3_000_000_000);
        assertEq(koperasiPool.idleCash(), 3_000_000_000);

        vm.prank(operatorAddr);
        vm.expectRevert(KoperasiPool.LoanExceedsPoolShare.selector);
        koperasiPool.disburse(LOAN, OFF_RAMP_REF);
    }

    function test_disburse_atExactConcentrationLimitSucceeds() public {
        // Rp10 million is exactly 20% of the Rp50 million pool.
        originate(LOAN, Grade.A, 1_000_000_000, 1_000_000_000, 8);
        vm.prank(operatorAddr);
        koperasiPool.disburse(LOAN, OFF_RAMP_REF);
        assertEq(uint8(koperasiPool.getLoan(LOAN).status), uint8(LoanStatus.Active));
    }

    // -- access and pause ------------------------------------------------------

    function test_everyFunction_revertsForNonOperator() public {
        _submitAndReview(LOAN);
        Draft memory d = _draft(LOAN, FIVE_MILLION, 8, Grade.B);
        SignedApproval memory a = _approval(officerPk, Action.StartReview, LOAN, bytes32(0));
        bytes memory sig = signScore(scorerPk, address(factory), d.score);
        SignedApproval[] memory approvals = _approvals(d);

        vm.startPrank(stranger);
        vm.expectRevert(KoperasiPool.NotOperator.selector);
        koperasiPool.submit(keccak256("x"), keccak256("a"), keccak256("c"));
        vm.expectRevert(KoperasiPool.NotOperator.selector);
        koperasiPool.startReview(LOAN, a);
        vm.expectRevert(KoperasiPool.NotOperator.selector);
        koperasiPool.approve(LOAN, d.input, d.score, sig, d.ids, approvals);
        vm.expectRevert(KoperasiPool.NotOperator.selector);
        koperasiPool.reject(LOAN, keccak256("d"), a);
        vm.expectRevert(KoperasiPool.NotOperator.selector);
        koperasiPool.requestReverification(LOAN, keccak256("r"), a);
        vm.expectRevert(KoperasiPool.NotOperator.selector);
        koperasiPool.confirmTerms(LOAN, keccak256("t"));
        vm.expectRevert(KoperasiPool.NotOperator.selector);
        koperasiPool.cancel(LOAN, a);
        vm.expectRevert(KoperasiPool.NotOperator.selector);
        koperasiPool.disburse(LOAN, OFF_RAMP_REF);
        vm.stopPrank();
    }

    function test_submitApproveDisburse_revertWhilePoolPaused() public {
        _submitAndReview(LOAN);
        Draft memory d = _draft(LOAN, FIVE_MILLION, 8, Grade.B);
        originate(keccak256("loan-2"), Grade.B, FIVE_MILLION, FIVE_MILLION, 8);

        vm.prank(pauserAddr);
        koperasiPool.pause();
        _assertPausedReverts(d);
    }

    function test_submitApproveDisburse_revertWhileGloballyPaused() public {
        _submitAndReview(LOAN);
        Draft memory d = _draft(LOAN, FIVE_MILLION, 8, Grade.B);
        originate(keccak256("loan-2"), Grade.B, FIVE_MILLION, FIVE_MILLION, 8);

        vm.prank(pauserAddr);
        factory.pauseAll();
        _assertPausedReverts(d);
    }

    function test_startReview_revertsWhilePaused() public {
        _submit(LOAN);
        SignedApproval memory a = _approval(officerPk, Action.StartReview, LOAN, bytes32(0));
        vm.prank(pauserAddr);
        koperasiPool.pause();
        vm.prank(operatorAddr);
        vm.expectRevert(KoperasiPool.Paused.selector);
        koperasiPool.startReview(LOAN, a);
    }

    function test_rejectAndCancel_workWhilePaused() public {
        _submit(LOAN);
        originate(keccak256("loan-2"), Grade.B, FIVE_MILLION, FIVE_MILLION, 8);
        vm.prank(pauserAddr);
        koperasiPool.pause();

        bytes32 decision = keccak256("rejected");
        SignedApproval memory rejectApproval =
            _approval(officerPk, Action.Reject, LOAN, keccak256(abi.encode(decision)));
        SignedApproval memory cancelApproval = _approval(officerPk, Action.Cancel, keccak256("loan-2"), bytes32(0));
        vm.startPrank(operatorAddr);
        koperasiPool.reject(LOAN, decision, rejectApproval);
        koperasiPool.cancel(keccak256("loan-2"), cancelApproval);
        vm.stopPrank();
        assertEq(uint8(koperasiPool.getLoan(LOAN).status), uint8(LoanStatus.Rejected));
    }

    function test_approve_revertsWhenSubmitted() public {
        _submit(LOAN);
        Draft memory d = _draft(LOAN, FIVE_MILLION, 8, Grade.B);
        _expectApproveRevert(
            d, _approvals(d), abi.encodeWithSelector(KoperasiPool.InvalidStatus.selector, LoanStatus.Submitted)
        );
    }

    function test_approve_revertsWhenAlreadyApproved() public {
        _submitAndReview(LOAN);
        Draft memory d = _draft(LOAN, FIVE_MILLION, 8, Grade.B);
        _approve(d);
        d.score.nonce = freshNonce();
        _expectApproveRevert(
            d, _approvals(d), abi.encodeWithSelector(KoperasiPool.InvalidStatus.selector, LoanStatus.Approved)
        );
    }

    // -- helpers ---------------------------------------------------------------

    function _assertPausedReverts(Draft memory d) private {
        bytes memory sig = signScore(scorerPk, address(factory), d.score);
        SignedApproval[] memory approvals = _approvals(d);
        vm.startPrank(operatorAddr);
        vm.expectRevert(KoperasiPool.Paused.selector);
        koperasiPool.submit(keccak256("x"), keccak256("a"), keccak256("c"));
        vm.expectRevert(KoperasiPool.Paused.selector);
        koperasiPool.approve(LOAN, d.input, d.score, sig, d.ids, approvals);
        vm.expectRevert(KoperasiPool.Paused.selector);
        koperasiPool.disburse(keccak256("loan-2"), OFF_RAMP_REF);
        vm.stopPrank();
    }

    function _submit(bytes32 loanId) private {
        vm.prank(operatorAddr);
        koperasiPool.submit(loanId, keccak256("application"), keccak256("consent"));
    }

    function _submitAndReview(bytes32 loanId) private {
        _submit(loanId);
        SignedApproval memory a = _approval(officerPk, Action.StartReview, loanId, bytes32(0));
        vm.prank(operatorAddr);
        koperasiPool.startReview(loanId, a);
    }

    function _expectStartReviewRevert(bytes32 loanId, LoanStatus current) private {
        SignedApproval memory a = _approval(officerPk, Action.StartReview, loanId, bytes32(0));
        vm.prank(operatorAddr);
        vm.expectRevert(abi.encodeWithSelector(KoperasiPool.InvalidStatus.selector, current));
        koperasiPool.startReview(loanId, a);
    }

    function _approval(uint256 pk, Action a, bytes32 subject, bytes32 paramsHash)
        private
        returns (SignedApproval memory)
    {
        return signApproval(pk, address(poolGovernance), address(koperasiPool), a, subject, paramsHash, freshNonce());
    }

    /// @dev A valid draft: fresh attestation for `loanId`, score recommending exactly `principal`.
    function _draft(bytes32 loanId, uint256 principal, uint8 termMonths, Grade grade) private returns (Draft memory d) {
        d.loanId = loanId;
        d.ids = new bytes32[](1);
        d.ids[0] = recordAttestation(loanId, keccak256(abi.encode("nullifier", loanId, principal, termMonths)));
        d.input =
            ApproveInput({principal: principal, termMonths: termMonths, decisionCommitment: keccak256("decision")});
        d.score = Score({
            applicationRef: loanId,
            grade: grade,
            recommendedLimit: principal,
            recommendedMonths: termMonths,
            featureCommitment: keccak256("features"),
            attestationsHash: keccak256(abi.encodePacked(d.ids)),
            rulesVersion: keccak256("rules-v1"),
            nonce: freshNonce(),
            deadline: vm.getBlockTimestamp() + 1 hours
        });
    }

    function _paramsHash(Draft memory d) private view returns (bytes32) {
        return keccak256(
            abi.encode(d.input.principal, d.input.termMonths, d.input.decisionCommitment, factory.scoreDigest(d.score))
        );
    }

    /// @dev Officer approval, plus a Manager approval above the single-approval limit.
    function _approvals(Draft memory d) private returns (SignedApproval[] memory approvals) {
        bytes32 paramsHash = _paramsHash(d);
        uint256 count = d.input.principal > defaultParams().singleApprovalLimit ? 2 : 1;
        approvals = new SignedApproval[](count);
        approvals[0] = _approval(officerPk, Action.Approve, d.loanId, paramsHash);
        if (count == 2) approvals[1] = _approval(managerPk, Action.Approve, d.loanId, paramsHash);
    }

    function _approve(Draft memory d) private {
        _approveWith(d, _approvals(d));
    }

    function _approveWith(Draft memory d, SignedApproval[] memory approvals) private {
        bytes memory sig = signScore(scorerPk, address(factory), d.score);
        vm.prank(operatorAddr);
        koperasiPool.approve(d.loanId, d.input, d.score, sig, d.ids, approvals);
    }

    function _expectApproveRevert(Draft memory d, SignedApproval[] memory approvals, bytes4 selector) private {
        _expectApproveRevert(d, approvals, abi.encodePacked(selector));
    }

    function _expectApproveRevert(Draft memory d, SignedApproval[] memory approvals, bytes memory revertData) private {
        bytes memory sig = signScore(scorerPk, address(factory), d.score);
        vm.prank(operatorAddr);
        vm.expectRevert(revertData);
        koperasiPool.approve(d.loanId, d.input, d.score, sig, d.ids, approvals);
    }
}
