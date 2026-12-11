// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {PoolGovernance} from "../src/PoolGovernance.sol";
import {IRoleRegistry} from "../src/interfaces/IRoleRegistry.sol";
import {
    Action,
    ChangeKind,
    Limits,
    PoolParams,
    Roles,
    SignedApproval,
    SignerRole,
    Signers
} from "../src/types/LokarthaTypes.sol";
import {Fixture} from "./utils/Fixture.sol";
import {MockKoperasiPool} from "./utils/MockKoperasiPool.sol";
import {MockPoolRegistry} from "./utils/MockPoolRegistry.sol";

contract PoolGovernanceChangesTest is Fixture {
    PoolGovernance internal gov;
    MockPoolRegistry internal registry;
    MockKoperasiPool internal pool;

    address internal operator = makeAddr("operator");
    address internal admin = makeAddr("admin");
    address internal offRamp = makeAddr("offRamp");
    address internal newOffRamp = makeAddr("newOffRamp");

    bytes32 internal constant ACCOUNT_REF = keccak256("withdrawal-account");

    uint256 internal _nonce;

    function setUp() public {
        vm.warp(1_800_000_000);
        registry = new MockPoolRegistry();
        registry.setRole(Roles.OPERATOR, operator, true);
        registry.setRole(Roles.ADMIN, admin, true);
        pool = new MockKoperasiPool();
        gov = PoolGovernance(Clones.clone(address(new PoolGovernance())));
        gov.initialize(
            address(pool), IRoleRegistry(address(registry)), _signers(), defaultParams(), offRamp, ACCOUNT_REF
        );
    }

    // -- helpers -------------------------------------------------------------

    function _signers() internal view returns (Signers memory s) {
        s.officers = new address[](2);
        s.officers[0] = officer;
        s.officers[1] = officer2;
        s.managers = new address[](1);
        s.managers[0] = manager;
        s.supervisors = new address[](1);
        s.supervisors[0] = supervisor;
    }

    function _sign(uint256 pk, Action action, bytes32 subject) internal returns (SignedApproval memory) {
        return signApproval(pk, address(gov), address(pool), action, subject, bytes32(0), ++_nonce);
    }

    function _changeSubject(ChangeKind kind, bytes memory payload) internal pure returns (bytes32) {
        return keccak256(abi.encode(kind, keccak256(payload)));
    }

    function _managerSupervisor(ChangeKind kind, bytes memory payload) internal returns (SignedApproval[] memory arr) {
        bytes32 subject = _changeSubject(kind, payload);
        arr = new SignedApproval[](2);
        arr[0] = _sign(managerPk, Action.ProposeChange, subject);
        arr[1] = _sign(supervisorPk, Action.ProposeChange, subject);
    }

    function _propose(ChangeKind kind, bytes memory payload) internal returns (bytes32 changeId) {
        SignedApproval[] memory approvals = _managerSupervisor(kind, payload);
        vm.prank(operator);
        changeId = gov.proposeChange(kind, payload, approvals);
    }

    function _execute(bytes32 changeId) internal {
        vm.prank(operator);
        gov.executeChange(changeId);
    }

    function _cancel(bytes32 changeId, uint256 pk) internal {
        SignedApproval memory a = _sign(pk, Action.CancelChange, changeId);
        gov.cancelChange(changeId, a);
    }

    function _proposeAndExecute(ChangeKind kind, bytes memory payload) internal {
        bytes32 id = _propose(kind, payload);
        vm.warp(vm.getBlockTimestamp() + Limits.CHANGE_DELAY);
        _execute(id);
    }

    function _newSigners() internal returns (Signers memory s) {
        s.officers = new address[](1);
        s.officers[0] = makeAddr("newOfficer");
        s.managers = new address[](1);
        s.managers[0] = makeAddr("newManager");
        s.supervisors = new address[](1);
        s.supervisors[0] = makeAddr("newSupervisor");
    }

    function _proposeRecovery(Signers memory s) internal returns (bytes32 id) {
        vm.prank(admin);
        id = gov.proposeRecovery(s);
    }

    function _expectProposeReverts(ChangeKind kind, bytes memory payload, bytes memory err) internal {
        SignedApproval[] memory approvals = _managerSupervisor(kind, payload);
        vm.prank(operator);
        vm.expectRevert(err);
        gov.proposeChange(kind, payload, approvals);
    }

    // -- proposeChange -------------------------------------------------------

    function test_proposeChange_storesChangeAndEmits() public {
        bytes memory payload = abi.encode(newOffRamp);
        SignedApproval[] memory approvals = _managerSupervisor(ChangeKind.SetOffRamp, payload);
        uint256 executableAt = vm.getBlockTimestamp() + Limits.CHANGE_DELAY;

        vm.prank(operator);
        bytes32 id = gov.proposeChange(ChangeKind.SetOffRamp, payload, approvals);

        (ChangeKind kind, bytes memory stored, uint256 when) = gov.pendingChange(id);
        assertEq(uint8(kind), uint8(ChangeKind.SetOffRamp));
        assertEq(stored, payload);
        assertEq(when, executableAt);
        assertEq(gov.offRamp(), offRamp); // nothing applied yet
        assertTrue(gov.nonceUsed(manager, 1));
        assertTrue(gov.nonceUsed(supervisor, 2));
        // changeId depends on the proposal count, so two identical proposals differ
        bytes32 id2 = _propose(ChangeKind.SetOffRamp, payload);
        assertTrue(id != id2);
    }

    function test_proposeChange_emitsChangeProposed() public {
        bytes memory payload = abi.encode(newOffRamp);
        SignedApproval[] memory approvals = _managerSupervisor(ChangeKind.SetOffRamp, payload);
        bytes32 expectedId = keccak256(abi.encode(ChangeKind.SetOffRamp, keccak256(payload), uint256(0)));

        vm.expectEmit(true, false, false, true, address(gov));
        emit PoolGovernance.ChangeProposed(
            expectedId, ChangeKind.SetOffRamp, payload, vm.getBlockTimestamp() + Limits.CHANGE_DELAY
        );
        vm.prank(operator);
        bytes32 id = gov.proposeChange(ChangeKind.SetOffRamp, payload, approvals);
        assertEq(id, expectedId);
    }

    function test_proposeChange_nonOperatorReverts() public {
        bytes memory payload = abi.encode(newOffRamp);
        SignedApproval[] memory approvals = _managerSupervisor(ChangeKind.SetOffRamp, payload);
        vm.prank(stranger);
        vm.expectRevert(PoolGovernance.NotOperator.selector);
        gov.proposeChange(ChangeKind.SetOffRamp, payload, approvals);

        // a signer is not an operator either
        vm.prank(manager);
        vm.expectRevert(PoolGovernance.NotOperator.selector);
        gov.proposeChange(ChangeKind.SetOffRamp, payload, approvals);
    }

    function test_proposeChange_supervisorTwiceWithoutManagerReverts() public {
        bytes memory payload = abi.encode(newOffRamp);
        bytes32 subject = _changeSubject(ChangeKind.SetOffRamp, payload);
        SignedApproval[] memory approvals = new SignedApproval[](2);
        approvals[0] = _sign(supervisorPk, Action.ProposeChange, subject);
        approvals[1] = _sign(supervisorPk, Action.ProposeChange, subject);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.WrongSignerRole.selector, supervisor));
        gov.proposeChange(ChangeKind.SetOffRamp, payload, approvals);
    }

    function test_proposeChange_managerOnlyOrOfficerReverts() public {
        bytes memory payload = abi.encode(newOffRamp);
        bytes32 subject = _changeSubject(ChangeKind.SetOffRamp, payload);

        SignedApproval[] memory one = new SignedApproval[](1);
        one[0] = _sign(managerPk, Action.ProposeChange, subject);
        vm.prank(operator);
        vm.expectRevert(PoolGovernance.ApprovalCountMismatch.selector);
        gov.proposeChange(ChangeKind.SetOffRamp, payload, one);

        SignedApproval[] memory officerAndSupervisor = new SignedApproval[](2);
        officerAndSupervisor[0] = _sign(officerPk, Action.ProposeChange, subject);
        officerAndSupervisor[1] = _sign(supervisorPk, Action.ProposeChange, subject);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.WrongSignerRole.selector, officer));
        gov.proposeChange(ChangeKind.SetOffRamp, payload, officerAndSupervisor);

        vm.prank(operator);
        vm.expectRevert(PoolGovernance.NoApprovals.selector);
        gov.proposeChange(ChangeKind.SetOffRamp, payload, new SignedApproval[](0));
    }

    function test_proposeChange_approvalsBoundToPayloadAndKind() public {
        bytes memory signedPayload = abi.encode(newOffRamp);
        SignedApproval[] memory approvals = _managerSupervisor(ChangeKind.SetOffRamp, signedPayload);

        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.InvalidSignature.selector, manager));
        gov.proposeChange(ChangeKind.SetOffRamp, abi.encode(makeAddr("attacker")), approvals);

        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.InvalidSignature.selector, manager));
        gov.proposeChange(ChangeKind.RemoveSigner, signedPayload, approvals);
    }

    function test_proposeChange_approvalsCannotBeReplayed() public {
        bytes memory payload = abi.encode(newOffRamp);
        SignedApproval[] memory approvals = _managerSupervisor(ChangeKind.SetOffRamp, payload);
        vm.prank(operator);
        gov.proposeChange(ChangeKind.SetOffRamp, payload, approvals);

        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.NonceAlreadyUsed.selector, manager, 1));
        gov.proposeChange(ChangeKind.SetOffRamp, payload, approvals);
    }

    function test_proposeChange_worksWhilePaused() public {
        pool.setPaused(true);
        _propose(ChangeKind.SetOffRamp, abi.encode(newOffRamp));
    }

    // -- payload validation at propose ---------------------------------------

    function test_proposeChange_zeroOffRampReverts() public {
        _expectProposeReverts(
            ChangeKind.SetOffRamp, abi.encode(address(0)), abi.encodePacked(PoolGovernance.ZeroAddress.selector)
        );
    }

    function test_proposeChange_setOffRampToARegisteredPoolReverts() public {
        address otherPool = makeAddr("otherPool");
        registry.setPool(otherPool, true);
        bytes memory payload = abi.encode(otherPool);
        SignedApproval[] memory approvals = _managerSupervisor(ChangeKind.SetOffRamp, payload);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.PayoutDestinationIsPool.selector, otherPool));
        gov.proposeChange(ChangeKind.SetOffRamp, payload, approvals);
    }

    /// @dev A destination that became a registered pool between proposal and execution is refused at execution.
    function test_executeChange_setOffRampRefusesAPoolRegisteredMeanwhile() public {
        bytes32 id = _propose(ChangeKind.SetOffRamp, abi.encode(newOffRamp));
        registry.setPool(newOffRamp, true);
        vm.warp(vm.getBlockTimestamp() + Limits.CHANGE_DELAY);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.PayoutDestinationIsPool.selector, newOffRamp));
        gov.executeChange(id);
        assertEq(gov.offRamp(), offRamp);
    }

    function test_proposeChange_paramsOutOfBoundsRevert() public {
        PoolParams memory p = defaultParams();
        p.aprBps[1] = Limits.MAX_APR_BPS + 1;
        _expectProposeReverts(
            ChangeKind.SetParams, abi.encode(p), abi.encodePacked(PoolGovernance.InvalidParams.selector)
        );

        p = defaultParams();
        p.aprBps[1] = 700;
        _expectProposeReverts(
            ChangeKind.SetParams, abi.encode(p), abi.encodePacked(PoolGovernance.InvalidParams.selector)
        );

        p = defaultParams();
        p.aprBps[1] = 1300;
        _expectProposeReverts(
            ChangeKind.SetParams, abi.encode(p), abi.encodePacked(PoolGovernance.InvalidParams.selector)
        );

        p = defaultParams();
        p.maxLoanBps = 0;
        _expectProposeReverts(
            ChangeKind.SetParams, abi.encode(p), abi.encodePacked(PoolGovernance.InvalidParams.selector)
        );

        p = defaultParams();
        p.withdrawDelay = Limits.MIN_WITHDRAW_DELAY - 1;
        _expectProposeReverts(
            ChangeKind.SetParams, abi.encode(p), abi.encodePacked(PoolGovernance.InvalidParams.selector)
        );

        p = defaultParams();
        p.serviceFeeBps = Limits.MAX_SERVICE_FEE_BPS + 1;
        _expectProposeReverts(
            ChangeKind.SetParams, abi.encode(p), abi.encodePacked(PoolGovernance.InvalidParams.selector)
        );
    }

    function test_proposeChange_addSignerWithNoneRoleReverts() public {
        _expectProposeReverts(
            ChangeKind.AddSigner,
            abi.encode(makeAddr("newOfficer"), SignerRole.None),
            abi.encodePacked(PoolGovernance.InvalidSignerRole.selector)
        );
    }

    function test_proposeChange_addSignerZeroAddressReverts() public {
        _expectProposeReverts(
            ChangeKind.AddSigner,
            abi.encode(address(0), SignerRole.Officer),
            abi.encodePacked(PoolGovernance.ZeroAddress.selector)
        );
    }

    function test_proposeChange_malformedPayloadReverts() public {
        bytes memory payload = hex"1234";
        SignedApproval[] memory approvals = _managerSupervisor(ChangeKind.SetOffRamp, payload);
        vm.prank(operator);
        // abi.decode of a malformed payload reverts without data.
        vm.expectRevert(bytes(""));
        gov.proposeChange(ChangeKind.SetOffRamp, payload, approvals);
    }

    // -- executeChange -------------------------------------------------------

    function test_executeChange_setOffRampAfterDelay() public {
        bytes32 id = _propose(ChangeKind.SetOffRamp, abi.encode(newOffRamp));

        vm.warp(vm.getBlockTimestamp() + Limits.CHANGE_DELAY - 1);
        vm.prank(operator);
        vm.expectRevert(PoolGovernance.TimelockNotElapsed.selector);
        gov.executeChange(id);
        assertEq(gov.offRamp(), offRamp);

        vm.warp(vm.getBlockTimestamp() + 1);
        vm.expectEmit(true, false, false, false, address(gov));
        emit PoolGovernance.ChangeExecuted(id);
        _execute(id);
        assertEq(gov.offRamp(), newOffRamp);

        // consumed: it cannot run twice
        vm.prank(operator);
        vm.expectRevert(PoolGovernance.ChangeNotPending.selector);
        gov.executeChange(id);
    }

    function test_executeChange_nonOperatorReverts() public {
        bytes32 id = _propose(ChangeKind.SetOffRamp, abi.encode(newOffRamp));
        vm.warp(vm.getBlockTimestamp() + Limits.CHANGE_DELAY);
        vm.prank(stranger);
        vm.expectRevert(PoolGovernance.NotOperator.selector);
        gov.executeChange(id);
    }

    function test_executeChange_unknownIdReverts() public {
        vm.prank(operator);
        vm.expectRevert(PoolGovernance.ChangeNotPending.selector);
        gov.executeChange(keccak256("nope"));
    }

    function test_executeChange_setParams() public {
        PoolParams memory p = defaultParams();
        p.aprBps = [uint16(800), 1000, 1150];
        p.withdrawDelay = 1 hours;
        _proposeAndExecute(ChangeKind.SetParams, abi.encode(p));

        PoolParams memory got = gov.getParams();
        assertEq(got.aprBps[0], 800);
        assertEq(got.aprBps[2], 1150);
        assertEq(got.withdrawDelay, 1 hours);
        assertEq(got.maxLoanBps, p.maxLoanBps);
    }

    function test_executeChange_setWithdrawalAccount() public {
        bytes32 newRef = keccak256("new-account");
        _proposeAndExecute(ChangeKind.SetWithdrawalAccount, abi.encode(newRef));
        assertEq(gov.withdrawalAccountRef(), newRef);
    }

    function test_executeChange_addSigner() public {
        address newOfficer = makeAddr("newOfficer");
        _proposeAndExecute(ChangeKind.AddSigner, abi.encode(newOfficer, SignerRole.Officer));
        assertEq(uint8(gov.roleOf(newOfficer)), uint8(SignerRole.Officer));
    }

    function test_executeChange_addSignerAlreadyRegisteredReverts() public {
        bytes32 id = _propose(ChangeKind.AddSigner, abi.encode(manager, SignerRole.Officer));
        vm.warp(vm.getBlockTimestamp() + Limits.CHANGE_DELAY);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.SignerAlreadyRegistered.selector, manager));
        gov.executeChange(id);
        assertEq(uint8(gov.roleOf(manager)), uint8(SignerRole.Manager));
    }

    function test_executeChange_addSignerBeyondRoleCapReverts() public {
        for (uint256 i; i < Limits.MAX_SIGNERS_PER_ROLE - 2; ++i) {
            _proposeAndExecute(ChangeKind.AddSigner, abi.encode(address(uint160(0x2000 + i)), SignerRole.Officer));
        }
        bytes32 id = _propose(ChangeKind.AddSigner, abi.encode(address(0x3000), SignerRole.Officer));
        vm.warp(vm.getBlockTimestamp() + Limits.CHANGE_DELAY);
        vm.prank(operator);
        vm.expectRevert(PoolGovernance.InvalidSignerCount.selector);
        gov.executeChange(id);
    }

    function test_executeChange_removeSigner() public {
        _proposeAndExecute(ChangeKind.RemoveSigner, abi.encode(officer));
        assertEq(uint8(gov.roleOf(officer)), uint8(SignerRole.None));
        assertEq(uint8(gov.roleOf(officer2)), uint8(SignerRole.Officer));

        // the removed officer's approvals are no longer accepted
        bytes32 id = _propose(ChangeKind.SetOffRamp, abi.encode(newOffRamp));
        SignedApproval memory a = _sign(officerPk, Action.CancelChange, id);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.SignerNotRegistered.selector, officer));
        gov.cancelChange(id, a);
    }

    function test_executeChange_removeLastSignerOfRoleReverts() public {
        bytes32 id = _propose(ChangeKind.RemoveSigner, abi.encode(manager));
        vm.warp(vm.getBlockTimestamp() + Limits.CHANGE_DELAY);
        vm.prank(operator);
        vm.expectRevert(PoolGovernance.InvalidSignerCount.selector);
        gov.executeChange(id);
        assertEq(uint8(gov.roleOf(manager)), uint8(SignerRole.Manager));
    }

    function test_executeChange_removeUnknownSignerReverts() public {
        bytes32 id = _propose(ChangeKind.RemoveSigner, abi.encode(stranger));
        vm.warp(vm.getBlockTimestamp() + Limits.CHANGE_DELAY);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.SignerNotRegistered.selector, stranger));
        gov.executeChange(id);
    }

    function test_executeChange_removeAddedSignerKeepsOthers() public {
        address extra = makeAddr("extra");
        _proposeAndExecute(ChangeKind.AddSigner, abi.encode(extra, SignerRole.Manager));
        _proposeAndExecute(ChangeKind.RemoveSigner, abi.encode(manager));
        assertEq(uint8(gov.roleOf(manager)), uint8(SignerRole.None));
        assertEq(uint8(gov.roleOf(extra)), uint8(SignerRole.Manager));
    }

    function test_executeChange_pausedReverts() public {
        bytes32 id = _propose(ChangeKind.SetOffRamp, abi.encode(newOffRamp));
        vm.warp(vm.getBlockTimestamp() + Limits.CHANGE_DELAY);
        pool.setPaused(true);
        vm.prank(operator);
        vm.expectRevert(PoolGovernance.PoolPaused.selector);
        gov.executeChange(id);

        pool.setPaused(false);
        _execute(id);
        assertEq(gov.offRamp(), newOffRamp);
    }

    // -- cancelChange --------------------------------------------------------

    function test_cancelChange_officerCancelsDuringDelay() public {
        bytes32 id = _propose(ChangeKind.SetOffRamp, abi.encode(newOffRamp));
        vm.warp(vm.getBlockTimestamp() + 1 hours);

        vm.expectEmit(true, true, false, false, address(gov));
        emit PoolGovernance.ChangeCancelled(id, officer);
        _cancel(id, officerPk);

        vm.warp(vm.getBlockTimestamp() + Limits.CHANGE_DELAY);
        vm.prank(operator);
        vm.expectRevert(PoolGovernance.ChangeNotPending.selector);
        gov.executeChange(id);
        assertEq(gov.offRamp(), offRamp);
    }

    function test_cancelChange_anySignerRoleCanCancel() public {
        bytes32 id = _propose(ChangeKind.SetOffRamp, abi.encode(newOffRamp));
        _cancel(id, supervisorPk);
        id = _propose(ChangeKind.SetOffRamp, abi.encode(newOffRamp));
        _cancel(id, managerPk);
    }

    /// @dev Regression of the final review PoC: a signer targeted by RemoveSigner could cancel its own removal.
    function test_cancelChange_signerCannotCancelItsOwnRemoval() public {
        bytes32 id = _propose(ChangeKind.RemoveSigner, abi.encode(officer));
        SignedApproval memory own = _sign(officerPk, Action.CancelChange, id);
        vm.expectRevert(PoolGovernance.CannotCancelOwnRemoval.selector);
        gov.cancelChange(id, own);
        (,, uint256 when) = gov.pendingChange(id);
        assertTrue(when != 0);

        // any other signer still can, of any role
        _cancel(id, officer2Pk);
        (,, when) = gov.pendingChange(id);
        assertEq(when, 0);
    }

    function test_cancelChange_otherSignersCanCancelARemoval() public {
        bytes32 id = _propose(ChangeKind.RemoveSigner, abi.encode(officer));
        _cancel(id, managerPk);
        id = _propose(ChangeKind.RemoveSigner, abi.encode(officer));
        _cancel(id, supervisorPk);
    }

    function test_cancelChange_removalOfSomeoneElseCanBeCancelledByAnyOfficer() public {
        bytes32 id = _propose(ChangeKind.RemoveSigner, abi.encode(officer2));
        _cancel(id, officerPk);
        (,, uint256 when) = gov.pendingChange(id);
        assertEq(when, 0);
    }

    function test_cancelChange_ownPayloadOfOtherKindsIsNotRestricted() public {
        // an AddSigner for the officer's own address is not a removal; the officer may cancel it
        bytes32 id = _propose(ChangeKind.AddSigner, abi.encode(officer, SignerRole.Manager));
        _cancel(id, officerPk);
    }

    function test_cancelChange_nonSignerReverts() public {
        bytes32 id = _propose(ChangeKind.SetOffRamp, abi.encode(newOffRamp));
        SignedApproval memory a = _sign(strangerPk, Action.CancelChange, id);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.SignerNotRegistered.selector, stranger));
        gov.cancelChange(id, a);
    }

    function test_cancelChange_unknownIdReverts() public {
        bytes32 id = keccak256("nope");
        SignedApproval memory a = _sign(officerPk, Action.CancelChange, id);
        vm.expectRevert(PoolGovernance.ChangeNotPending.selector);
        gov.cancelChange(id, a);
    }

    function test_cancelChange_signatureForOtherChangeReverts() public {
        bytes32 id1 = _propose(ChangeKind.SetOffRamp, abi.encode(newOffRamp));
        bytes32 id2 = _propose(ChangeKind.SetOffRamp, abi.encode(makeAddr("other")));
        SignedApproval memory a = _sign(officerPk, Action.CancelChange, id1);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.InvalidSignature.selector, officer));
        gov.cancelChange(id2, a);
    }

    function test_cancelChange_worksWhilePaused() public {
        bytes32 id = _propose(ChangeKind.SetOffRamp, abi.encode(newOffRamp));
        pool.setPaused(true);
        _cancel(id, officerPk);
        (,, uint256 when) = gov.pendingChange(id);
        assertEq(when, 0);
    }

    // -- recovery ------------------------------------------------------------

    function test_proposeRecovery_storesAndEmits() public {
        Signers memory s = _newSigners();
        bytes32 expectedId = keccak256(abi.encode(keccak256(abi.encode(s)), uint256(0)));

        vm.expectEmit(true, false, false, true, address(gov));
        emit PoolGovernance.RecoveryProposed(expectedId, vm.getBlockTimestamp() + Limits.RECOVERY_DELAY);
        bytes32 id = _proposeRecovery(s);

        assertEq(id, expectedId);
        (bytes32 pendingId, uint256 when) = gov.pendingRecovery();
        assertEq(pendingId, id);
        assertEq(when, vm.getBlockTimestamp() + Limits.RECOVERY_DELAY);
        // nothing changes until execution
        assertEq(uint8(gov.roleOf(officer)), uint8(SignerRole.Officer));
    }

    function test_proposeRecovery_nonAdminReverts() public {
        Signers memory s = _newSigners();
        vm.prank(operator);
        vm.expectRevert(PoolGovernance.NotAdmin.selector);
        gov.proposeRecovery(s);
        vm.prank(manager);
        vm.expectRevert(PoolGovernance.NotAdmin.selector);
        gov.proposeRecovery(s);
    }

    function test_proposeRecovery_invalidSignersRevert() public {
        Signers memory s = _newSigners();
        s.officers = new address[](0);
        vm.prank(admin);
        vm.expectRevert(PoolGovernance.InvalidSignerCount.selector);
        gov.proposeRecovery(s);

        s = _newSigners();
        s.managers = new address[](Limits.MAX_SIGNERS_PER_ROLE + 1);
        for (uint256 i; i < s.managers.length; ++i) {
            s.managers[i] = address(uint160(0x4000 + i));
        }
        vm.prank(admin);
        vm.expectRevert(PoolGovernance.InvalidSignerCount.selector);
        gov.proposeRecovery(s);

        s = _newSigners();
        s.supervisors[0] = address(0);
        vm.prank(admin);
        vm.expectRevert(PoolGovernance.ZeroAddress.selector);
        gov.proposeRecovery(s);

        s = _newSigners();
        s.supervisors[0] = s.officers[0];
        vm.prank(admin);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.SignerAlreadyRegistered.selector, s.officers[0]));
        gov.proposeRecovery(s);
    }

    function test_proposeRecovery_secondWhilePendingReverts() public {
        _proposeRecovery(_newSigners());
        Signers memory s = _newSigners();
        vm.prank(admin);
        vm.expectRevert(PoolGovernance.RecoveryAlreadyPending.selector);
        gov.proposeRecovery(s);
    }

    function test_executeRecovery_replacesAllSigners() public {
        Signers memory s = _newSigners();
        bytes32 id = _proposeRecovery(s);

        vm.warp(vm.getBlockTimestamp() + Limits.RECOVERY_DELAY - 1);
        vm.prank(operator);
        vm.expectRevert(PoolGovernance.TimelockNotElapsed.selector);
        gov.executeRecovery();

        vm.warp(vm.getBlockTimestamp() + 1);
        vm.expectEmit(true, false, false, false, address(gov));
        emit PoolGovernance.RecoveryExecuted(id);
        vm.prank(operator);
        gov.executeRecovery();

        assertEq(uint8(gov.roleOf(officer)), uint8(SignerRole.None));
        assertEq(uint8(gov.roleOf(officer2)), uint8(SignerRole.None));
        assertEq(uint8(gov.roleOf(manager)), uint8(SignerRole.None));
        assertEq(uint8(gov.roleOf(supervisor)), uint8(SignerRole.None));
        assertEq(uint8(gov.roleOf(s.officers[0])), uint8(SignerRole.Officer));
        assertEq(uint8(gov.roleOf(s.managers[0])), uint8(SignerRole.Manager));
        assertEq(uint8(gov.roleOf(s.supervisors[0])), uint8(SignerRole.Supervisor));

        (bytes32 pendingId, uint256 when) = gov.pendingRecovery();
        assertEq(pendingId, bytes32(0));
        assertEq(when, 0);

        // old signers are no longer recognized (SetParams: SetOffRamp is frozen during the recovery cooldown)
        bytes memory payload = abi.encode(defaultParams());
        SignedApproval[] memory approvals = _managerSupervisor(ChangeKind.SetParams, payload);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.SignerNotRegistered.selector, manager));
        gov.proposeChange(ChangeKind.SetParams, payload, approvals);
    }

    function test_executeRecovery_newSignersCanApprove() public {
        (address newManager, uint256 newManagerPk) = makeAddrAndKey("newManager");
        (address newSupervisor, uint256 newSupervisorPk) = makeAddrAndKey("newSupervisor");
        Signers memory s = _newSigners();
        assertEq(s.managers[0], newManager);
        assertEq(s.supervisors[0], newSupervisor);
        _proposeRecovery(s);
        vm.warp(vm.getBlockTimestamp() + Limits.RECOVERY_DELAY);
        vm.prank(operator);
        gov.executeRecovery();

        bytes memory payload = abi.encode(defaultParams());
        bytes32 subject = _changeSubject(ChangeKind.SetParams, payload);
        SignedApproval[] memory approvals = new SignedApproval[](2);
        approvals[0] = _sign(newManagerPk, Action.ProposeChange, subject);
        approvals[1] = _sign(newSupervisorPk, Action.ProposeChange, subject);
        vm.prank(operator);
        gov.proposeChange(ChangeKind.SetParams, payload, approvals);
    }

    function test_executeRecovery_oldSignerMayHoldNewRole() public {
        Signers memory s = _newSigners();
        s.managers[0] = officer; // an old officer is promoted
        _proposeRecovery(s);
        vm.warp(vm.getBlockTimestamp() + Limits.RECOVERY_DELAY);
        vm.prank(operator);
        gov.executeRecovery();
        assertEq(uint8(gov.roleOf(officer)), uint8(SignerRole.Manager));
        assertEq(uint8(gov.roleOf(officer2)), uint8(SignerRole.None));
    }

    function test_executeRecovery_noPendingReverts() public {
        vm.prank(operator);
        vm.expectRevert(PoolGovernance.NoPendingRecovery.selector);
        gov.executeRecovery();
    }

    function test_executeRecovery_nonOperatorReverts() public {
        _proposeRecovery(_newSigners());
        vm.warp(vm.getBlockTimestamp() + Limits.RECOVERY_DELAY);
        vm.prank(admin);
        vm.expectRevert(PoolGovernance.NotOperator.selector);
        gov.executeRecovery();
    }

    function test_executeRecovery_pausedReverts() public {
        _proposeRecovery(_newSigners());
        vm.warp(vm.getBlockTimestamp() + Limits.RECOVERY_DELAY);
        pool.setPaused(true);
        vm.prank(operator);
        vm.expectRevert(PoolGovernance.PoolPaused.selector);
        gov.executeRecovery();

        pool.setPaused(false);
        vm.prank(operator);
        gov.executeRecovery();
    }

    function _recover() internal returns (Signers memory s) {
        s = _newSigners();
        _proposeRecovery(s);
        vm.warp(vm.getBlockTimestamp() + Limits.RECOVERY_DELAY);
        vm.prank(operator);
        gov.executeRecovery();
    }

    // -- recovery cooldown -----------------------------------------------------

    /// @dev Proposes `kind`/`payload` as the replacement signers (new manager and supervisor) after `_recover`.
    function _proposeAsNewSigners(ChangeKind kind, bytes memory payload) internal returns (bytes32 id) {
        (, uint256 newManagerPk) = makeAddrAndKey("newManager");
        (, uint256 newSupervisorPk) = makeAddrAndKey("newSupervisor");
        bytes32 subject = _changeSubject(kind, payload);
        SignedApproval[] memory approvals = new SignedApproval[](2);
        approvals[0] = _sign(newManagerPk, Action.ProposeChange, subject);
        approvals[1] = _sign(newSupervisorPk, Action.ProposeChange, subject);
        vm.prank(operator);
        id = gov.proposeChange(kind, payload, approvals);
    }

    function test_recoveredAt_isZeroUntilARecoveryExecutes() public {
        assertEq(gov.recoveredAt(), 0);
        _recover();
        assertEq(gov.recoveredAt(), vm.getBlockTimestamp());
    }

    function test_proposeChange_setOffRampRevertsDuringRecoveryCooldown() public {
        _recover();
        uint256 until = vm.getBlockTimestamp() + Limits.RECOVERY_COOLDOWN;
        bytes memory payload = abi.encode(newOffRamp);
        bytes32 subject = _changeSubject(ChangeKind.SetOffRamp, payload);
        (, uint256 newManagerPk) = makeAddrAndKey("newManager");
        (, uint256 newSupervisorPk) = makeAddrAndKey("newSupervisor");
        SignedApproval[] memory approvals = new SignedApproval[](2);
        approvals[0] = _sign(newManagerPk, Action.ProposeChange, subject);
        approvals[1] = _sign(newSupervisorPk, Action.ProposeChange, subject);

        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.RecoveryCooldown.selector, until));
        gov.proposeChange(ChangeKind.SetOffRamp, payload, approvals);

        // one second before the cooldown ends still reverts, exactly at the end it works
        vm.warp(until - 1);
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.RecoveryCooldown.selector, until));
        gov.proposeChange(ChangeKind.SetOffRamp, payload, approvals);

        vm.warp(until);
        bytes32 id = _proposeAsNewSigners(ChangeKind.SetOffRamp, payload);
        vm.warp(vm.getBlockTimestamp() + Limits.CHANGE_DELAY);
        _execute(id);
        assertEq(gov.offRamp(), newOffRamp);
    }

    function test_proposeChange_setWithdrawalAccountRevertsDuringRecoveryCooldown() public {
        _recover();
        uint256 until = vm.getBlockTimestamp() + Limits.RECOVERY_COOLDOWN;
        bytes memory payload = abi.encode(keccak256("other-account"));
        bytes32 subject = _changeSubject(ChangeKind.SetWithdrawalAccount, payload);
        (, uint256 newManagerPk) = makeAddrAndKey("newManager");
        (, uint256 newSupervisorPk) = makeAddrAndKey("newSupervisor");
        SignedApproval[] memory approvals = new SignedApproval[](2);
        approvals[0] = _sign(newManagerPk, Action.ProposeChange, subject);
        approvals[1] = _sign(newSupervisorPk, Action.ProposeChange, subject);

        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.RecoveryCooldown.selector, until));
        gov.proposeChange(ChangeKind.SetWithdrawalAccount, payload, approvals);

        vm.warp(until);
        bytes32 id = _proposeAsNewSigners(ChangeKind.SetWithdrawalAccount, payload);
        vm.warp(vm.getBlockTimestamp() + Limits.CHANGE_DELAY);
        _execute(id);
        assertEq(gov.withdrawalAccountRef(), keccak256("other-account"));
    }

    function test_proposeChange_otherKindsAreUnaffectedByRecoveryCooldown() public {
        _recover();
        PoolParams memory p = defaultParams();
        p.serviceFeeBps = 100;
        _proposeAsNewSigners(ChangeKind.SetParams, abi.encode(p));
        _proposeAsNewSigners(ChangeKind.AddSigner, abi.encode(makeAddr("extraOfficer"), SignerRole.Officer));
        _proposeAsNewSigners(ChangeKind.RemoveSigner, abi.encode(makeAddr("newOfficer")));
    }

    function test_executeRecovery_voidsPendingChange() public {
        bytes32 changeId = _propose(ChangeKind.SetOffRamp, abi.encode(newOffRamp));
        _recover(); // also waits past the change's 72h
        vm.prank(operator);
        vm.expectRevert(PoolGovernance.StaleChange.selector);
        gov.executeChange(changeId);
        assertEq(gov.offRamp(), offRamp);
    }

    function test_executeRecovery_voidsPendingAddSigner() public {
        address attacker = makeAddr("attacker");
        bytes32 changeId = _propose(ChangeKind.AddSigner, abi.encode(attacker, SignerRole.Supervisor));
        _recover();
        vm.prank(operator);
        vm.expectRevert(PoolGovernance.StaleChange.selector);
        gov.executeChange(changeId);
        assertEq(uint8(gov.roleOf(attacker)), uint8(SignerRole.None));
    }

    function test_executeRecovery_voidsPendingRemoveSigner() public {
        Signers memory s = _newSigners();
        s.officers[0] = officer2;
        bytes32 changeId = _propose(ChangeKind.RemoveSigner, abi.encode(s.managers[0]));
        _proposeRecovery(s);
        vm.warp(vm.getBlockTimestamp() + Limits.RECOVERY_DELAY);
        vm.prank(operator);
        gov.executeRecovery();
        vm.prank(operator);
        vm.expectRevert(PoolGovernance.StaleChange.selector);
        gov.executeChange(changeId);
        assertEq(uint8(gov.roleOf(s.managers[0])), uint8(SignerRole.Manager));
    }

    function test_executeRecovery_staleChangeCanStillBeCancelledByNewSigner() public {
        (, uint256 newOfficerPk) = makeAddrAndKey("newOfficer");
        bytes32 changeId = _propose(ChangeKind.SetOffRamp, abi.encode(newOffRamp));
        _recover();
        gov.cancelChange(changeId, _sign(newOfficerPk, Action.CancelChange, changeId));
        (,, uint256 when) = gov.pendingChange(changeId);
        assertEq(when, 0);
    }

    function test_executeRecovery_changeProposedByNewSignersExecutes() public {
        _recover();
        vm.warp(vm.getBlockTimestamp() + Limits.RECOVERY_COOLDOWN); // SetOffRamp is frozen until then
        (, uint256 newManagerPk) = makeAddrAndKey("newManager");
        (, uint256 newSupervisorPk) = makeAddrAndKey("newSupervisor");
        bytes memory payload = abi.encode(newOffRamp);
        bytes32 subject = _changeSubject(ChangeKind.SetOffRamp, payload);
        SignedApproval[] memory approvals = new SignedApproval[](2);
        approvals[0] = _sign(newManagerPk, Action.ProposeChange, subject);
        approvals[1] = _sign(newSupervisorPk, Action.ProposeChange, subject);
        vm.prank(operator);
        bytes32 id = gov.proposeChange(ChangeKind.SetOffRamp, payload, approvals);

        vm.warp(vm.getBlockTimestamp() + Limits.CHANGE_DELAY);
        _execute(id);
        assertEq(gov.offRamp(), newOffRamp);
    }

    function test_executeRecovery_cannotRunTwice() public {
        _recover();
        vm.prank(operator);
        vm.expectRevert(PoolGovernance.NoPendingRecovery.selector);
        gov.executeRecovery();
    }

    function test_executeRecovery_presignedOldApprovalsRejected() public {
        bytes memory payload = abi.encode(defaultParams());
        SignedApproval[] memory approvals = _managerSupervisor(ChangeKind.SetParams, payload); // unused
        _recover();
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.SignerNotRegistered.selector, manager));
        gov.proposeChange(ChangeKind.SetParams, payload, approvals);
    }

    function test_removeSigner_middleOfThreeKeepsStateConsistentThroughRecovery() public {
        (address extra,) = makeAddrAndKey("extra");
        _proposeAndExecute(ChangeKind.AddSigner, abi.encode(extra, SignerRole.Officer)); // [officer, officer2, extra]
        _proposeAndExecute(ChangeKind.RemoveSigner, abi.encode(officer2)); // middle element

        assertEq(uint8(gov.roleOf(officer2)), uint8(SignerRole.None));
        assertEq(uint8(gov.roleOf(officer)), uint8(SignerRole.Officer));
        assertEq(uint8(gov.roleOf(extra)), uint8(SignerRole.Officer));

        // the moved element is still removable, proving the array and mapping agree
        bytes32 id = _propose(ChangeKind.RemoveSigner, abi.encode(extra));
        gov.cancelChange(id, _sign(officerPk, Action.CancelChange, id)); // not extra: it cannot veto its own removal
        _proposeAndExecute(ChangeKind.RemoveSigner, abi.encode(extra));
        assertEq(uint8(gov.roleOf(extra)), uint8(SignerRole.None));
        _proposeAndExecute(ChangeKind.AddSigner, abi.encode(extra, SignerRole.Officer));

        _recover();
        assertEq(uint8(gov.roleOf(officer)), uint8(SignerRole.None));
        assertEq(uint8(gov.roleOf(officer2)), uint8(SignerRole.None));
        assertEq(uint8(gov.roleOf(extra)), uint8(SignerRole.None));
        assertEq(uint8(gov.roleOf(manager)), uint8(SignerRole.None));
        assertEq(uint8(gov.roleOf(supervisor)), uint8(SignerRole.None));
    }

    function test_cancelRecovery_managerCancels() public {
        bytes32 id = _proposeRecovery(_newSigners());
        vm.warp(vm.getBlockTimestamp() + 1 days);

        SignedApproval memory a = _sign(managerPk, Action.CancelRecovery, id);
        vm.expectEmit(true, true, false, false, address(gov));
        emit PoolGovernance.RecoveryCancelled(id, manager);
        gov.cancelRecovery(a);

        (bytes32 pendingId,) = gov.pendingRecovery();
        assertEq(pendingId, bytes32(0));
        vm.warp(vm.getBlockTimestamp() + Limits.RECOVERY_DELAY);
        vm.prank(operator);
        vm.expectRevert(PoolGovernance.NoPendingRecovery.selector);
        gov.executeRecovery();
        assertEq(uint8(gov.roleOf(officer)), uint8(SignerRole.Officer));

        // a fresh recovery can be proposed afterwards, with a new id
        bytes32 id2 = _proposeRecovery(_newSigners());
        assertTrue(id2 != id);
    }

    function test_cancelRecovery_supervisorCancels() public {
        bytes32 id = _proposeRecovery(_newSigners());
        SignedApproval memory a = _sign(supervisorPk, Action.CancelRecovery, id);
        vm.expectEmit(true, true, false, false, address(gov));
        emit PoolGovernance.RecoveryCancelled(id, supervisor);
        gov.cancelRecovery(a);
        (bytes32 pendingId,) = gov.pendingRecovery();
        assertEq(pendingId, bytes32(0));
    }

    /// @dev Regression of the final review PoC: a lone, possibly compromised Officer could cancel every recovery.
    function test_cancelRecovery_officerCannotCancel() public {
        bytes32 id = _proposeRecovery(_newSigners());
        SignedApproval memory a = _sign(officerPk, Action.CancelRecovery, id);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.WrongSignerRole.selector, officer));
        gov.cancelRecovery(a);
        (bytes32 pendingId,) = gov.pendingRecovery();
        assertEq(pendingId, id);

        a = _sign(officer2Pk, Action.CancelRecovery, id);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.WrongSignerRole.selector, officer2));
        gov.cancelRecovery(a);
    }

    function test_cancelRecovery_newSignerCannotCancel() public {
        (, uint256 newOfficerPk) = makeAddrAndKey("newOfficer");
        bytes32 id = _proposeRecovery(_newSigners());
        SignedApproval memory a = _sign(newOfficerPk, Action.CancelRecovery, id);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.SignerNotRegistered.selector, vm.addr(newOfficerPk)));
        gov.cancelRecovery(a);
    }

    function test_cancelRecovery_noPendingReverts() public {
        SignedApproval memory a = _sign(managerPk, Action.CancelRecovery, bytes32(0));
        vm.expectRevert(PoolGovernance.NoPendingRecovery.selector);
        gov.cancelRecovery(a);
    }

    function test_cancelRecovery_signatureForOtherActionReverts() public {
        bytes32 id = _proposeRecovery(_newSigners());
        SignedApproval memory a = _sign(managerPk, Action.CancelChange, id);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.InvalidSignature.selector, manager));
        gov.cancelRecovery(a);
    }

    function test_cancelRecovery_worksWhilePaused() public {
        bytes32 id = _proposeRecovery(_newSigners());
        pool.setPaused(true);
        SignedApproval memory a = _sign(supervisorPk, Action.CancelRecovery, id);
        gov.cancelRecovery(a);
    }
}
