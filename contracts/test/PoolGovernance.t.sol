// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Initializable} from "@openzeppelin/contracts/proxy/utils/Initializable.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {PoolGovernance} from "../src/PoolGovernance.sol";
import {IRoleRegistry} from "../src/interfaces/IRoleRegistry.sol";
import {Action, Limits, PoolParams, SignedApproval, SignerRole, Signers} from "../src/types/LokarthaTypes.sol";
import {Fixture} from "./utils/Fixture.sol";
import {MockERC1271Wallet} from "./utils/MockERC1271Wallet.sol";
import {MockRoleRegistry} from "./utils/MockRoleRegistry.sol";

contract PoolGovernanceTest is Fixture {
    PoolGovernance internal implementation;
    PoolGovernance internal gov;
    MockRoleRegistry internal registry;

    address internal pool = makeAddr("pool");
    address internal otherPool = makeAddr("otherPool");
    address internal offRamp = makeAddr("offRamp");

    bytes32 internal constant ACCOUNT_REF = keccak256("withdrawal-account");
    bytes32 internal constant SUBJECT = keccak256("loan-1");
    bytes32 internal constant PARAMS_HASH = keccak256("params");

    function setUp() public {
        vm.warp(1_800_000_000);
        registry = new MockRoleRegistry();
        implementation = new PoolGovernance();
        gov = _clone();
        gov.initialize(pool, IRoleRegistry(address(registry)), _signers(), defaultParams(), offRamp, ACCOUNT_REF);
    }

    // -- helpers -------------------------------------------------------------

    function _clone() internal returns (PoolGovernance) {
        return PoolGovernance(Clones.clone(address(implementation)));
    }

    function _signers() internal view returns (Signers memory s) {
        s.officers = new address[](2);
        s.officers[0] = officer;
        s.officers[1] = officer2;
        s.managers = new address[](1);
        s.managers[0] = manager;
        s.supervisors = new address[](1);
        s.supervisors[0] = supervisor;
    }

    function _initReverts(Signers memory s, PoolParams memory p, address ramp, bytes memory err) internal {
        PoolGovernance g = _clone();
        vm.expectRevert(err);
        g.initialize(pool, IRoleRegistry(address(registry)), s, p, ramp, ACCOUNT_REF);
    }

    function _sign(uint256 pk, uint256 nonce) internal view returns (SignedApproval memory) {
        return signApproval(pk, address(gov), pool, Action.StartReview, SUBJECT, PARAMS_HASH, nonce);
    }

    function _verify(SignedApproval[] memory approvals, SignerRole[] memory required) internal {
        vm.prank(pool);
        gov.verifyApprovals(Action.StartReview, SUBJECT, PARAMS_HASH, approvals, required);
    }

    function _one(SignedApproval memory a) internal pure returns (SignedApproval[] memory arr) {
        arr = new SignedApproval[](1);
        arr[0] = a;
    }

    function _two(SignedApproval memory a, SignedApproval memory b)
        internal
        pure
        returns (SignedApproval[] memory arr)
    {
        arr = new SignedApproval[](2);
        arr[0] = a;
        arr[1] = b;
    }

    function _roles(SignerRole a) internal pure returns (SignerRole[] memory arr) {
        arr = new SignerRole[](1);
        arr[0] = a;
    }

    function _roles(SignerRole a, SignerRole b) internal pure returns (SignerRole[] memory arr) {
        arr = new SignerRole[](2);
        arr[0] = a;
        arr[1] = b;
    }

    // -- initialize ----------------------------------------------------------

    function test_initialize_storesState() public view {
        assertEq(uint8(gov.roleOf(officer)), uint8(SignerRole.Officer));
        assertEq(uint8(gov.roleOf(officer2)), uint8(SignerRole.Officer));
        assertEq(uint8(gov.roleOf(manager)), uint8(SignerRole.Manager));
        assertEq(uint8(gov.roleOf(supervisor)), uint8(SignerRole.Supervisor));
        assertEq(uint8(gov.roleOf(stranger)), uint8(SignerRole.None));
        assertEq(gov.offRamp(), offRamp);
        assertEq(gov.withdrawalAccountRef(), ACCOUNT_REF);
        PoolParams memory p = gov.getParams();
        assertEq(p.aprBps[0], 900);
        assertEq(p.aprBps[1], 1050);
        assertEq(p.aprBps[2], 1200);
        assertEq(p.maxLoanBps, 2000);
        assertEq(p.singleApprovalLimit, 1_000_000_000);
        assertEq(p.maxOverrideBps, 12_000);
        assertEq(p.withdrawDelay, 24 hours);
        assertEq(p.serviceFeeBps, 0);
    }

    function test_initialize_secondCallReverts() public {
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        gov.initialize(pool, IRoleRegistry(address(registry)), _signers(), defaultParams(), offRamp, ACCOUNT_REF);
    }

    function test_initialize_implementationIsLocked() public {
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        implementation.initialize(
            pool, IRoleRegistry(address(registry)), _signers(), defaultParams(), offRamp, ACCOUNT_REF
        );
    }

    function test_initialize_zeroOffRampReverts() public {
        Signers memory s = _signers();
        PoolParams memory p = defaultParams();
        _initReverts(s, p, address(0), abi.encodePacked(PoolGovernance.ZeroAddress.selector));
    }

    function test_initialize_zeroPoolOrFactoryReverts() public {
        PoolGovernance g = _clone();
        vm.expectRevert(PoolGovernance.ZeroAddress.selector);
        g.initialize(address(0), IRoleRegistry(address(registry)), _signers(), defaultParams(), offRamp, ACCOUNT_REF);
        vm.expectRevert(PoolGovernance.ZeroAddress.selector);
        g.initialize(pool, IRoleRegistry(address(0)), _signers(), defaultParams(), offRamp, ACCOUNT_REF);
    }

    function test_initialize_paramsOutOfBoundsRevert() public {
        Signers memory s = _signers();

        PoolParams memory p = defaultParams();
        p.aprBps[2] = Limits.MAX_APR_BPS + 1;
        _initReverts(s, p, offRamp, abi.encodePacked(PoolGovernance.InvalidParams.selector));

        p = defaultParams();
        p.aprBps[0] = Limits.MIN_APR_BPS - 1;
        _initReverts(s, p, offRamp, abi.encodePacked(PoolGovernance.InvalidParams.selector));

        p = defaultParams();
        p.aprBps[1] = 0;
        _initReverts(s, p, offRamp, abi.encodePacked(PoolGovernance.InvalidParams.selector));

        p = defaultParams();
        p.aprBps[2] = 1300;
        _initReverts(s, p, offRamp, abi.encodePacked(PoolGovernance.InvalidParams.selector));

        p = defaultParams();
        p.aprBps[0] = 700;
        _initReverts(s, p, offRamp, abi.encodePacked(PoolGovernance.InvalidParams.selector));

        p = defaultParams();
        p.maxLoanBps = 0;
        _initReverts(s, p, offRamp, abi.encodePacked(PoolGovernance.InvalidParams.selector));

        p = defaultParams();
        p.maxLoanBps = Limits.MAX_MAX_LOAN_BPS + 1;
        _initReverts(s, p, offRamp, abi.encodePacked(PoolGovernance.InvalidParams.selector));

        p = defaultParams();
        p.maxOverrideBps = Limits.MIN_MAX_OVERRIDE_BPS - 1;
        _initReverts(s, p, offRamp, abi.encodePacked(PoolGovernance.InvalidParams.selector));

        p = defaultParams();
        p.withdrawDelay = Limits.MIN_WITHDRAW_DELAY - 1;
        _initReverts(s, p, offRamp, abi.encodePacked(PoolGovernance.InvalidParams.selector));

        p = defaultParams();
        p.serviceFeeBps = Limits.MAX_SERVICE_FEE_BPS + 1;
        _initReverts(s, p, offRamp, abi.encodePacked(PoolGovernance.InvalidParams.selector));

        p = defaultParams();
        p.singleApprovalLimit = 0;
        _initReverts(s, p, offRamp, abi.encodePacked(PoolGovernance.InvalidParams.selector));
    }

    function test_initialize_paramsAtBoundsAccepted() public {
        PoolParams memory p = defaultParams();
        p.aprBps = [Limits.MIN_APR_BPS, Limits.MAX_APR_BPS, Limits.MAX_APR_BPS];
        p.maxLoanBps = Limits.MAX_MAX_LOAN_BPS;
        p.maxOverrideBps = Limits.MIN_MAX_OVERRIDE_BPS;
        p.withdrawDelay = Limits.MIN_WITHDRAW_DELAY;
        p.serviceFeeBps = Limits.MAX_SERVICE_FEE_BPS;
        p.singleApprovalLimit = 1;
        PoolGovernance g = _clone();
        g.initialize(pool, IRoleRegistry(address(registry)), _signers(), p, offRamp, ACCOUNT_REF);
    }

    function test_initialize_emptyRoleReverts() public {
        PoolParams memory p = defaultParams();

        Signers memory s = _signers();
        s.officers = new address[](0);
        _initReverts(s, p, offRamp, abi.encodePacked(PoolGovernance.InvalidSignerCount.selector));

        s = _signers();
        s.managers = new address[](0);
        _initReverts(s, p, offRamp, abi.encodePacked(PoolGovernance.InvalidSignerCount.selector));

        s = _signers();
        s.supervisors = new address[](0);
        _initReverts(s, p, offRamp, abi.encodePacked(PoolGovernance.InvalidSignerCount.selector));
    }

    function test_initialize_tooManySignersReverts() public {
        Signers memory s = _signers();
        s.officers = new address[](Limits.MAX_SIGNERS_PER_ROLE + 1);
        for (uint256 i; i < s.officers.length; ++i) {
            s.officers[i] = address(uint160(0x1000 + i));
        }
        PoolParams memory p = defaultParams();
        _initReverts(s, p, offRamp, abi.encodePacked(PoolGovernance.InvalidSignerCount.selector));
    }

    function test_initialize_zeroSignerReverts() public {
        Signers memory s = _signers();
        s.managers[0] = address(0);
        PoolParams memory p = defaultParams();
        _initReverts(s, p, offRamp, abi.encodePacked(PoolGovernance.ZeroAddress.selector));
    }

    function test_initialize_addressInTwoRolesReverts() public {
        Signers memory s = _signers();
        s.supervisors[0] = manager;
        PoolParams memory p = defaultParams();
        _initReverts(s, p, offRamp, abi.encodeWithSelector(PoolGovernance.SignerAlreadyRegistered.selector, manager));
    }

    function test_initialize_addressTwiceInOneRoleReverts() public {
        Signers memory s = _signers();
        s.officers[1] = officer;
        PoolParams memory p = defaultParams();
        _initReverts(s, p, offRamp, abi.encodeWithSelector(PoolGovernance.SignerAlreadyRegistered.selector, officer));
    }

    // -- verifyApprovals -----------------------------------------------------

    function test_verifyApprovals_officerSucceedsAndConsumesNonce() public {
        SignedApproval memory a = _sign(officerPk, 1);
        assertFalse(gov.nonceUsed(officer, 1));

        vm.expectEmit(true, true, true, true, address(gov));
        emit PoolGovernance.ApprovalUsed(officer, Action.StartReview, SUBJECT, 1);
        _verify(_one(a), _roles(SignerRole.Officer));

        assertTrue(gov.nonceUsed(officer, 1));
    }

    function test_verifyApprovals_replayedNonceReverts() public {
        SignedApproval memory a = _sign(officerPk, 1);
        _verify(_one(a), _roles(SignerRole.Officer));

        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.NonceAlreadyUsed.selector, officer, 1));
        _verify(_one(a), _roles(SignerRole.Officer));
    }

    function test_verifyApprovals_noncesAreUnorderedAndPerSigner() public {
        _verify(_one(_sign(officerPk, 7)), _roles(SignerRole.Officer));
        _verify(_one(_sign(officerPk, 3)), _roles(SignerRole.Officer));
        // same nonce value, different signer
        _verify(_one(_sign(officer2Pk, 7)), _roles(SignerRole.Officer));
        assertTrue(gov.nonceUsed(officer, 7));
        assertTrue(gov.nonceUsed(officer, 3));
        assertTrue(gov.nonceUsed(officer2, 7));
    }

    function test_verifyApprovals_managerAndSupervisorSucceed() public {
        SignedApproval memory m = _sign(managerPk, 1);
        SignedApproval memory s = _sign(supervisorPk, 1);
        _verify(_two(m, s), _roles(SignerRole.Manager, SignerRole.Supervisor));
        assertTrue(gov.nonceUsed(manager, 1));
        assertTrue(gov.nonceUsed(supervisor, 1));
    }

    function test_verifyApprovals_wrongRoleReverts() public {
        SignedApproval memory a = _sign(managerPk, 1);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.WrongSignerRole.selector, manager));
        _verify(_one(a), _roles(SignerRole.Officer));
    }

    function test_verifyApprovals_unregisteredSignerReverts() public {
        SignedApproval memory a = _sign(strangerPk, 1);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.SignerNotRegistered.selector, stranger));
        _verify(_one(a), _roles(SignerRole.Officer));
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.SignerNotRegistered.selector, stranger));
        _verify(_one(a), _roles(SignerRole.None));
    }

    function test_verifyApprovals_expiredDeadlineReverts() public {
        SignedApproval memory a = _sign(officerPk, 1);
        vm.warp(a.deadline + 1);
        vm.expectRevert(PoolGovernance.DeadlineExpired.selector);
        _verify(_one(a), _roles(SignerRole.Officer));
    }

    function test_verifyApprovals_deadlineAtBoundarySucceeds() public {
        SignedApproval memory a = _sign(officerPk, 1);
        vm.warp(a.deadline);
        _verify(_one(a), _roles(SignerRole.Officer));
    }

    function test_verifyApprovals_signatureForOtherPoolReverts() public {
        SignedApproval memory a =
            signApproval(officerPk, address(gov), otherPool, Action.StartReview, SUBJECT, PARAMS_HASH, 1);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.InvalidSignature.selector, officer));
        _verify(_one(a), _roles(SignerRole.Officer));
    }

    function test_verifyApprovals_signatureForOtherGovernanceReverts() public {
        SignedApproval memory a =
            signApproval(officerPk, address(implementation), pool, Action.StartReview, SUBJECT, PARAMS_HASH, 1);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.InvalidSignature.selector, officer));
        _verify(_one(a), _roles(SignerRole.Officer));
    }

    function test_verifyApprovals_signatureForOtherActionSubjectOrParamsReverts() public {
        SignedApproval memory a = _sign(officerPk, 1);
        SignerRole[] memory req = _roles(SignerRole.Officer);

        vm.prank(pool);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.InvalidSignature.selector, officer));
        gov.verifyApprovals(Action.Approve, SUBJECT, PARAMS_HASH, _one(a), req);

        vm.prank(pool);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.InvalidSignature.selector, officer));
        gov.verifyApprovals(Action.StartReview, keccak256("loan-2"), PARAMS_HASH, _one(a), req);

        vm.prank(pool);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.InvalidSignature.selector, officer));
        gov.verifyApprovals(Action.StartReview, SUBJECT, bytes32(0), _one(a), req);
    }

    function test_verifyApprovals_tamperedDeadlineOrNonceReverts() public {
        SignedApproval memory a = _sign(officerPk, 1);
        a.deadline += 1;
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.InvalidSignature.selector, officer));
        _verify(_one(a), _roles(SignerRole.Officer));

        a = _sign(officerPk, 1);
        a.nonce = 2;
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.InvalidSignature.selector, officer));
        _verify(_one(a), _roles(SignerRole.Officer));
    }

    function test_verifyApprovals_signatureFromOtherKeyReverts() public {
        SignedApproval memory a = _sign(officer2Pk, 1);
        a.signer = officer;
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.InvalidSignature.selector, officer));
        _verify(_one(a), _roles(SignerRole.Officer));
    }

    function test_verifyApprovals_callerNotPoolReverts() public {
        SignedApproval[] memory approvals = _one(_sign(officerPk, 1));
        SignerRole[] memory req = _roles(SignerRole.Officer);

        vm.expectRevert(PoolGovernance.NotPool.selector);
        gov.verifyApprovals(Action.StartReview, SUBJECT, PARAMS_HASH, approvals, req);

        vm.prank(officer);
        vm.expectRevert(PoolGovernance.NotPool.selector);
        gov.verifyApprovals(Action.StartReview, SUBJECT, PARAMS_HASH, approvals, req);
    }

    function test_verifyApprovals_lengthMismatchReverts() public {
        SignedApproval memory a = _sign(managerPk, 1);
        vm.expectRevert(PoolGovernance.ApprovalCountMismatch.selector);
        _verify(_one(a), _roles(SignerRole.Manager, SignerRole.Supervisor));

        vm.expectRevert(PoolGovernance.ApprovalCountMismatch.selector);
        _verify(_two(a, _sign(supervisorPk, 1)), _roles(SignerRole.Manager));
    }

    function test_verifyApprovals_managerTwiceForManagerAndSupervisorReverts() public {
        SignedApproval memory m1 = _sign(managerPk, 1);
        SignedApproval memory m2 = _sign(managerPk, 2);
        // second slot requires Supervisor: a manager there fails on role
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.WrongSignerRole.selector, manager));
        _verify(_two(m1, m2), _roles(SignerRole.Manager, SignerRole.Supervisor));
    }

    function test_verifyApprovals_positionalRoleOrderIsEnforced() public {
        SignedApproval memory m = _sign(managerPk, 1);
        SignedApproval memory s = _sign(supervisorPk, 1);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.WrongSignerRole.selector, supervisor));
        _verify(_two(s, m), _roles(SignerRole.Manager, SignerRole.Supervisor));
    }

    function test_verifyApprovals_sameSignerTwiceWithAnyRoleReverts() public {
        SignedApproval memory a1 = _sign(officerPk, 1);
        SignedApproval memory a2 = _sign(officerPk, 2);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.DuplicateSigner.selector, officer));
        _verify(_two(a1, a2), _roles(SignerRole.None, SignerRole.None));
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.DuplicateSigner.selector, officer));
        _verify(_two(a1, a2), _roles(SignerRole.Officer, SignerRole.Officer));
        // identical approval repeated is a duplicate too
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.DuplicateSigner.selector, officer));
        _verify(_two(a1, a1), _roles(SignerRole.None, SignerRole.None));
    }

    function test_verifyApprovals_twoDistinctOfficersSucceed() public {
        _verify(_two(_sign(officerPk, 1), _sign(officer2Pk, 1)), _roles(SignerRole.Officer, SignerRole.Officer));
        assertTrue(gov.nonceUsed(officer, 1));
        assertTrue(gov.nonceUsed(officer2, 1));
    }

    function test_verifyApprovals_noneRoleAcceptsAnyRegisteredSigner() public {
        _verify(_one(_sign(officerPk, 1)), _roles(SignerRole.None));
        _verify(_one(_sign(managerPk, 1)), _roles(SignerRole.None));
        _verify(_one(_sign(supervisorPk, 1)), _roles(SignerRole.None));
        assertTrue(gov.nonceUsed(officer, 1));
        assertTrue(gov.nonceUsed(manager, 1));
        assertTrue(gov.nonceUsed(supervisor, 1));
    }

    function test_verifyApprovals_failureConsumesNoNonce() public {
        SignedApproval memory good = _sign(managerPk, 1);
        SignedApproval memory bad = _sign(supervisorPk, 1);
        bad.nonce = 99; // signature no longer matches
        vm.prank(pool);
        try gov.verifyApprovals(
            Action.StartReview, SUBJECT, PARAMS_HASH, _two(good, bad), _roles(SignerRole.Manager, SignerRole.Supervisor)
        ) {
            fail();
        } catch {}
        assertFalse(gov.nonceUsed(manager, 1));
        assertFalse(gov.nonceUsed(supervisor, 99));
    }

    function test_verifyApprovals_differentChainIdReverts() public {
        SignedApproval memory a = _sign(officerPk, 1);
        vm.chainId(block.chainid + 1);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.InvalidSignature.selector, officer));
        _verify(_one(a), _roles(SignerRole.Officer));
    }

    function test_approvalDigest_matchesFixtureSignature() public view {
        SignedApproval memory a = _sign(officerPk, 5);
        bytes32 digest = gov.approvalDigest(Action.StartReview, SUBJECT, PARAMS_HASH, 5, a.deadline);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(officerPk, digest);
        assertEq(a.signature, abi.encodePacked(r, s, v));
    }

    function test_cloneDomainsAreSeparate() public {
        PoolGovernance other = _clone();
        other.initialize(pool, IRoleRegistry(address(registry)), _signers(), defaultParams(), offRamp, ACCOUNT_REF);
        SignedApproval memory a = _sign(officerPk, 1); // signed for `gov`

        vm.prank(pool);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.InvalidSignature.selector, officer));
        other.verifyApprovals(Action.StartReview, SUBJECT, PARAMS_HASH, _one(a), _roles(SignerRole.Officer));
    }

    function test_verifyApprovals_emptyApprovalsRevert() public {
        vm.expectRevert(PoolGovernance.NoApprovals.selector);
        _verify(new SignedApproval[](0), new SignerRole[](0));
    }

    // -- ERC-1271 signers ----------------------------------------------------

    /// @dev Governance clone whose only officer is the smart wallet.
    function _walletGov(MockERC1271Wallet wallet) internal returns (PoolGovernance g) {
        Signers memory s = _signers();
        s.officers = new address[](1);
        s.officers[0] = address(wallet);
        g = _clone();
        g.initialize(pool, IRoleRegistry(address(registry)), s, defaultParams(), offRamp, ACCOUNT_REF);
    }

    function _walletApproval(address wallet, uint256 nonce) internal view returns (SignedApproval[] memory) {
        return
            _one(
                SignedApproval({signer: wallet, nonce: nonce, deadline: block.timestamp + 1 days, signature: hex"1234"})
            );
    }

    function _verifyWallet(PoolGovernance g, SignedApproval[] memory approvals) internal {
        vm.prank(pool);
        g.verifyApprovals(Action.StartReview, SUBJECT, PARAMS_HASH, approvals, _roles(SignerRole.Officer));
    }

    function test_verifyApprovals_erc1271WalletMagicValueAccepted() public {
        MockERC1271Wallet wallet = new MockERC1271Wallet();
        PoolGovernance g = _walletGov(wallet);
        _verifyWallet(g, _walletApproval(address(wallet), 1));
        assertTrue(g.nonceUsed(address(wallet), 1));
    }

    function test_verifyApprovals_erc1271WalletWrongValueReverts() public {
        MockERC1271Wallet wallet = new MockERC1271Wallet();
        wallet.setMode(MockERC1271Wallet.Mode.WrongValue);
        PoolGovernance g = _walletGov(wallet);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.InvalidSignature.selector, address(wallet)));
        _verifyWallet(g, _walletApproval(address(wallet), 1));
        assertFalse(g.nonceUsed(address(wallet), 1));
    }

    function test_verifyApprovals_erc1271WalletRevertingReverts() public {
        MockERC1271Wallet wallet = new MockERC1271Wallet();
        wallet.setMode(MockERC1271Wallet.Mode.Revert);
        PoolGovernance g = _walletGov(wallet);
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.InvalidSignature.selector, address(wallet)));
        _verifyWallet(g, _walletApproval(address(wallet), 1));
        assertFalse(g.nonceUsed(address(wallet), 1));
    }

    function test_verifyApprovals_erc1271ReentrantWalletCannotSucceed() public {
        MockERC1271Wallet wallet = new MockERC1271Wallet();
        wallet.setMode(MockERC1271Wallet.Mode.Reenter);
        PoolGovernance g = _walletGov(wallet);
        wallet.setTarget(address(g));
        // The verifier uses STATICCALL, so the wallet's state write (and re-entry) reverts.
        vm.expectRevert(abi.encodeWithSelector(PoolGovernance.InvalidSignature.selector, address(wallet)));
        _verifyWallet(g, _walletApproval(address(wallet), 1));
        assertFalse(g.nonceUsed(address(wallet), 1));
        assertEq(wallet.reentries(), 0);
    }
}
