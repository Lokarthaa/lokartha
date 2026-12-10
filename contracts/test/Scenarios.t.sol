// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {KoperasiPool, WithdrawalState} from "../src/KoperasiPool.sol";
import {KoperasiPoolFactory} from "../src/KoperasiPoolFactory.sol";
import {MockIDRX} from "../src/MockIDRX.sol";
import {PoolGovernance} from "../src/PoolGovernance.sol";
import {ApproveInput, Loan} from "../src/interfaces/IKoperasiPool.sol";
import {
    Action,
    ChangeKind,
    Grade,
    Limits,
    LoanStatus,
    PoolParams,
    Score,
    SignedApproval,
    SignerRole,
    Signers
} from "../src/types/LokarthaTypes.sol";
import {Fixture} from "./utils/Fixture.sol";

/// @dev The ten acceptance scenarios of the product owner (PRD 8.1), played end to end on real contracts.
///      Money moves only through the bridge mint, the operator and signed koperasi approvals.
contract ScenariosTest is Fixture {
    uint256 internal constant START_TIME = 1_800_000_000;
    /// @dev Rp50 million.
    uint256 internal constant POOL_FUNDS = 5_000_000_000;
    /// @dev Rp5 million, in token units.
    uint256 internal constant PRINCIPAL = 500_000_000;
    /// @dev Installment of Rp5 million, grade B, 8 months.
    uint256 internal constant INSTALLMENT = 64_986_000;
    uint256 internal constant TOTAL_DUE = 519_888_000;
    /// @dev Rp10 million, in token units.
    uint256 internal constant WITHDRAW_AMOUNT = 1_000_000_000;

    /// @dev Everything an `approve` call needs besides the approvals.
    struct ApproveCall {
        ApproveInput input;
        Score score;
        bytes scoreSig;
        bytes32[] ids;
    }

    function setUp() public {
        vm.warp(START_TIME);
        deployAll();
    }

    // -- 1. happy path ---------------------------------------------------------

    /// @dev Rp50 million pool, Rp5 million loan over 8 months at grade B, service fee 10% of interest.
    function test_Scenario_HappyPath() public {
        PoolParams memory params = defaultParams();
        params.serviceFeeBps = 1000;
        (KoperasiPool pool, PoolGovernance governance) = createPool(keccak256("koperasi-fee"), params);
        usePool(pool, governance);

        // the members' money arrives through the bridge
        deposit(POOL_FUNDS, keccak256("deposit-1"));
        assertEq(koperasiPool.idleCash(), POOL_FUNDS);

        // submit, review, approve (officer), confirm terms, all through the real flow
        bytes32 loanId = keccak256("loan-happy");
        originate(loanId, Grade.B, PRINCIPAL, PRINCIPAL, 8);
        assertEq(uint8(koperasiPool.getLoan(loanId).status), uint8(LoanStatus.Approved));

        // disbursement goes to the off-ramp registered in governance
        vm.prank(operatorAddr);
        koperasiPool.disburse(loanId, keccak256("payout-happy"));
        assertEq(token.balanceOf(offRampAddr), PRINCIPAL);
        assertEq(koperasiPool.idleCash(), POOL_FUNDS - PRINCIPAL);
        assertEq(koperasiPool.outstandingPrincipal(), PRINCIPAL);
        Loan memory loan = koperasiPool.getLoan(loanId);
        assertEq(uint8(loan.status), uint8(LoanStatus.Active));
        assertEq(loan.monthlyInstallment, INSTALLMENT);
        assertEq(loan.totalDue, TOTAL_DUE);

        // the borrower pays 8 monthly installments, each one on time
        for (uint256 i = 0; i < 8; ++i) {
            vm.warp(vm.getBlockTimestamp() + 30 days);
            assertEq(koperasiPool.daysPastDue(loanId), 0);
            repay(loanId, INSTALLMENT, keccak256(abi.encode("pay-happy", i)));
            assertEscrowInvariant();
        }

        // the loan is settled, interest is cash in the pool and the fee went to the recipient
        loan = koperasiPool.getLoan(loanId);
        assertEq(uint8(loan.status), uint8(LoanStatus.Repaid));
        assertEq(loan.paid, TOTAL_DUE);
        assertEq(koperasiPool.outstandingPrincipal(), 0);
        assertEq(koperasiPool.idleCash(), 5_017_899_200);
        assertEq(token.balanceOf(feeRecipientAddr), 1_988_800);
        assertEq(token.balanceOf(address(koperasiPool)), 5_017_899_200);
        assertEscrowInvariant();
    }

    // -- 2. malicious operator -------------------------------------------------

    /// @dev The operator key relays transactions but holds no koperasi authority: it cannot approve a loan,
    ///      cannot redirect funds and cannot withdraw cash.
    function test_Scenario_MaliciousOperator() public {
        deposit(POOL_FUNDS, keccak256("deposit-1"));
        bytes32 loanId = keccak256("loan-malicious");
        address attacker = operatorAddr;

        // (a) disburse without officer approval. The operator submits an application ...
        vm.prank(attacker);
        koperasiPool.submit(loanId, keccak256("application"), keccak256("consent"));

        // ... cannot start the review with an approval of somebody who is not a koperasi signer ...
        SignedApproval memory forged = signPool(strangerPk, Action.StartReview, loanId, bytes32(0));
        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.SignerNotRegistered.selector, stranger));
        koperasiPool.startReview(loanId, forged);

        // ... and cannot disburse a loan that is not Approved.
        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(KoperasiPool.InvalidStatus.selector, LoanStatus.Submitted));
        koperasiPool.disburse(loanId, keccak256("payout-evil"));

        // The real officer starts the review. Even now the operator cannot get the loan to Approved alone.
        SignedApproval memory review = signPool(officerPk, Action.StartReview, loanId, bytes32(0));
        vm.prank(attacker);
        koperasiPool.startReview(loanId, review);

        ApproveCall memory call = _prepareApprove(loanId, Grade.B, PRINCIPAL, PRINCIPAL, 8);
        vm.prank(attacker);
        vm.expectRevert(PoolGovernance.NoApprovals.selector);
        koperasiPool.approve(loanId, call.input, call.score, call.scoreSig, call.ids, new SignedApproval[](0));

        SignedApproval[] memory forgedApprovals = new SignedApproval[](1);
        forgedApprovals[0] = signPool(strangerPk, Action.Approve, loanId, _approveHash(call));
        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.SignerNotRegistered.selector, stranger));
        koperasiPool.approve(loanId, call.input, call.score, call.scoreSig, call.ids, forgedApprovals);

        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(KoperasiPool.InvalidStatus.selector, LoanStatus.UnderReview));
        koperasiPool.disburse(loanId, keccak256("payout-evil"));

        // (b) redirect funds. Replacing the off-ramp needs a Manager and a Supervisor approval.
        bytes memory payload = abi.encode(attacker);
        vm.prank(attacker);
        vm.expectRevert(PoolGovernance.NoApprovals.selector);
        poolGovernance.proposeChange(ChangeKind.SetOffRamp, payload, new SignedApproval[](0));

        SignedApproval[] memory officerAndSupervisor = new SignedApproval[](2);
        bytes32 subject = keccak256(abi.encode(ChangeKind.SetOffRamp, keccak256(payload)));
        officerAndSupervisor[0] = signPool(officerPk, Action.ProposeChange, subject, bytes32(0));
        officerAndSupervisor[1] = signPool(supervisorPk, Action.ProposeChange, subject, bytes32(0));
        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.WrongSignerRole.selector, officer));
        poolGovernance.proposeChange(ChangeKind.SetOffRamp, payload, officerAndSupervisor);

        // nothing was queued, and the operator cannot call the governance verifier directly either
        vm.prank(attacker);
        vm.expectRevert(PoolGovernance.ChangeNotPending.selector);
        poolGovernance.executeChange(keccak256("no-such-change"));
        vm.prank(attacker);
        vm.expectRevert(PoolGovernance.NotPool.selector);
        poolGovernance.verifyApprovals(Action.Approve, loanId, bytes32(0), new SignedApproval[](0), new SignerRole[](0));
        assertEq(poolGovernance.offRamp(), offRampAddr);

        // a legitimate approval completes the loan, and the money still lands at the governance off-ramp
        SignedApproval[] memory approvals = _approvals(loanId, call, false);
        _approve(loanId, call, approvals);
        vm.startPrank(attacker);
        koperasiPool.confirmTerms(loanId, keccak256("terms"));
        koperasiPool.disburse(loanId, keccak256("payout-ok"));
        vm.stopPrank();
        assertEq(token.balanceOf(offRampAddr), PRINCIPAL);
        assertEq(token.balanceOf(attacker), 0);

        // (c) withdraw cash without a supervisor
        bytes32 payoutRef = keccak256("payout-evil-withdraw");
        bytes32 paramsHash = keccak256(abi.encode(WITHDRAW_AMOUNT, poolGovernance.withdrawalAccountRef()));
        vm.prank(attacker);
        vm.expectRevert(PoolGovernance.NoApprovals.selector);
        koperasiPool.requestWithdrawal(WITHDRAW_AMOUNT, payoutRef, new SignedApproval[](0));

        SignedApproval[] memory managerOnly = new SignedApproval[](1);
        managerOnly[0] = signPool(managerPk, Action.Withdraw, payoutRef, paramsHash);
        vm.prank(attacker);
        vm.expectRevert(PoolGovernance.ApprovalCountMismatch.selector);
        koperasiPool.requestWithdrawal(WITHDRAW_AMOUNT, payoutRef, managerOnly);

        SignedApproval[] memory managerAndOfficer = new SignedApproval[](2);
        managerAndOfficer[0] = signPool(managerPk, Action.Withdraw, payoutRef, paramsHash);
        managerAndOfficer[1] = signPool(officerPk, Action.Withdraw, payoutRef, paramsHash);
        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.WrongSignerRole.selector, officer));
        koperasiPool.requestWithdrawal(WITHDRAW_AMOUNT, payoutRef, managerAndOfficer);

        vm.prank(attacker);
        vm.expectRevert(abi.encodeWithSelector(KoperasiPool.WithdrawalNotPending.selector, WithdrawalState.None));
        koperasiPool.executeWithdrawal(payoutRef);

        assertEq(koperasiPool.pendingWithdrawals(), 0);
        assertEq(koperasiPool.idleCash(), POOL_FUNDS - PRINCIPAL);
        assertEscrowInvariant();
    }

    // -- 3. manager without supervisor -----------------------------------------

    /// @dev A Manager alone cannot withdraw cash or change the withdrawal account; with the Supervisor it can.
    function test_Scenario_ManagerWithoutSupervisor() public {
        deposit(POOL_FUNDS, keccak256("deposit-1"));
        bytes32 payoutRef = keccak256("payout-1");
        bytes32 paramsHash = keccak256(abi.encode(WITHDRAW_AMOUNT, WITHDRAWAL_ACCOUNT_REF));

        // a Manager alone is not enough for a withdrawal ...
        SignedApproval[] memory managerOnly = new SignedApproval[](1);
        managerOnly[0] = signPool(managerPk, Action.Withdraw, payoutRef, paramsHash);
        vm.prank(operatorAddr);
        vm.expectRevert(PoolGovernance.ApprovalCountMismatch.selector);
        koperasiPool.requestWithdrawal(WITHDRAW_AMOUNT, payoutRef, managerOnly);

        // ... and signing twice does not make a Supervisor
        SignedApproval[] memory managerTwice = new SignedApproval[](2);
        managerTwice[0] = signPool(managerPk, Action.Withdraw, payoutRef, paramsHash);
        managerTwice[1] = signPool(managerPk, Action.Withdraw, payoutRef, paramsHash);
        vm.prank(operatorAddr);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.WrongSignerRole.selector, manager));
        koperasiPool.requestWithdrawal(WITHDRAW_AMOUNT, payoutRef, managerTwice);

        // the same holds for a change of the withdrawal account
        bytes memory payload = abi.encode(keccak256("manager-own-account"));
        bytes32 subject = keccak256(abi.encode(ChangeKind.SetWithdrawalAccount, keccak256(payload)));
        SignedApproval[] memory changeManagerOnly = new SignedApproval[](1);
        changeManagerOnly[0] = signPool(managerPk, Action.ProposeChange, subject, bytes32(0));
        vm.prank(operatorAddr);
        vm.expectRevert(PoolGovernance.ApprovalCountMismatch.selector);
        poolGovernance.proposeChange(ChangeKind.SetWithdrawalAccount, payload, changeManagerOnly);

        // the order is fixed too: Supervisor first is rejected
        SignedApproval[] memory swapped = new SignedApproval[](2);
        swapped[0] = signPool(supervisorPk, Action.ProposeChange, subject, bytes32(0));
        swapped[1] = signPool(managerPk, Action.ProposeChange, subject, bytes32(0));
        vm.prank(operatorAddr);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.WrongSignerRole.selector, supervisor));
        poolGovernance.proposeChange(ChangeKind.SetWithdrawalAccount, payload, swapped);

        // nothing moved
        (,,, uint8 state) = koperasiPool.getWithdrawal(payoutRef);
        assertEq(state, uint8(WithdrawalState.None));
        assertEq(koperasiPool.pendingWithdrawals(), 0);
        assertEq(koperasiPool.idleCash(), POOL_FUNDS);

        // with the Supervisor the same withdrawal goes through
        requestPoolWithdrawal(WITHDRAW_AMOUNT, payoutRef);
        assertEq(koperasiPool.pendingWithdrawals(), WITHDRAW_AMOUNT);
        assertEq(koperasiPool.idleCash(), POOL_FUNDS - WITHDRAW_AMOUNT);
        assertEscrowInvariant();
    }

    // -- 4. change the withdrawal account --------------------------------------

    /// @dev A change of the withdrawal account takes effect after 72 hours and a Supervisor can stop it
    ///      during the delay. Withdrawals requested for the old account cannot be paid to the new one.
    function test_Scenario_ChangeWithdrawalAccount() public {
        deposit(POOL_FUNDS, keccak256("deposit-1"));
        bytes32 newAccount = keccak256("withdrawal-account-2");
        bytes memory payload = abi.encode(newAccount);

        // first attempt: proposed, then cancelled by the Supervisor during the delay
        bytes32 firstChange = proposePoolChange(ChangeKind.SetWithdrawalAccount, payload);
        (, bytes memory stored, uint256 executableAt) = poolGovernance.pendingChange(firstChange);
        assertEq(stored, payload);
        assertEq(executableAt, vm.getBlockTimestamp() + 72 hours);
        assertEq(poolGovernance.withdrawalAccountRef(), WITHDRAWAL_ACCOUNT_REF);

        vm.warp(vm.getBlockTimestamp() + 24 hours);
        SignedApproval memory cancelApproval = signPool(supervisorPk, Action.CancelChange, firstChange, bytes32(0));
        poolGovernance.cancelChange(firstChange, cancelApproval);

        vm.warp(vm.getBlockTimestamp() + 72 hours);
        vm.prank(operatorAddr);
        vm.expectRevert(PoolGovernance.ChangeNotPending.selector);
        poolGovernance.executeChange(firstChange);
        assertEq(poolGovernance.withdrawalAccountRef(), WITHDRAWAL_ACCOUNT_REF);

        // second attempt, nobody objects. A withdrawal is requested for the old account meanwhile.
        bytes32 oldRequest = keccak256("payout-old-account");
        requestPoolWithdrawal(WITHDRAW_AMOUNT, oldRequest);
        bytes32 secondChange = proposePoolChange(ChangeKind.SetWithdrawalAccount, payload);

        vm.warp(vm.getBlockTimestamp() + 72 hours - 1);
        vm.prank(operatorAddr);
        vm.expectRevert(PoolGovernance.TimelockNotElapsed.selector);
        poolGovernance.executeChange(secondChange);
        assertEq(poolGovernance.withdrawalAccountRef(), WITHDRAWAL_ACCOUNT_REF);

        vm.warp(vm.getBlockTimestamp() + 1);
        vm.prank(operatorAddr);
        poolGovernance.executeChange(secondChange);
        assertEq(poolGovernance.withdrawalAccountRef(), newAccount);

        // the old request cannot be paid out and is cancelled
        vm.prank(operatorAddr);
        vm.expectRevert(KoperasiPool.WithdrawalAccountChanged.selector);
        koperasiPool.executeWithdrawal(oldRequest);
        // an approval that still names the old account is worthless now
        bytes32 staleRef = keccak256("payout-stale");
        bytes32 staleHash = keccak256(abi.encode(WITHDRAW_AMOUNT, WITHDRAWAL_ACCOUNT_REF));
        SignedApproval[] memory staleApprovals = new SignedApproval[](2);
        staleApprovals[0] = signPool(managerPk, Action.Withdraw, staleRef, staleHash);
        staleApprovals[1] = signPool(supervisorPk, Action.Withdraw, staleRef, staleHash);
        vm.prank(operatorAddr);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.InvalidSignature.selector, manager));
        koperasiPool.requestWithdrawal(WITHDRAW_AMOUNT, staleRef, staleApprovals);
        cancelPoolWithdrawal(oldRequest, supervisorPk);
        assertEq(koperasiPool.pendingWithdrawals(), 0);
        assertEq(koperasiPool.idleCash(), POOL_FUNDS);

        // a new request binds the new account, and pays the off-ramp after the withdrawal delay
        bytes32 newRequest = keccak256("payout-new-account");
        requestPoolWithdrawal(WITHDRAW_AMOUNT, newRequest);
        (, bytes32 accountRef,,) = koperasiPool.getWithdrawal(newRequest);
        assertEq(accountRef, newAccount);
        vm.warp(vm.getBlockTimestamp() + Limits.DEFAULT_WITHDRAW_DELAY);
        vm.prank(operatorAddr);
        koperasiPool.executeWithdrawal(newRequest);
        assertEq(token.balanceOf(offRampAddr), WITHDRAW_AMOUNT);
        assertEq(koperasiPool.idleCash(), POOL_FUNDS - WITHDRAW_AMOUNT);
        assertEscrowInvariant();
    }

    // -- 5. replay -------------------------------------------------------------

    /// @dev A signed approval, a deposit reference and a payment reference each work once, in this pool
    ///      and in every other pool.
    function test_Scenario_Replay() public {
        KoperasiPool pool1 = koperasiPool;
        PoolGovernance governance1 = poolGovernance;
        (KoperasiPool pool2, PoolGovernance governance2) = createPool(keccak256("koperasi-2"), defaultParams());

        // deposit reference: used in pool 1, rejected in pool 1 again and in pool 2
        bytes32 depositRef = keccak256("deposit-1");
        deposit(POOL_FUNDS, depositRef);
        vm.expectRevert(MockIDRX.RefAlreadyUsed.selector);
        deposit(POOL_FUNDS, depositRef);
        usePool(pool2, governance2);
        vm.expectRevert(MockIDRX.RefAlreadyUsed.selector);
        deposit(POOL_FUNDS, depositRef);
        deposit(POOL_FUNDS, keccak256("deposit-2"));
        usePool(pool1, governance1);

        // approval: the Officer's StartReview of loan A is spent in pool 1
        bytes32 loanA = keccak256("loan-a");
        bytes32 loanB = keccak256("loan-b");
        vm.startPrank(operatorAddr);
        koperasiPool.submit(loanA, keccak256("application"), keccak256("consent"));
        koperasiPool.submit(loanB, keccak256("application"), keccak256("consent"));
        vm.stopPrank();
        SignedApproval memory spent = signPool(officerPk, Action.StartReview, loanA, bytes32(0));
        vm.prank(operatorAddr);
        koperasiPool.startReview(loanA, spent);

        // the same approval cannot be reused in pool 1, not even for another loan ...
        vm.prank(operatorAddr);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.NonceAlreadyUsed.selector, officer, spent.nonce));
        koperasiPool.startReview(loanB, spent);

        // ... and not in pool 2: a loan id is unique across pools, and an approval signed for pool 1
        // does not verify against pool 2, even for a loan that pool 2 has
        vm.prank(operatorAddr);
        vm.expectRevert(abi.encodeWithSelector(KoperasiPoolFactory.LoanIdUsed.selector, loanA));
        pool2.submit(loanA, keccak256("application"), keccak256("consent"));
        bytes32 loanC = keccak256("loan-c");
        vm.prank(operatorAddr);
        pool2.submit(loanC, keccak256("application"), keccak256("consent"));
        SignedApproval memory forPool1 = signApproval(
            officerPk, address(governance1), address(pool1), Action.StartReview, loanC, bytes32(0), freshNonce()
        );
        vm.prank(operatorAddr);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.InvalidSignature.selector, officer));
        pool2.startReview(loanC, forPool1);
        vm.prank(operatorAddr);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.InvalidSignature.selector, officer));
        pool2.startReview(loanC, spent);

        // payment reference: one loan active in each pool
        bytes32 loan1 = keccak256("loan-1");
        originate(loan1, Grade.B, PRINCIPAL, PRINCIPAL, 8);
        vm.prank(operatorAddr);
        pool1.disburse(loan1, keccak256("payout-1"));
        usePool(pool2, governance2);
        bytes32 loan2 = keccak256("loan-2");
        originate(loan2, Grade.B, PRINCIPAL, PRINCIPAL, 8);
        vm.prank(operatorAddr);
        pool2.disburse(loan2, keccak256("payout-2"));
        usePool(pool1, governance1);

        bytes32 paymentRef = keccak256("pay-1");
        repay(loan1, INSTALLMENT, paymentRef);
        assertEq(pool1.getLoan(loan1).paid, INSTALLMENT);
        vm.expectRevert(MockIDRX.RefAlreadyUsed.selector);
        repay(loan1, INSTALLMENT, paymentRef);
        vm.expectRevert(MockIDRX.RefAlreadyUsed.selector);
        repayTo(address(pool2), loan2, INSTALLMENT, paymentRef);

        // nothing was credited twice
        assertEq(pool1.getLoan(loan1).paid, INSTALLMENT);
        assertEq(pool2.getLoan(loan2).paid, 0);
        assertEq(pool1.idleCash(), POOL_FUNDS - PRINCIPAL + INSTALLMENT);
        assertEq(pool2.idleCash(), POOL_FUNDS - PRINCIPAL);
        assertEscrowInvariant();
        usePool(pool2, governance2);
        assertEscrowInvariant();
    }

    // -- 6. approval limit -----------------------------------------------------

    /// @dev Above Rp10 million a loan needs a Manager as well as an Officer; at the limit an Officer is enough.
    function test_Scenario_ApprovalLimit() public {
        // Rp100 million pool, so that one loan may take up to Rp20 million
        deposit(10_000_000_000, keccak256("deposit-1"));
        bytes32 loanId = keccak256("loan-12m");
        uint256 principal = 1_200_000_000; // Rp12 million
        _submitAndReview(loanId);
        ApproveCall memory call = _prepareApprove(loanId, Grade.B, principal, principal, 8);

        // the Officer alone is not enough ...
        SignedApproval[] memory officerOnly = _approvals(loanId, call, false);
        vm.prank(operatorAddr);
        vm.expectRevert(PoolGovernance.ApprovalCountMismatch.selector);
        koperasiPool.approve(loanId, call.input, call.score, call.scoreSig, call.ids, officerOnly);

        // ... and a Supervisor does not replace the Manager
        SignedApproval[] memory officerAndSupervisor = new SignedApproval[](2);
        officerAndSupervisor[0] = signPool(officerPk, Action.Approve, loanId, _approveHash(call));
        officerAndSupervisor[1] = signPool(supervisorPk, Action.Approve, loanId, _approveHash(call));
        vm.prank(operatorAddr);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.WrongSignerRole.selector, supervisor));
        koperasiPool.approve(loanId, call.input, call.score, call.scoreSig, call.ids, officerAndSupervisor);
        assertEq(uint8(koperasiPool.getLoan(loanId).status), uint8(LoanStatus.UnderReview));

        // Officer and Manager approve
        _approve(loanId, call, _approvals(loanId, call, true));
        Loan memory loan = koperasiPool.getLoan(loanId);
        assertEq(uint8(loan.status), uint8(LoanStatus.Approved));
        assertEq(loan.principal, principal);

        // exactly Rp10 million needs the Officer only
        bytes32 limitLoan = keccak256("loan-10m");
        _submitAndReview(limitLoan);
        ApproveCall memory limitCall = _prepareApprove(limitLoan, Grade.B, 1_000_000_000, 1_000_000_000, 8);
        _approve(limitLoan, limitCall, _approvals(limitLoan, limitCall, false));
        assertEq(uint8(koperasiPool.getLoan(limitLoan).status), uint8(LoanStatus.Approved));

        vm.startPrank(operatorAddr);
        koperasiPool.confirmTerms(loanId, keccak256("terms"));
        koperasiPool.disburse(loanId, keccak256("payout-1"));
        vm.stopPrank();
        assertEq(token.balanceOf(offRampAddr), principal);
        assertEscrowInvariant();
    }

    // -- 7. default ------------------------------------------------------------

    /// @dev Payments stop, the loan defaults on day 91, part of it is written down, and what the borrower
    ///      pays afterwards is still recorded.
    function test_Scenario_Default() public {
        deposit(POOL_FUNDS, keccak256("deposit-1"));
        bytes32 loanId = _activate(keccak256("loan-default"));

        // one installment is paid, then the borrower stops
        vm.warp(START_TIME + 30 days);
        repay(loanId, INSTALLMENT, keccak256("pay-1"));
        uint256 principalAfterFirst = koperasiPool.getLoan(loanId).principalRepaid;
        assertEq(koperasiPool.outstandingPrincipal(), PRINCIPAL - principalAfterFirst);

        // day 90 past due is not yet a default, day 91 is
        vm.warp(START_TIME + 60 days + 90 days);
        assertEq(koperasiPool.daysPastDue(loanId), 90);
        SignedApproval memory tooEarly = signPool(officerPk, Action.MarkDefault, loanId, bytes32(0));
        vm.prank(operatorAddr);
        vm.expectRevert(abi.encodeWithSelector(KoperasiPool.DefaultNotReached.selector, 90));
        koperasiPool.markDefault(loanId, tooEarly);

        vm.warp(START_TIME + 60 days + 91 days);
        assertEq(koperasiPool.daysPastDue(loanId), 91);
        SignedApproval memory markApproval = signPool(officerPk, Action.MarkDefault, loanId, bytes32(0));
        vm.prank(operatorAddr);
        koperasiPool.markDefault(loanId, markApproval);
        assertEq(uint8(koperasiPool.getLoan(loanId).status), uint8(LoanStatus.Defaulted));
        assertEq(koperasiPool.outstandingPrincipal(), PRINCIPAL - principalAfterFirst);

        // the koperasi writes down Rp2 million of the principal
        uint256 writeDown = 200_000_000;
        SignedApproval memory writeApproval =
            signPool(officerPk, Action.WriteDown, loanId, keccak256(abi.encode(writeDown)));
        vm.prank(operatorAddr);
        koperasiPool.writeDown(loanId, writeDown, writeApproval);
        Loan memory loan = koperasiPool.getLoan(loanId);
        assertEq(uint8(loan.status), uint8(LoanStatus.WrittenOff));
        assertEq(loan.writtenDown, writeDown);
        assertEq(koperasiPool.outstandingPrincipal(), PRINCIPAL - principalAfterFirst - writeDown);
        uint256 idleBefore = koperasiPool.idleCash();

        // the borrower pays Rp1 million after the write-off: recorded, cash grows, status stays WrittenOff
        uint256 recovery = 100_000_000;
        repay(loanId, recovery, keccak256("recovery-1"));
        loan = koperasiPool.getLoan(loanId);
        assertEq(uint8(loan.status), uint8(LoanStatus.WrittenOff));
        assertEq(loan.paid, INSTALLMENT + recovery);
        assertEq(loan.principalRepaid, principalAfterFirst + recovery);
        assertEq(koperasiPool.idleCash(), idleBefore + recovery);
        assertEq(koperasiPool.outstandingPrincipal(), PRINCIPAL - principalAfterFirst - writeDown - recovery);
        assertEscrowInvariant();
    }

    // -- 8. restructure --------------------------------------------------------

    /// @dev A late loan gets a new 4-month schedule: it is current again, the total owed does not change,
    ///      and paying the new schedule settles the loan.
    function test_Scenario_Restructure() public {
        deposit(POOL_FUNDS, keccak256("deposit-1"));
        bytes32 loanId = _activate(keccak256("loan-restructure"));

        // the first installment is missed by three days
        vm.warp(START_TIME + 30 days + 3 days);
        assertEq(koperasiPool.daysPastDue(loanId), 3);

        bytes32 reason = keccak256("flood");
        SignedApproval memory approval =
            signPool(officerPk, Action.Restructure, loanId, keccak256(abi.encode(uint8(4), reason)));
        vm.prank(operatorAddr);
        koperasiPool.restructure(loanId, 4, reason, approval);

        Loan memory loan = koperasiPool.getLoan(loanId);
        assertEq(uint8(loan.status), uint8(LoanStatus.Restructured));
        assertEq(loan.restructureCount, 1);
        assertEq(koperasiPool.daysPastDue(loanId), 0);
        assertEq(loan.totalDue, TOTAL_DUE);
        assertEq(loan.scheduleDue, TOTAL_DUE);
        assertEq(loan.monthlyInstallment, 129_972_000);

        // four monthly payments on the new schedule settle the loan
        for (uint256 i = 0; i < 4; ++i) {
            vm.warp(vm.getBlockTimestamp() + 30 days);
            assertEq(koperasiPool.daysPastDue(loanId), 0);
            repay(loanId, loan.monthlyInstallment, keccak256(abi.encode("pay-restructured", i)));
            assertEscrowInvariant();
        }
        loan = koperasiPool.getLoan(loanId);
        assertEq(uint8(loan.status), uint8(LoanStatus.Repaid));
        assertEq(loan.totalDue, TOTAL_DUE);
        assertEq(loan.paid, TOTAL_DUE);
        assertEq(koperasiPool.outstandingPrincipal(), 0);
        assertEq(koperasiPool.idleCash(), POOL_FUNDS - PRINCIPAL + TOTAL_DUE);
        assertEscrowInvariant();
    }

    // -- 9. pause --------------------------------------------------------------

    /// @dev While paused nothing new starts, but borrowers can still repay.
    function test_Scenario_Pause() public {
        deposit(POOL_FUNDS, keccak256("deposit-1"));
        bytes32 activeLoan = _activate(keccak256("loan-active"));
        bytes32 approvedLoan = keccak256("loan-approved");
        originate(approvedLoan, Grade.B, PRINCIPAL, PRINCIPAL, 8);

        vm.prank(pauserAddr);
        koperasiPool.pause();

        // no new application, no disbursement
        vm.prank(operatorAddr);
        vm.expectRevert(KoperasiPool.Paused.selector);
        koperasiPool.submit(keccak256("loan-new"), keccak256("application"), keccak256("consent"));
        vm.prank(operatorAddr);
        vm.expectRevert(KoperasiPool.Paused.selector);
        koperasiPool.disburse(approvedLoan, keccak256("payout-2"));

        // but the borrower's repayment is credited
        uint256 idleBefore = koperasiPool.idleCash();
        repay(activeLoan, INSTALLMENT, keccak256("pay-1"));
        assertEq(koperasiPool.getLoan(activeLoan).paid, INSTALLMENT);
        assertEq(koperasiPool.idleCash(), idleBefore + INSTALLMENT);
        assertEscrowInvariant();

        // the admin lifts the pause and the approved loan can be disbursed
        vm.prank(adminAddr);
        koperasiPool.unpause();
        vm.prank(operatorAddr);
        koperasiPool.disburse(approvedLoan, keccak256("payout-2"));
        assertEq(uint8(koperasiPool.getLoan(approvedLoan).status), uint8(LoanStatus.Active));

        // a global pause behaves the same way
        vm.prank(pauserAddr);
        factory.pauseAll();
        vm.prank(operatorAddr);
        vm.expectRevert(KoperasiPool.Paused.selector);
        koperasiPool.submit(keccak256("loan-new"), keccak256("application"), keccak256("consent"));
        repay(activeLoan, INSTALLMENT, keccak256("pay-2"));
        assertEq(koperasiPool.getLoan(activeLoan).paid, 2 * INSTALLMENT);
        assertEscrowInvariant();
    }

    // -- 10. emergency recovery ------------------------------------------------

    /// @dev Lost signers are replaced by an admin proposal that waits 7 days. Any old signer can cancel it;
    ///      if nobody does, it executes and the old signers lose their power.
    function test_Scenario_EmergencyRecovery() public {
        Signers memory fresh = _freshSigners();
        (, uint256 newOfficerPk) = makeAddrAndKey("new-officer");

        // proposal one: an old signer (the Supervisor) notices and cancels it
        vm.prank(adminAddr);
        bytes32 firstId = poolGovernance.proposeRecovery(fresh);
        (bytes32 pendingId, uint256 executableAt) = poolGovernance.pendingRecovery();
        assertEq(pendingId, firstId);
        assertEq(executableAt, vm.getBlockTimestamp() + 7 days);

        vm.warp(vm.getBlockTimestamp() + 2 days);
        SignedApproval memory cancelApproval = signPool(supervisorPk, Action.CancelRecovery, firstId, bytes32(0));
        poolGovernance.cancelRecovery(cancelApproval);
        (pendingId, executableAt) = poolGovernance.pendingRecovery();
        assertEq(pendingId, bytes32(0));
        assertEq(executableAt, 0);

        vm.warp(vm.getBlockTimestamp() + 7 days);
        vm.prank(operatorAddr);
        vm.expectRevert(PoolGovernance.NoPendingRecovery.selector);
        poolGovernance.executeRecovery();
        assertEq(uint8(poolGovernance.roleOf(officer)), uint8(SignerRole.Officer));
        assertEq(uint8(poolGovernance.roleOf(fresh.officers[0])), uint8(SignerRole.None));

        // proposal two: nobody cancels it
        vm.prank(adminAddr);
        poolGovernance.proposeRecovery(fresh);
        vm.warp(vm.getBlockTimestamp() + 7 days - 1);
        vm.prank(operatorAddr);
        vm.expectRevert(PoolGovernance.TimelockNotElapsed.selector);
        poolGovernance.executeRecovery();

        vm.warp(vm.getBlockTimestamp() + 1);
        vm.prank(operatorAddr);
        poolGovernance.executeRecovery();
        (pendingId,) = poolGovernance.pendingRecovery();
        assertEq(pendingId, bytes32(0));
        assertEq(uint8(poolGovernance.roleOf(officer)), uint8(SignerRole.None));
        assertEq(uint8(poolGovernance.roleOf(manager)), uint8(SignerRole.None));
        assertEq(uint8(poolGovernance.roleOf(supervisor)), uint8(SignerRole.None));
        assertEq(uint8(poolGovernance.roleOf(fresh.officers[0])), uint8(SignerRole.Officer));

        // the old Officer is powerless, the new one works
        bytes32 loanId = keccak256("loan-after-recovery");
        vm.prank(operatorAddr);
        koperasiPool.submit(loanId, keccak256("application"), keccak256("consent"));
        SignedApproval memory oldOfficer = signPool(officerPk, Action.StartReview, loanId, bytes32(0));
        vm.prank(operatorAddr);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.SignerNotRegistered.selector, officer));
        koperasiPool.startReview(loanId, oldOfficer);

        SignedApproval memory newOfficer = signPool(newOfficerPk, Action.StartReview, loanId, bytes32(0));
        vm.prank(operatorAddr);
        koperasiPool.startReview(loanId, newOfficer);
        assertEq(uint8(koperasiPool.getLoan(loanId).status), uint8(LoanStatus.UnderReview));
        assertEscrowInvariant();
    }

    /// @dev Final-review drain path: a compromised ADMIN proposes a recovery to its own signers, nobody cancels it,
    ///      a compromised OPERATOR executes it. The new signers still cannot move the payout destination for 7 days,
    ///      which leaves time to pause, cancel and recover. Withdrawals keep paying the registered off-ramp.
    function test_Scenario_RecoveryDoesNotYieldInstantPayoutControl() public {
        deposit(POOL_FUNDS, keccak256("deposit-1"));
        address attackerOffRamp = makeAddr("attacker-off-ramp");
        (, uint256 attackerManagerPk) = makeAddrAndKey("new-manager");
        (, uint256 attackerSupervisorPk) = makeAddrAndKey("new-supervisor");

        vm.prank(adminAddr);
        poolGovernance.proposeRecovery(_freshSigners());
        vm.warp(vm.getBlockTimestamp() + Limits.RECOVERY_DELAY);
        vm.prank(operatorAddr);
        poolGovernance.executeRecovery();
        uint256 until = vm.getBlockTimestamp() + Limits.RECOVERY_COOLDOWN;

        // the attacker signers cannot even propose a new off-ramp or withdrawal account
        bytes memory payload = abi.encode(attackerOffRamp);
        bytes32 subject = keccak256(abi.encode(ChangeKind.SetOffRamp, keccak256(payload)));
        SignedApproval[] memory approvals = new SignedApproval[](2);
        approvals[0] = signPool(attackerManagerPk, Action.ProposeChange, subject, bytes32(0));
        approvals[1] = signPool(attackerSupervisorPk, Action.ProposeChange, subject, bytes32(0));
        vm.prank(operatorAddr);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.RecoveryCooldown.selector, until));
        poolGovernance.proposeChange(ChangeKind.SetOffRamp, payload, approvals);

        // still true on the last second of the cooldown
        vm.warp(until - 1);
        approvals[0] = signPool(attackerManagerPk, Action.ProposeChange, subject, bytes32(0));
        approvals[1] = signPool(attackerSupervisorPk, Action.ProposeChange, subject, bytes32(0));
        vm.prank(operatorAddr);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.RecoveryCooldown.selector, until));
        poolGovernance.proposeChange(ChangeKind.SetOffRamp, payload, approvals);

        // a withdrawal in the meantime can only reach the original off-ramp
        bytes32 payoutRef = keccak256("payout-drain");
        SignedApproval[] memory wApprovals = new SignedApproval[](2);
        bytes32 paramsHash = keccak256(abi.encode(WITHDRAW_AMOUNT, poolGovernance.withdrawalAccountRef()));
        wApprovals[0] = signPool(attackerManagerPk, Action.Withdraw, payoutRef, paramsHash);
        wApprovals[1] = signPool(attackerSupervisorPk, Action.Withdraw, payoutRef, paramsHash);
        vm.prank(operatorAddr);
        koperasiPool.requestWithdrawal(WITHDRAW_AMOUNT, payoutRef, wApprovals);
        assertEq(koperasiPool.withdrawalOffRamp(payoutRef), offRampAddr);
        assertEq(token.balanceOf(attackerOffRamp), 0);

        // only after the cooldown can the destination be proposed, and it still waits out the 72 hour delay
        vm.warp(until);
        approvals[0] = signPool(attackerManagerPk, Action.ProposeChange, subject, bytes32(0));
        approvals[1] = signPool(attackerSupervisorPk, Action.ProposeChange, subject, bytes32(0));
        vm.prank(operatorAddr);
        bytes32 changeId = poolGovernance.proposeChange(ChangeKind.SetOffRamp, payload, approvals);
        (,, uint256 executableAt) = poolGovernance.pendingChange(changeId);
        assertEq(executableAt, until + Limits.CHANGE_DELAY);
    }

    // -- helpers ---------------------------------------------------------------

    /// @dev Originates and disburses a Rp5 million, grade B, 8-month loan in the fixture pool.
    function _activate(bytes32 loanId) private returns (bytes32) {
        originate(loanId, Grade.B, PRINCIPAL, PRINCIPAL, 8);
        vm.prank(operatorAddr);
        koperasiPool.disburse(loanId, keccak256(abi.encode("payout", loanId)));
        return loanId;
    }

    /// @dev Operator submits the application and an Officer starts the review.
    function _submitAndReview(bytes32 loanId) private {
        vm.prank(operatorAddr);
        koperasiPool.submit(loanId, keccak256("application"), keccak256("consent"));
        SignedApproval memory review = signPool(officerPk, Action.StartReview, loanId, bytes32(0));
        vm.prank(operatorAddr);
        koperasiPool.startReview(loanId, review);
    }

    /// @dev Records the attestation and has the scorer sign a score for `loanId`.
    function _prepareApprove(bytes32 loanId, Grade grade, uint256 limit, uint256 principal, uint8 termMonths)
        private
        returns (ApproveCall memory c)
    {
        c.ids = new bytes32[](1);
        c.ids[0] = recordAttestation(loanId, keccak256(abi.encode("nullifier", loanId)));
        c.score = Score({
            applicationRef: loanId,
            grade: grade,
            recommendedLimit: limit,
            recommendedMonths: termMonths,
            featureCommitment: keccak256("features"),
            attestationsHash: keccak256(abi.encodePacked(c.ids)),
            rulesVersion: keccak256("rules-v1"),
            nonce: freshNonce(),
            deadline: vm.getBlockTimestamp() + 1 hours
        });
        c.input =
            ApproveInput({principal: principal, termMonths: termMonths, decisionCommitment: keccak256("decision")});
        c.scoreSig = signScore(scorerPk, address(factory), c.score);
    }

    function _approveHash(ApproveCall memory c) private view returns (bytes32) {
        return keccak256(
            abi.encode(c.input.principal, c.input.termMonths, c.input.decisionCommitment, factory.scoreDigest(c.score))
        );
    }

    /// @dev Officer approval of `Approve`, plus a Manager approval when `withManager`.
    function _approvals(bytes32 loanId, ApproveCall memory c, bool withManager)
        private
        returns (SignedApproval[] memory approvals)
    {
        bytes32 paramsHash = _approveHash(c);
        approvals = new SignedApproval[](withManager ? 2 : 1);
        approvals[0] = signPool(officerPk, Action.Approve, loanId, paramsHash);
        if (withManager) approvals[1] = signPool(managerPk, Action.Approve, loanId, paramsHash);
    }

    function _approve(bytes32 loanId, ApproveCall memory c, SignedApproval[] memory approvals) private {
        vm.prank(operatorAddr);
        koperasiPool.approve(loanId, c.input, c.score, c.scoreSig, c.ids, approvals);
    }

    /// @dev A complete replacement signer set; the new Officer's key is `makeAddrAndKey("new-officer")`.
    function _freshSigners() private returns (Signers memory s) {
        s.officers = new address[](1);
        s.officers[0] = makeAddr("new-officer");
        s.managers = new address[](1);
        s.managers[0] = makeAddr("new-manager");
        s.supervisors = new address[](1);
        s.supervisors[0] = makeAddr("new-supervisor");
    }
}
