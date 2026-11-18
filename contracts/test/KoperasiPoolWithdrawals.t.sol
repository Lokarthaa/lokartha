// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {KoperasiPool} from "../src/KoperasiPool.sol";
import {PoolGovernance} from "../src/PoolGovernance.sol";
import {
    Action,
    ChangeKind,
    Grade,
    Limits,
    PoolParams,
    SignedApproval,
    SignerRole
} from "../src/types/LokarthaTypes.sol";
import {Fixture} from "./utils/Fixture.sol";

contract KoperasiPoolWithdrawalsTest is Fixture {
    uint256 internal constant START_TIME = 1_800_000_000;
    /// @dev Rp50 million.
    uint256 internal constant POOL_FUNDS = 5_000_000_000;
    /// @dev Rp10 million, in token units.
    uint256 internal constant AMOUNT = 1_000_000_000;
    bytes32 internal constant PAYOUT = keccak256("payout-1");

    uint8 internal constant NONE = 0;
    uint8 internal constant PENDING = 1;
    uint8 internal constant EXECUTED = 2;
    uint8 internal constant CANCELLED = 3;

    event WithdrawalRequested(bytes32 indexed requestId, uint256 amount, bytes32 accountRef, uint256 executableAt);
    event WithdrawalExecuted(bytes32 indexed requestId, uint256 amount, address offRamp);
    event WithdrawalCancelled(bytes32 indexed requestId, address signer);

    function setUp() public {
        vm.warp(START_TIME);
        deployAll();
        deposit(POOL_FUNDS, keccak256("deposit-1"));
    }

    // -- request ---------------------------------------------------------------

    function test_request_reservesFundsAndStoresRequest() public {
        uint256 executableAt = START_TIME + Limits.DEFAULT_WITHDRAW_DELAY;
        vm.expectEmit(true, false, false, true);
        emit WithdrawalRequested(PAYOUT, AMOUNT, WITHDRAWAL_ACCOUNT_REF, executableAt);
        bytes32 id = requestPoolWithdrawal(AMOUNT, PAYOUT);

        assertEq(id, PAYOUT);
        assertEq(koperasiPool.idleCash(), POOL_FUNDS - AMOUNT);
        assertEq(koperasiPool.pendingWithdrawals(), AMOUNT);
        assertEq(koperasiPool.poolValue(), POOL_FUNDS - AMOUNT);
        (uint256 amount, bytes32 accountRef, uint256 readyAt, uint8 state) = koperasiPool.getWithdrawal(PAYOUT);
        assertEq(amount, AMOUNT);
        assertEq(accountRef, WITHDRAWAL_ACCOUNT_REF);
        assertEq(readyAt, executableAt);
        assertEq(state, PENDING);
        assertEscrowInvariant();
    }

    function test_request_unknownIdIsNone() public view {
        (uint256 amount, bytes32 accountRef, uint256 readyAt, uint8 state) = koperasiPool.getWithdrawal(PAYOUT);
        assertEq(amount, 0);
        assertEq(accountRef, bytes32(0));
        assertEq(readyAt, 0);
        assertEq(state, NONE);
    }

    function test_request_usesWithdrawDelayParam() public {
        PoolParams memory p = defaultParams();
        p.withdrawDelay = 1 hours;
        governPool(ChangeKind.SetParams, abi.encode(p));

        requestPoolWithdrawal(AMOUNT, PAYOUT);
        (,, uint256 readyAt,) = koperasiPool.getWithdrawal(PAYOUT);
        assertEq(readyAt, vm.getBlockTimestamp() + 1 hours);
    }

    function test_request_exactlyIdleCashSucceeds() public {
        requestPoolWithdrawal(POOL_FUNDS, PAYOUT);
        assertEq(koperasiPool.idleCash(), 0);
        assertEq(koperasiPool.pendingWithdrawals(), POOL_FUNDS);
        assertEscrowInvariant();
    }

    function test_request_amountAboveIdleCashReverts() public {
        SignedApproval[] memory approvals = withdrawApprovals(POOL_FUNDS + 1, PAYOUT);
        vm.prank(operatorAddr);
        vm.expectRevert(KoperasiPool.InsufficientIdleCash.selector);
        koperasiPool.requestWithdrawal(POOL_FUNDS + 1, PAYOUT, approvals);
    }

    function test_request_zeroAmountReverts() public {
        SignedApproval[] memory approvals = withdrawApprovals(0, PAYOUT);
        vm.prank(operatorAddr);
        vm.expectRevert(KoperasiPool.ZeroAmount.selector);
        koperasiPool.requestWithdrawal(0, PAYOUT, approvals);
    }

    function test_request_zeroPayoutRefReverts() public {
        SignedApproval[] memory approvals = withdrawApprovals(AMOUNT, bytes32(0));
        vm.prank(operatorAddr);
        vm.expectRevert(KoperasiPool.ZeroPayoutRef.selector);
        koperasiPool.requestWithdrawal(AMOUNT, bytes32(0), approvals);
    }

    function test_request_payoutRefCannotBeReused() public {
        requestPoolWithdrawal(AMOUNT, PAYOUT);
        SignedApproval[] memory approvals = withdrawApprovals(AMOUNT, PAYOUT);
        vm.prank(operatorAddr);
        vm.expectRevert(KoperasiPool.PayoutRefAlreadyUsed.selector);
        koperasiPool.requestWithdrawal(AMOUNT, PAYOUT, approvals);
    }

    function test_request_payoutRefCannotBeReusedAfterCancel() public {
        requestPoolWithdrawal(AMOUNT, PAYOUT);
        cancelPoolWithdrawal(PAYOUT, officerPk);
        SignedApproval[] memory approvals = withdrawApprovals(AMOUNT, PAYOUT);
        vm.prank(operatorAddr);
        vm.expectRevert(KoperasiPool.PayoutRefAlreadyUsed.selector);
        koperasiPool.requestWithdrawal(AMOUNT, PAYOUT, approvals);
    }

    function test_request_managerTwiceReverts() public {
        SignedApproval[] memory approvals = new SignedApproval[](2);
        approvals[0] = signPool(managerPk, Action.Withdraw, PAYOUT, _paramsHash(AMOUNT));
        approvals[1] = signPool(managerPk, Action.Withdraw, PAYOUT, _paramsHash(AMOUNT));
        vm.prank(operatorAddr);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.WrongSignerRole.selector, manager));
        koperasiPool.requestWithdrawal(AMOUNT, PAYOUT, approvals);
        _assertNoWithdrawal(PAYOUT);
    }

    function test_request_supervisorOnlyReverts() public {
        SignedApproval[] memory approvals = new SignedApproval[](1);
        approvals[0] = signPool(supervisorPk, Action.Withdraw, PAYOUT, _paramsHash(AMOUNT));
        vm.prank(operatorAddr);
        vm.expectRevert(PoolGovernance.ApprovalCountMismatch.selector);
        koperasiPool.requestWithdrawal(AMOUNT, PAYOUT, approvals);
        _assertNoWithdrawal(PAYOUT);
    }

    function test_request_officerInsteadOfSupervisorReverts() public {
        SignedApproval[] memory approvals = new SignedApproval[](2);
        approvals[0] = signPool(managerPk, Action.Withdraw, PAYOUT, _paramsHash(AMOUNT));
        approvals[1] = signPool(officerPk, Action.Withdraw, PAYOUT, _paramsHash(AMOUNT));
        vm.prank(operatorAddr);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.WrongSignerRole.selector, officer));
        koperasiPool.requestWithdrawal(AMOUNT, PAYOUT, approvals);
        _assertNoWithdrawal(PAYOUT);
    }

    function test_request_approvalForOtherAmountReverts() public {
        SignedApproval[] memory approvals = withdrawApprovals(AMOUNT, PAYOUT);
        vm.prank(operatorAddr);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.InvalidSignature.selector, manager));
        koperasiPool.requestWithdrawal(AMOUNT + 1, PAYOUT, approvals);
        _assertNoWithdrawal(PAYOUT);
    }

    function test_request_requiresOperator() public {
        SignedApproval[] memory approvals = withdrawApprovals(AMOUNT, PAYOUT);
        vm.prank(stranger);
        vm.expectRevert(KoperasiPool.NotOperator.selector);
        koperasiPool.requestWithdrawal(AMOUNT, PAYOUT, approvals);
    }

    function test_request_whilePausedReverts() public {
        SignedApproval[] memory approvals = withdrawApprovals(AMOUNT, PAYOUT);
        vm.prank(pauserAddr);
        koperasiPool.pause();
        vm.prank(operatorAddr);
        vm.expectRevert(KoperasiPool.Paused.selector);
        koperasiPool.requestWithdrawal(AMOUNT, PAYOUT, approvals);
    }

    // -- execute ---------------------------------------------------------------

    function test_execute_afterDelayPaysOffRamp() public {
        requestPoolWithdrawal(AMOUNT, PAYOUT);
        uint256 readyAt = START_TIME + Limits.DEFAULT_WITHDRAW_DELAY;

        vm.warp(readyAt - 1);
        vm.prank(operatorAddr);
        vm.expectRevert(abi.encodeWithSelector(KoperasiPool.WithdrawalNotReady.selector, readyAt));
        koperasiPool.executeWithdrawal(PAYOUT);

        vm.warp(readyAt);
        vm.expectEmit(true, false, false, true);
        emit WithdrawalExecuted(PAYOUT, AMOUNT, offRampAddr);
        vm.prank(operatorAddr);
        koperasiPool.executeWithdrawal(PAYOUT);

        assertEq(token.balanceOf(offRampAddr), AMOUNT);
        assertEq(koperasiPool.pendingWithdrawals(), 0);
        assertEq(koperasiPool.idleCash(), POOL_FUNDS - AMOUNT);
        assertEq(koperasiPool.poolValue(), POOL_FUNDS - AMOUNT);
        (uint256 amount,,, uint8 state) = koperasiPool.getWithdrawal(PAYOUT);
        assertEq(amount, AMOUNT);
        assertEq(state, EXECUTED);
        assertEscrowInvariant();
    }

    function test_execute_twiceReverts() public {
        requestPoolWithdrawal(AMOUNT, PAYOUT);
        vm.warp(START_TIME + Limits.DEFAULT_WITHDRAW_DELAY);
        vm.startPrank(operatorAddr);
        koperasiPool.executeWithdrawal(PAYOUT);
        vm.expectRevert(abi.encodeWithSelector(KoperasiPool.WithdrawalNotPending.selector, EXECUTED));
        koperasiPool.executeWithdrawal(PAYOUT);
        vm.stopPrank();
    }

    function test_execute_unknownRequestReverts() public {
        vm.prank(operatorAddr);
        vm.expectRevert(abi.encodeWithSelector(KoperasiPool.WithdrawalNotPending.selector, NONE));
        koperasiPool.executeWithdrawal(PAYOUT);
    }

    function test_execute_cancelledReverts() public {
        requestPoolWithdrawal(AMOUNT, PAYOUT);
        cancelPoolWithdrawal(PAYOUT, managerPk);
        vm.warp(START_TIME + Limits.DEFAULT_WITHDRAW_DELAY);
        vm.prank(operatorAddr);
        vm.expectRevert(abi.encodeWithSelector(KoperasiPool.WithdrawalNotPending.selector, CANCELLED));
        koperasiPool.executeWithdrawal(PAYOUT);
    }

    function test_execute_whilePausedReverts() public {
        requestPoolWithdrawal(AMOUNT, PAYOUT);
        vm.warp(START_TIME + Limits.DEFAULT_WITHDRAW_DELAY);
        vm.prank(pauserAddr);
        koperasiPool.pause();
        vm.prank(operatorAddr);
        vm.expectRevert(KoperasiPool.Paused.selector);
        koperasiPool.executeWithdrawal(PAYOUT);
        assertEq(koperasiPool.pendingWithdrawals(), AMOUNT);
    }

    function test_execute_requiresOperator() public {
        requestPoolWithdrawal(AMOUNT, PAYOUT);
        vm.warp(START_TIME + Limits.DEFAULT_WITHDRAW_DELAY);
        vm.prank(stranger);
        vm.expectRevert(KoperasiPool.NotOperator.selector);
        koperasiPool.executeWithdrawal(PAYOUT);
    }

    /// @dev Review Focus 4: a withdrawal is paid only to the account registered when it was requested.
    function test_execute_revertsWhenWithdrawalAccountChanged() public {
        requestPoolWithdrawal(AMOUNT, PAYOUT);
        bytes32 newRef = keccak256("withdrawal-account-2");
        governPool(ChangeKind.SetWithdrawalAccount, abi.encode(newRef));
        assertEq(poolGovernance.withdrawalAccountRef(), newRef);
        vm.warp(START_TIME + Limits.DEFAULT_WITHDRAW_DELAY);

        vm.prank(operatorAddr);
        vm.expectRevert(KoperasiPool.WithdrawalAccountChanged.selector);
        koperasiPool.executeWithdrawal(PAYOUT);

        // The funds stay reserved until the request is cancelled.
        assertEq(koperasiPool.pendingWithdrawals(), AMOUNT);
        assertEq(token.balanceOf(offRampAddr), 0);
        (,,, uint8 state) = koperasiPool.getWithdrawal(PAYOUT);
        assertEq(state, PENDING);
        assertEscrowInvariant();

        cancelPoolWithdrawal(PAYOUT, officerPk);
        assertEq(koperasiPool.pendingWithdrawals(), 0);
        assertEq(koperasiPool.idleCash(), POOL_FUNDS);
        assertEscrowInvariant();
    }

    function test_request_storesOffRamp() public {
        requestPoolWithdrawal(AMOUNT, PAYOUT);
        assertEq(koperasiPool.withdrawalOffRamp(PAYOUT), offRampAddr);
    }

    /// @dev The off-ramp is pinned at request time, like the withdrawal account.
    function test_execute_revertsWhenOffRampChanged() public {
        requestPoolWithdrawal(AMOUNT, PAYOUT);
        address newOffRamp = makeAddr("offRamp2");
        governPool(ChangeKind.SetOffRamp, abi.encode(newOffRamp));
        assertEq(poolGovernance.offRamp(), newOffRamp);
        vm.warp(START_TIME + Limits.DEFAULT_WITHDRAW_DELAY);

        vm.prank(operatorAddr);
        vm.expectRevert(KoperasiPool.WithdrawalOffRampChanged.selector);
        koperasiPool.executeWithdrawal(PAYOUT);

        assertEq(koperasiPool.pendingWithdrawals(), AMOUNT);
        assertEq(token.balanceOf(offRampAddr), 0);
        assertEq(token.balanceOf(newOffRamp), 0);
        assertEscrowInvariant();

        cancelPoolWithdrawal(PAYOUT, officerPk);
        assertEq(koperasiPool.pendingWithdrawals(), 0);
        assertEq(koperasiPool.idleCash(), POOL_FUNDS);
        assertEscrowInvariant();
    }

    /// @dev The delay is stored at request time; a later, shorter `withdrawDelay` does not shorten it.
    function test_execute_storedDelayWinsOverLoweredParam() public {
        // A 10 day delay is longer than the 72 hour change delay, so the lowering lands before it elapses.
        PoolParams memory longDelay = defaultParams();
        longDelay.withdrawDelay = 10 days;
        governPool(ChangeKind.SetParams, abi.encode(longDelay));
        requestPoolWithdrawal(AMOUNT, PAYOUT);
        (,, uint256 readyAt,) = koperasiPool.getWithdrawal(PAYOUT);
        assertEq(readyAt, vm.getBlockTimestamp() + 10 days);

        PoolParams memory shortDelay = defaultParams();
        shortDelay.withdrawDelay = 5 minutes;
        governPool(ChangeKind.SetParams, abi.encode(shortDelay));
        assertEq(poolGovernance.getParams().withdrawDelay, 5 minutes);
        assertLt(vm.getBlockTimestamp(), readyAt - 1);

        vm.warp(readyAt - 1);
        vm.prank(operatorAddr);
        vm.expectRevert(abi.encodeWithSelector(KoperasiPool.WithdrawalNotReady.selector, readyAt));
        koperasiPool.executeWithdrawal(PAYOUT);

        vm.warp(readyAt);
        vm.prank(operatorAddr);
        koperasiPool.executeWithdrawal(PAYOUT);
        assertEq(token.balanceOf(offRampAddr), AMOUNT);
    }

    /// @dev Approvals bind the withdrawal account: ones signed for the old account fail after a switch.
    function test_request_approvalsForOldAccountRevertAfterSwitch() public {
        bytes32 changeId =
            proposePoolChange(ChangeKind.SetWithdrawalAccount, abi.encode(keccak256("withdrawal-account-2")));
        vm.warp(vm.getBlockTimestamp() + Limits.CHANGE_DELAY);
        // Signed while the old account is still registered, so the approvals are still within their deadline.
        SignedApproval[] memory approvals = withdrawApprovals(AMOUNT, PAYOUT);
        vm.prank(operatorAddr);
        poolGovernance.executeChange(changeId);

        vm.prank(operatorAddr);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.InvalidSignature.selector, manager));
        koperasiPool.requestWithdrawal(AMOUNT, PAYOUT, approvals);
        _assertNoWithdrawal(PAYOUT);
    }

    function test_execute_newRequestUsesNewAccount() public {
        bytes32 newRef = keccak256("withdrawal-account-2");
        governPool(ChangeKind.SetWithdrawalAccount, abi.encode(newRef));
        requestPoolWithdrawal(AMOUNT, PAYOUT);
        (, bytes32 accountRef,,) = koperasiPool.getWithdrawal(PAYOUT);
        assertEq(accountRef, newRef);

        vm.warp(vm.getBlockTimestamp() + Limits.DEFAULT_WITHDRAW_DELAY);
        vm.prank(operatorAddr);
        koperasiPool.executeWithdrawal(PAYOUT);
        assertEq(token.balanceOf(offRampAddr), AMOUNT);
    }

    // -- cancel ----------------------------------------------------------------

    function test_cancel_byOfficerReturnsFunds() public {
        requestPoolWithdrawal(AMOUNT, PAYOUT);

        SignedApproval memory a = signPool(officerPk, Action.CancelWithdrawal, PAYOUT, bytes32(0));
        vm.expectEmit(true, false, false, true);
        emit WithdrawalCancelled(PAYOUT, officer);
        vm.prank(operatorAddr);
        koperasiPool.cancelWithdrawal(PAYOUT, a);

        assertEq(koperasiPool.pendingWithdrawals(), 0);
        assertEq(koperasiPool.idleCash(), POOL_FUNDS);
        assertEq(koperasiPool.poolValue(), POOL_FUNDS);
        (uint256 amount,,, uint8 state) = koperasiPool.getWithdrawal(PAYOUT);
        assertEq(amount, AMOUNT);
        assertEq(state, CANCELLED);
        assertEscrowInvariant();
    }

    function test_cancel_worksWhilePaused() public {
        requestPoolWithdrawal(AMOUNT, PAYOUT);
        vm.prank(pauserAddr);
        koperasiPool.pause();

        cancelPoolWithdrawal(PAYOUT, supervisorPk);

        assertEq(koperasiPool.idleCash(), POOL_FUNDS);
        assertEq(koperasiPool.pendingWithdrawals(), 0);
        assertEscrowInvariant();
    }

    function test_cancel_afterDelayStillWorks() public {
        requestPoolWithdrawal(AMOUNT, PAYOUT);
        vm.warp(START_TIME + Limits.DEFAULT_WITHDRAW_DELAY + 1 days);
        cancelPoolWithdrawal(PAYOUT, managerPk);
        assertEq(koperasiPool.idleCash(), POOL_FUNDS);
    }

    function test_cancel_byUnregisteredSignerReverts() public {
        requestPoolWithdrawal(AMOUNT, PAYOUT);
        SignedApproval memory a = signPool(strangerPk, Action.CancelWithdrawal, PAYOUT, bytes32(0));
        vm.prank(operatorAddr);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.SignerNotRegistered.selector, stranger));
        koperasiPool.cancelWithdrawal(PAYOUT, a);
        assertEq(koperasiPool.pendingWithdrawals(), AMOUNT);
    }

    function test_cancel_twiceReverts() public {
        requestPoolWithdrawal(AMOUNT, PAYOUT);
        cancelPoolWithdrawal(PAYOUT, officerPk);
        SignedApproval memory a = signPool(officerPk, Action.CancelWithdrawal, PAYOUT, bytes32(0));
        vm.prank(operatorAddr);
        vm.expectRevert(abi.encodeWithSelector(KoperasiPool.WithdrawalNotPending.selector, CANCELLED));
        koperasiPool.cancelWithdrawal(PAYOUT, a);
    }

    function test_cancel_afterExecutionReverts() public {
        requestPoolWithdrawal(AMOUNT, PAYOUT);
        vm.warp(START_TIME + Limits.DEFAULT_WITHDRAW_DELAY);
        vm.prank(operatorAddr);
        koperasiPool.executeWithdrawal(PAYOUT);

        SignedApproval memory a = signPool(officerPk, Action.CancelWithdrawal, PAYOUT, bytes32(0));
        vm.prank(operatorAddr);
        vm.expectRevert(abi.encodeWithSelector(KoperasiPool.WithdrawalNotPending.selector, EXECUTED));
        koperasiPool.cancelWithdrawal(PAYOUT, a);
    }

    function test_cancel_unknownRequestReverts() public {
        SignedApproval memory a = signPool(officerPk, Action.CancelWithdrawal, PAYOUT, bytes32(0));
        vm.prank(operatorAddr);
        vm.expectRevert(abi.encodeWithSelector(KoperasiPool.WithdrawalNotPending.selector, NONE));
        koperasiPool.cancelWithdrawal(PAYOUT, a);
    }

    /// @dev A signer's approval is enough: if the relayer is down or hostile, anyone can submit the signed cancel.
    function test_cancel_worksWithoutOperatorRole() public {
        requestPoolWithdrawal(AMOUNT, PAYOUT);
        SignedApproval memory a = signPool(officerPk, Action.CancelWithdrawal, PAYOUT, bytes32(0));

        vm.expectEmit(true, false, false, true);
        emit WithdrawalCancelled(PAYOUT, officer);
        vm.prank(stranger);
        koperasiPool.cancelWithdrawal(PAYOUT, a);

        assertEq(koperasiPool.pendingWithdrawals(), 0);
        assertEq(koperasiPool.idleCash(), POOL_FUNDS);
        (,,, uint8 state) = koperasiPool.getWithdrawal(PAYOUT);
        assertEq(state, CANCELLED);
        assertEscrowInvariant();
    }

    function test_cancel_byStrangerWhilePausedWorks() public {
        requestPoolWithdrawal(AMOUNT, PAYOUT);
        vm.prank(pauserAddr);
        koperasiPool.pause();
        SignedApproval memory a = signPool(supervisorPk, Action.CancelWithdrawal, PAYOUT, bytes32(0));
        vm.prank(stranger);
        koperasiPool.cancelWithdrawal(PAYOUT, a);
        assertEq(koperasiPool.pendingWithdrawals(), 0);
    }

    function test_cancel_byStrangerWithInvalidApprovalReverts() public {
        requestPoolWithdrawal(AMOUNT, PAYOUT);

        // signed by a non-signer
        SignedApproval memory a = signPool(strangerPk, Action.CancelWithdrawal, PAYOUT, bytes32(0));
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.SignerNotRegistered.selector, stranger));
        koperasiPool.cancelWithdrawal(PAYOUT, a);

        // signed by an officer, but for another action
        a = signPool(officerPk, Action.Cancel, PAYOUT, bytes32(0));
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.InvalidSignature.selector, officer));
        koperasiPool.cancelWithdrawal(PAYOUT, a);

        // signed by an officer, for another request
        a = signPool(officerPk, Action.CancelWithdrawal, keccak256("other-request"), bytes32(0));
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.InvalidSignature.selector, officer));
        koperasiPool.cancelWithdrawal(PAYOUT, a);

        assertEq(koperasiPool.pendingWithdrawals(), AMOUNT);
    }

    // -- interaction with lending ----------------------------------------------

    function test_pendingWithdrawalCannotFundDisbursement() public {
        bytes32 loanId = keccak256("loan-1");
        // Rp5 million loan is within the pool limit while the pool still holds Rp50 million.
        originate(loanId, Grade.B, 500_000_000, 500_000_000, 8);
        // Reserve all but Rp1 million, which is below the loan principal.
        requestPoolWithdrawal(POOL_FUNDS - 100_000_000, PAYOUT);
        assertEq(koperasiPool.idleCash(), 100_000_000);

        vm.prank(operatorAddr);
        vm.expectRevert(KoperasiPool.InsufficientIdleCash.selector);
        koperasiPool.disburse(loanId, keccak256("ref"));
        assertEscrowInvariant();

        // Once the request is cancelled the money is available again.
        cancelPoolWithdrawal(PAYOUT, officerPk);
        vm.prank(operatorAddr);
        koperasiPool.disburse(loanId, keccak256("ref"));
        assertEq(koperasiPool.idleCash(), POOL_FUNDS - 500_000_000);
        assertEscrowInvariant();
    }

    function test_multipleRequestsKeepInvariant() public {
        requestPoolWithdrawal(AMOUNT, PAYOUT);
        requestPoolWithdrawal(2 * AMOUNT, keccak256("payout-2"));
        assertEq(koperasiPool.pendingWithdrawals(), 3 * AMOUNT);
        assertEq(koperasiPool.idleCash(), POOL_FUNDS - 3 * AMOUNT);
        assertEscrowInvariant();

        vm.warp(START_TIME + Limits.DEFAULT_WITHDRAW_DELAY);
        vm.prank(operatorAddr);
        koperasiPool.executeWithdrawal(keccak256("payout-2"));
        assertEq(koperasiPool.pendingWithdrawals(), AMOUNT);
        assertEscrowInvariant();
        cancelPoolWithdrawal(PAYOUT, officerPk);
        assertEq(koperasiPool.pendingWithdrawals(), 0);
        assertEq(koperasiPool.idleCash(), POOL_FUNDS - 2 * AMOUNT);
        assertEscrowInvariant();
    }

    // -- helpers ---------------------------------------------------------------

    function _paramsHash(uint256 amount) private pure returns (bytes32) {
        return keccak256(abi.encode(amount, WITHDRAWAL_ACCOUNT_REF));
    }

    function _assertNoWithdrawal(bytes32 requestId) private view {
        (,,, uint8 state) = koperasiPool.getWithdrawal(requestId);
        assertEq(state, NONE);
        assertEq(koperasiPool.pendingWithdrawals(), 0);
        assertEq(koperasiPool.idleCash(), POOL_FUNDS);
    }
}
