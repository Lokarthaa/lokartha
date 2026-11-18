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
        bytes32 id = _request(AMOUNT, PAYOUT);

        assertEq(id, PAYOUT);
        assertEq(koperasiPool.idleCash(), POOL_FUNDS - AMOUNT);
        assertEq(koperasiPool.pendingWithdrawals(), AMOUNT);
        assertEq(koperasiPool.poolValue(), POOL_FUNDS - AMOUNT);
        (uint256 amount, bytes32 accountRef, uint256 readyAt, uint8 state) = koperasiPool.getWithdrawal(PAYOUT);
        assertEq(amount, AMOUNT);
        assertEq(accountRef, WITHDRAWAL_ACCOUNT_REF);
        assertEq(readyAt, executableAt);
        assertEq(state, PENDING);
        _assertEscrowInvariant();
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
        _govern(ChangeKind.SetParams, abi.encode(p));

        _request(AMOUNT, PAYOUT);
        (,, uint256 readyAt,) = koperasiPool.getWithdrawal(PAYOUT);
        assertEq(readyAt, vm.getBlockTimestamp() + 1 hours);
    }

    function test_request_exactlyIdleCashSucceeds() public {
        _request(POOL_FUNDS, PAYOUT);
        assertEq(koperasiPool.idleCash(), 0);
        assertEq(koperasiPool.pendingWithdrawals(), POOL_FUNDS);
        _assertEscrowInvariant();
    }

    function test_request_amountAboveIdleCashReverts() public {
        SignedApproval[] memory approvals = _approvals(POOL_FUNDS + 1, PAYOUT);
        vm.prank(operatorAddr);
        vm.expectRevert(KoperasiPool.InsufficientIdleCash.selector);
        koperasiPool.requestWithdrawal(POOL_FUNDS + 1, PAYOUT, approvals);
    }

    function test_request_zeroAmountReverts() public {
        SignedApproval[] memory approvals = _approvals(0, PAYOUT);
        vm.prank(operatorAddr);
        vm.expectRevert(KoperasiPool.ZeroAmount.selector);
        koperasiPool.requestWithdrawal(0, PAYOUT, approvals);
    }

    function test_request_zeroPayoutRefReverts() public {
        SignedApproval[] memory approvals = _approvals(AMOUNT, bytes32(0));
        vm.prank(operatorAddr);
        vm.expectRevert(KoperasiPool.ZeroPayoutRef.selector);
        koperasiPool.requestWithdrawal(AMOUNT, bytes32(0), approvals);
    }

    function test_request_payoutRefCannotBeReused() public {
        _request(AMOUNT, PAYOUT);
        SignedApproval[] memory approvals = _approvals(AMOUNT, PAYOUT);
        vm.prank(operatorAddr);
        vm.expectRevert(KoperasiPool.PayoutRefAlreadyUsed.selector);
        koperasiPool.requestWithdrawal(AMOUNT, PAYOUT, approvals);
    }

    function test_request_payoutRefCannotBeReusedAfterCancel() public {
        _request(AMOUNT, PAYOUT);
        _cancel(PAYOUT, officerPk);
        SignedApproval[] memory approvals = _approvals(AMOUNT, PAYOUT);
        vm.prank(operatorAddr);
        vm.expectRevert(KoperasiPool.PayoutRefAlreadyUsed.selector);
        koperasiPool.requestWithdrawal(AMOUNT, PAYOUT, approvals);
    }

    function test_request_managerTwiceReverts() public {
        SignedApproval[] memory approvals = new SignedApproval[](2);
        approvals[0] = _sign(managerPk, Action.Withdraw, PAYOUT, _paramsHash(AMOUNT));
        approvals[1] = _sign(managerPk, Action.Withdraw, PAYOUT, _paramsHash(AMOUNT));
        vm.prank(operatorAddr);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.WrongSignerRole.selector, manager));
        koperasiPool.requestWithdrawal(AMOUNT, PAYOUT, approvals);
        _assertNoWithdrawal(PAYOUT);
    }

    function test_request_supervisorOnlyReverts() public {
        SignedApproval[] memory approvals = new SignedApproval[](1);
        approvals[0] = _sign(supervisorPk, Action.Withdraw, PAYOUT, _paramsHash(AMOUNT));
        vm.prank(operatorAddr);
        vm.expectRevert(PoolGovernance.ApprovalCountMismatch.selector);
        koperasiPool.requestWithdrawal(AMOUNT, PAYOUT, approvals);
        _assertNoWithdrawal(PAYOUT);
    }

    function test_request_officerInsteadOfSupervisorReverts() public {
        SignedApproval[] memory approvals = new SignedApproval[](2);
        approvals[0] = _sign(managerPk, Action.Withdraw, PAYOUT, _paramsHash(AMOUNT));
        approvals[1] = _sign(officerPk, Action.Withdraw, PAYOUT, _paramsHash(AMOUNT));
        vm.prank(operatorAddr);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.WrongSignerRole.selector, officer));
        koperasiPool.requestWithdrawal(AMOUNT, PAYOUT, approvals);
        _assertNoWithdrawal(PAYOUT);
    }

    function test_request_approvalForOtherAmountReverts() public {
        SignedApproval[] memory approvals = _approvals(AMOUNT, PAYOUT);
        vm.prank(operatorAddr);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.InvalidSignature.selector, manager));
        koperasiPool.requestWithdrawal(AMOUNT + 1, PAYOUT, approvals);
        _assertNoWithdrawal(PAYOUT);
    }

    function test_request_requiresOperator() public {
        SignedApproval[] memory approvals = _approvals(AMOUNT, PAYOUT);
        vm.prank(stranger);
        vm.expectRevert(KoperasiPool.NotOperator.selector);
        koperasiPool.requestWithdrawal(AMOUNT, PAYOUT, approvals);
    }

    function test_request_whilePausedReverts() public {
        SignedApproval[] memory approvals = _approvals(AMOUNT, PAYOUT);
        vm.prank(pauserAddr);
        koperasiPool.pause();
        vm.prank(operatorAddr);
        vm.expectRevert(KoperasiPool.Paused.selector);
        koperasiPool.requestWithdrawal(AMOUNT, PAYOUT, approvals);
    }

    // -- execute ---------------------------------------------------------------

    function test_execute_afterDelayPaysOffRamp() public {
        _request(AMOUNT, PAYOUT);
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
        _assertEscrowInvariant();
    }

    function test_execute_twiceReverts() public {
        _request(AMOUNT, PAYOUT);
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
        _request(AMOUNT, PAYOUT);
        _cancel(PAYOUT, managerPk);
        vm.warp(START_TIME + Limits.DEFAULT_WITHDRAW_DELAY);
        vm.prank(operatorAddr);
        vm.expectRevert(abi.encodeWithSelector(KoperasiPool.WithdrawalNotPending.selector, CANCELLED));
        koperasiPool.executeWithdrawal(PAYOUT);
    }

    function test_execute_whilePausedReverts() public {
        _request(AMOUNT, PAYOUT);
        vm.warp(START_TIME + Limits.DEFAULT_WITHDRAW_DELAY);
        vm.prank(pauserAddr);
        koperasiPool.pause();
        vm.prank(operatorAddr);
        vm.expectRevert(KoperasiPool.Paused.selector);
        koperasiPool.executeWithdrawal(PAYOUT);
        assertEq(koperasiPool.pendingWithdrawals(), AMOUNT);
    }

    function test_execute_requiresOperator() public {
        _request(AMOUNT, PAYOUT);
        vm.warp(START_TIME + Limits.DEFAULT_WITHDRAW_DELAY);
        vm.prank(stranger);
        vm.expectRevert(KoperasiPool.NotOperator.selector);
        koperasiPool.executeWithdrawal(PAYOUT);
    }

    /// @dev Review Focus 4: a withdrawal is paid only to the account registered when it was requested.
    function test_execute_revertsWhenWithdrawalAccountChanged() public {
        _request(AMOUNT, PAYOUT);
        bytes32 newRef = keccak256("withdrawal-account-2");
        _govern(ChangeKind.SetWithdrawalAccount, abi.encode(newRef));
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
        _assertEscrowInvariant();

        _cancel(PAYOUT, officerPk);
        assertEq(koperasiPool.pendingWithdrawals(), 0);
        assertEq(koperasiPool.idleCash(), POOL_FUNDS);
        _assertEscrowInvariant();
    }

    function test_request_storesOffRamp() public {
        _request(AMOUNT, PAYOUT);
        assertEq(koperasiPool.withdrawalOffRamp(PAYOUT), offRampAddr);
    }

    /// @dev The off-ramp is pinned at request time, like the withdrawal account.
    function test_execute_revertsWhenOffRampChanged() public {
        _request(AMOUNT, PAYOUT);
        address newOffRamp = makeAddr("offRamp2");
        _govern(ChangeKind.SetOffRamp, abi.encode(newOffRamp));
        assertEq(poolGovernance.offRamp(), newOffRamp);
        vm.warp(START_TIME + Limits.DEFAULT_WITHDRAW_DELAY);

        vm.prank(operatorAddr);
        vm.expectRevert(KoperasiPool.WithdrawalOffRampChanged.selector);
        koperasiPool.executeWithdrawal(PAYOUT);

        assertEq(koperasiPool.pendingWithdrawals(), AMOUNT);
        assertEq(token.balanceOf(offRampAddr), 0);
        assertEq(token.balanceOf(newOffRamp), 0);
        _assertEscrowInvariant();

        _cancel(PAYOUT, officerPk);
        assertEq(koperasiPool.pendingWithdrawals(), 0);
        assertEq(koperasiPool.idleCash(), POOL_FUNDS);
        _assertEscrowInvariant();
    }

    /// @dev The delay is stored at request time; a later, shorter `withdrawDelay` does not shorten it.
    function test_execute_storedDelayWinsOverLoweredParam() public {
        // A 10 day delay is longer than the 72 hour change delay, so the lowering lands before it elapses.
        PoolParams memory longDelay = defaultParams();
        longDelay.withdrawDelay = 10 days;
        _govern(ChangeKind.SetParams, abi.encode(longDelay));
        _request(AMOUNT, PAYOUT);
        (,, uint256 readyAt,) = koperasiPool.getWithdrawal(PAYOUT);
        assertEq(readyAt, vm.getBlockTimestamp() + 10 days);

        PoolParams memory shortDelay = defaultParams();
        shortDelay.withdrawDelay = 5 minutes;
        _govern(ChangeKind.SetParams, abi.encode(shortDelay));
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
        bytes32 changeId = _propose(ChangeKind.SetWithdrawalAccount, abi.encode(keccak256("withdrawal-account-2")));
        vm.warp(vm.getBlockTimestamp() + Limits.CHANGE_DELAY);
        // Signed while the old account is still registered, so the approvals are still within their deadline.
        SignedApproval[] memory approvals = _approvals(AMOUNT, PAYOUT);
        vm.prank(operatorAddr);
        poolGovernance.executeChange(changeId);

        vm.prank(operatorAddr);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.InvalidSignature.selector, manager));
        koperasiPool.requestWithdrawal(AMOUNT, PAYOUT, approvals);
        _assertNoWithdrawal(PAYOUT);
    }

    function test_execute_newRequestUsesNewAccount() public {
        bytes32 newRef = keccak256("withdrawal-account-2");
        _govern(ChangeKind.SetWithdrawalAccount, abi.encode(newRef));
        _request(AMOUNT, PAYOUT);
        (, bytes32 accountRef,,) = koperasiPool.getWithdrawal(PAYOUT);
        assertEq(accountRef, newRef);

        vm.warp(vm.getBlockTimestamp() + Limits.DEFAULT_WITHDRAW_DELAY);
        vm.prank(operatorAddr);
        koperasiPool.executeWithdrawal(PAYOUT);
        assertEq(token.balanceOf(offRampAddr), AMOUNT);
    }

    // -- cancel ----------------------------------------------------------------

    function test_cancel_byOfficerReturnsFunds() public {
        _request(AMOUNT, PAYOUT);

        SignedApproval memory a = _sign(officerPk, Action.CancelWithdrawal, PAYOUT, bytes32(0));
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
        _assertEscrowInvariant();
    }

    function test_cancel_worksWhilePaused() public {
        _request(AMOUNT, PAYOUT);
        vm.prank(pauserAddr);
        koperasiPool.pause();

        _cancel(PAYOUT, supervisorPk);

        assertEq(koperasiPool.idleCash(), POOL_FUNDS);
        assertEq(koperasiPool.pendingWithdrawals(), 0);
        _assertEscrowInvariant();
    }

    function test_cancel_afterDelayStillWorks() public {
        _request(AMOUNT, PAYOUT);
        vm.warp(START_TIME + Limits.DEFAULT_WITHDRAW_DELAY + 1 days);
        _cancel(PAYOUT, managerPk);
        assertEq(koperasiPool.idleCash(), POOL_FUNDS);
    }

    function test_cancel_byUnregisteredSignerReverts() public {
        _request(AMOUNT, PAYOUT);
        SignedApproval memory a = _sign(strangerPk, Action.CancelWithdrawal, PAYOUT, bytes32(0));
        vm.prank(operatorAddr);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.SignerNotRegistered.selector, stranger));
        koperasiPool.cancelWithdrawal(PAYOUT, a);
        assertEq(koperasiPool.pendingWithdrawals(), AMOUNT);
    }

    function test_cancel_twiceReverts() public {
        _request(AMOUNT, PAYOUT);
        _cancel(PAYOUT, officerPk);
        SignedApproval memory a = _sign(officerPk, Action.CancelWithdrawal, PAYOUT, bytes32(0));
        vm.prank(operatorAddr);
        vm.expectRevert(abi.encodeWithSelector(KoperasiPool.WithdrawalNotPending.selector, CANCELLED));
        koperasiPool.cancelWithdrawal(PAYOUT, a);
    }

    function test_cancel_afterExecutionReverts() public {
        _request(AMOUNT, PAYOUT);
        vm.warp(START_TIME + Limits.DEFAULT_WITHDRAW_DELAY);
        vm.prank(operatorAddr);
        koperasiPool.executeWithdrawal(PAYOUT);

        SignedApproval memory a = _sign(officerPk, Action.CancelWithdrawal, PAYOUT, bytes32(0));
        vm.prank(operatorAddr);
        vm.expectRevert(abi.encodeWithSelector(KoperasiPool.WithdrawalNotPending.selector, EXECUTED));
        koperasiPool.cancelWithdrawal(PAYOUT, a);
    }

    function test_cancel_unknownRequestReverts() public {
        SignedApproval memory a = _sign(officerPk, Action.CancelWithdrawal, PAYOUT, bytes32(0));
        vm.prank(operatorAddr);
        vm.expectRevert(abi.encodeWithSelector(KoperasiPool.WithdrawalNotPending.selector, NONE));
        koperasiPool.cancelWithdrawal(PAYOUT, a);
    }

    function test_cancel_requiresOperator() public {
        _request(AMOUNT, PAYOUT);
        SignedApproval memory a = _sign(officerPk, Action.CancelWithdrawal, PAYOUT, bytes32(0));
        vm.prank(stranger);
        vm.expectRevert(KoperasiPool.NotOperator.selector);
        koperasiPool.cancelWithdrawal(PAYOUT, a);
    }

    // -- interaction with lending ----------------------------------------------

    function test_pendingWithdrawalCannotFundDisbursement() public {
        bytes32 loanId = keccak256("loan-1");
        // Rp5 million loan is within the pool limit while the pool still holds Rp50 million.
        originate(loanId, Grade.B, 500_000_000, 500_000_000, 8);
        // Reserve all but Rp1 million, which is below the loan principal.
        _request(POOL_FUNDS - 100_000_000, PAYOUT);
        assertEq(koperasiPool.idleCash(), 100_000_000);

        vm.prank(operatorAddr);
        vm.expectRevert(KoperasiPool.InsufficientIdleCash.selector);
        koperasiPool.disburse(loanId, keccak256("ref"));
        _assertEscrowInvariant();

        // Once the request is cancelled the money is available again.
        _cancel(PAYOUT, officerPk);
        vm.prank(operatorAddr);
        koperasiPool.disburse(loanId, keccak256("ref"));
        assertEq(koperasiPool.idleCash(), POOL_FUNDS - 500_000_000);
        _assertEscrowInvariant();
    }

    function test_multipleRequestsKeepInvariant() public {
        _request(AMOUNT, PAYOUT);
        _request(2 * AMOUNT, keccak256("payout-2"));
        assertEq(koperasiPool.pendingWithdrawals(), 3 * AMOUNT);
        assertEq(koperasiPool.idleCash(), POOL_FUNDS - 3 * AMOUNT);
        _assertEscrowInvariant();

        vm.warp(START_TIME + Limits.DEFAULT_WITHDRAW_DELAY);
        vm.prank(operatorAddr);
        koperasiPool.executeWithdrawal(keccak256("payout-2"));
        assertEq(koperasiPool.pendingWithdrawals(), AMOUNT);
        _assertEscrowInvariant();
        _cancel(PAYOUT, officerPk);
        assertEq(koperasiPool.pendingWithdrawals(), 0);
        assertEq(koperasiPool.idleCash(), POOL_FUNDS - 2 * AMOUNT);
        _assertEscrowInvariant();
    }

    // -- helpers ---------------------------------------------------------------

    function _paramsHash(uint256 amount) private pure returns (bytes32) {
        return keccak256(abi.encode(amount, WITHDRAWAL_ACCOUNT_REF));
    }

    function _sign(uint256 pk, Action a, bytes32 subject, bytes32 paramsHash) private returns (SignedApproval memory) {
        return signApproval(pk, address(poolGovernance), address(koperasiPool), a, subject, paramsHash, freshNonce());
    }

    /// @dev Manager and Supervisor approvals of `Withdraw` for the withdrawal account registered at deployment.
    function _approvals(uint256 amount, bytes32 payoutRef) private returns (SignedApproval[] memory approvals) {
        bytes32 paramsHash = keccak256(abi.encode(amount, poolGovernance.withdrawalAccountRef()));
        approvals = new SignedApproval[](2);
        approvals[0] = _sign(managerPk, Action.Withdraw, payoutRef, paramsHash);
        approvals[1] = _sign(supervisorPk, Action.Withdraw, payoutRef, paramsHash);
    }

    function _request(uint256 amount, bytes32 payoutRef) private returns (bytes32) {
        SignedApproval[] memory approvals = _approvals(amount, payoutRef);
        vm.prank(operatorAddr);
        return koperasiPool.requestWithdrawal(amount, payoutRef, approvals);
    }

    function _cancel(bytes32 requestId, uint256 signerPk) private {
        SignedApproval memory a = _sign(signerPk, Action.CancelWithdrawal, requestId, bytes32(0));
        vm.prank(operatorAddr);
        koperasiPool.cancelWithdrawal(requestId, a);
    }

    /// @dev Proposes a governance change with Manager and Supervisor approvals, waits out the delay and executes it.
    function _propose(ChangeKind kind, bytes memory payload) private returns (bytes32 changeId) {
        bytes32 subject = keccak256(abi.encode(kind, keccak256(payload)));
        SignedApproval[] memory approvals = new SignedApproval[](2);
        approvals[0] = _sign(managerPk, Action.ProposeChange, subject, bytes32(0));
        approvals[1] = _sign(supervisorPk, Action.ProposeChange, subject, bytes32(0));
        vm.prank(operatorAddr);
        changeId = poolGovernance.proposeChange(kind, payload, approvals);
    }

    /// @dev Proposes a governance change with Manager and Supervisor approvals, waits out the delay and executes it.
    function _govern(ChangeKind kind, bytes memory payload) private {
        bytes32 changeId = _propose(kind, payload);
        vm.warp(vm.getBlockTimestamp() + Limits.CHANGE_DELAY);
        vm.prank(operatorAddr);
        poolGovernance.executeChange(changeId);
    }

    function _assertNoWithdrawal(bytes32 requestId) private view {
        (,,, uint8 state) = koperasiPool.getWithdrawal(requestId);
        assertEq(state, NONE);
        assertEq(koperasiPool.pendingWithdrawals(), 0);
        assertEq(koperasiPool.idleCash(), POOL_FUNDS);
    }

    function _assertEscrowInvariant() private view {
        assertEq(token.balanceOf(address(koperasiPool)), koperasiPool.idleCash() + koperasiPool.pendingWithdrawals());
    }
}
