// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {Initializable} from "@openzeppelin/contracts/proxy/utils/Initializable.sol";
import {KoperasiPool} from "../src/KoperasiPool.sol";
import {KoperasiPoolFactory} from "../src/KoperasiPoolFactory.sol";
import {IAttestationRegistry} from "../src/interfaces/IAttestationRegistry.sol";
import {Grade, InitialRoles, MintKind, PoolParams, Roles, Score, Signers} from "../src/types/LokarthaTypes.sol";
import {Fixture} from "./utils/Fixture.sol";

contract KoperasiPoolFactoryTest is Fixture {
    bytes32 internal constant REF_1 = keccak256("deposit-1");
    bytes32 internal constant REF_2 = keccak256("deposit-2");
    uint256 internal constant START_TIME = 1_800_000_000;
    uint256 internal constant FIFTY_MILLION = 5_000_000_000;

    event PoolCreated(bytes32 indexed koperasiRef, address indexed pool, address indexed governance);

    function setUp() public {
        vm.warp(START_TIME);
        deployAll();
    }

    // -- createPool ------------------------------------------------------------

    function test_createPool_revertsForNonAdmin() public {
        Signers memory signers = defaultSigners();
        PoolParams memory params = defaultParams();
        vm.prank(operatorAddr);
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, operatorAddr, Roles.ADMIN)
        );
        factory.createPool(keccak256("k2"), signers, params, offRampAddr, feeRecipientAddr, WITHDRAWAL_ACCOUNT_REF);
    }

    function test_createPool_registersTwoInitializedClones() public view {
        address poolAddr = address(koperasiPool);
        address govAddr = address(poolGovernance);
        assertTrue(poolAddr != address(0) && govAddr != address(0) && poolAddr != govAddr);
        assertTrue(poolAddr != address(poolImpl) && govAddr != address(governanceImpl));
        assertTrue(factory.isPool(poolAddr));
        assertFalse(factory.isPool(govAddr));
        assertEq(factory.poolOf(KOPERASI_REF), poolAddr);
        assertEq(factory.governanceOf(poolAddr), govAddr);
        assertEq(factory.offRampOf(poolAddr), offRampAddr);
        assertEq(factory.feeRecipientOf(poolAddr), feeRecipientAddr);
        assertEq(poolGovernance.offRamp(), offRampAddr);
        assertEq(poolGovernance.withdrawalAccountRef(), WITHDRAWAL_ACCOUNT_REF);
        assertEq(koperasiPool.governance(), govAddr);
        assertEq(koperasiPool.feeRecipient(), feeRecipientAddr);
        assertEq(koperasiPool.koperasiRef(), KOPERASI_REF);
        assertEq(koperasiPool.token(), address(token));
        assertEq(koperasiPool.factory(), address(factory));
    }

    function test_createPool_clonesCannotBeReinitialized() public {
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        koperasiPool.initialize(factory, poolGovernance, token, KOPERASI_REF, feeRecipientAddr);
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        poolGovernance.initialize(
            address(koperasiPool), factory, defaultSigners(), defaultParams(), offRampAddr, bytes32(0)
        );
    }

    function test_implementations_cannotBeInitialized() public {
        vm.expectRevert(Initializable.InvalidInitialization.selector);
        poolImpl.initialize(factory, poolGovernance, token, KOPERASI_REF, feeRecipientAddr);
    }

    function test_createPool_emitsPoolCreated() public {
        bytes32 ref = keccak256("k2");
        vm.expectEmit(true, false, false, false);
        emit PoolCreated(ref, address(0), address(0));
        vm.prank(adminAddr);
        (address p, address g) = factory.createPool(
            ref, defaultSigners(), defaultParams(), offRampAddr, feeRecipientAddr, WITHDRAWAL_ACCOUNT_REF
        );
        assertEq(factory.poolOf(ref), p);
        assertEq(factory.governanceOf(p), g);
        assertTrue(factory.isPool(p));
    }

    function test_createPool_emitsExactPoolCreated() public {
        bytes32 ref = keccak256("k2");
        // Compute the clone addresses the factory will produce (nonce-based CREATE, EIP-1167 clones use CREATE).
        address expectedPool = vm.computeCreateAddress(address(factory), vm.getNonce(address(factory)));
        address expectedGov = vm.computeCreateAddress(address(factory), vm.getNonce(address(factory)) + 1);
        vm.expectEmit(true, true, true, true, address(factory));
        emit PoolCreated(ref, expectedPool, expectedGov);
        vm.prank(adminAddr);
        factory.createPool(
            ref, defaultSigners(), defaultParams(), offRampAddr, feeRecipientAddr, WITHDRAWAL_ACCOUNT_REF
        );
    }

    function test_createPool_revertsOnDuplicateRef() public {
        Signers memory signers = defaultSigners();
        PoolParams memory params = defaultParams();
        vm.prank(adminAddr);
        vm.expectRevert(abi.encodeWithSelector(KoperasiPoolFactory.KoperasiAlreadyExists.selector, KOPERASI_REF));
        factory.createPool(KOPERASI_REF, signers, params, offRampAddr, feeRecipientAddr, WITHDRAWAL_ACCOUNT_REF);
    }

    function test_createPool_revertsOnZeroRefOrAddresses() public {
        Signers memory signers = defaultSigners();
        PoolParams memory params = defaultParams();
        vm.startPrank(adminAddr);
        vm.expectRevert(KoperasiPoolFactory.ZeroRef.selector);
        factory.createPool(bytes32(0), signers, params, offRampAddr, feeRecipientAddr, WITHDRAWAL_ACCOUNT_REF);
        vm.expectRevert(KoperasiPoolFactory.ZeroAddress.selector);
        factory.createPool(keccak256("k2"), signers, params, address(0), feeRecipientAddr, WITHDRAWAL_ACCOUNT_REF);
        vm.expectRevert(KoperasiPoolFactory.ZeroAddress.selector);
        factory.createPool(keccak256("k2"), signers, params, offRampAddr, address(0), WITHDRAWAL_ACCOUNT_REF);
        vm.stopPrank();
    }

    function test_createPool_revertsWhenOffRampIsARegisteredPool() public {
        Signers memory signers = defaultSigners();
        PoolParams memory params = defaultParams();
        address existing = address(koperasiPool);
        vm.prank(adminAddr);
        vm.expectRevert(abi.encodeWithSelector(KoperasiPoolFactory.PayoutDestinationIsPool.selector, existing));
        factory.createPool(keccak256("k2"), signers, params, existing, feeRecipientAddr, WITHDRAWAL_ACCOUNT_REF);
    }

    function test_createPool_revertsWhenFeeRecipientIsARegisteredPool() public {
        Signers memory signers = defaultSigners();
        PoolParams memory params = defaultParams();
        address existing = address(koperasiPool);
        vm.prank(adminAddr);
        vm.expectRevert(abi.encodeWithSelector(KoperasiPoolFactory.PayoutDestinationIsPool.selector, existing));
        factory.createPool(keccak256("k2"), signers, params, offRampAddr, existing, WITHDRAWAL_ACCOUNT_REF);
    }

    function test_createPool_revertsWhenDestinationIsTheNewPoolOrGovernance() public {
        Signers memory signers = defaultSigners();
        PoolParams memory params = defaultParams();
        // Clones are created with CREATE: the pool first, then its governance.
        address newPool = vm.computeCreateAddress(address(factory), vm.getNonce(address(factory)));
        address newGov = vm.computeCreateAddress(address(factory), vm.getNonce(address(factory)) + 1);
        vm.startPrank(adminAddr);
        vm.expectRevert(abi.encodeWithSelector(KoperasiPoolFactory.PayoutDestinationIsPool.selector, newPool));
        factory.createPool(keccak256("k2"), signers, params, newPool, feeRecipientAddr, WITHDRAWAL_ACCOUNT_REF);
        vm.expectRevert(abi.encodeWithSelector(KoperasiPoolFactory.PayoutDestinationIsPool.selector, newGov));
        factory.createPool(keccak256("k2"), signers, params, newGov, feeRecipientAddr, WITHDRAWAL_ACCOUNT_REF);
        vm.expectRevert(abi.encodeWithSelector(KoperasiPoolFactory.PayoutDestinationIsPool.selector, newPool));
        factory.createPool(keccak256("k2"), signers, params, offRampAddr, newPool, WITHDRAWAL_ACCOUNT_REF);
        vm.expectRevert(abi.encodeWithSelector(KoperasiPoolFactory.PayoutDestinationIsPool.selector, newGov));
        factory.createPool(keccak256("k2"), signers, params, offRampAddr, newGov, WITHDRAWAL_ACCOUNT_REF);
        vm.stopPrank();
    }

    function test_constructor_separatesRoleAdminFromAdmin() public view {
        bytes32 defaultAdmin = factory.DEFAULT_ADMIN_ROLE();
        assertTrue(factory.hasRole(defaultAdmin, roleAdminAddr));
        assertFalse(factory.hasRole(Roles.ADMIN, roleAdminAddr));
        assertTrue(factory.hasRole(Roles.ADMIN, adminAddr));
        assertFalse(factory.hasRole(defaultAdmin, adminAddr));
        assertTrue(factory.hasRole(Roles.OPERATOR, operatorAddr));
        assertTrue(factory.hasRole(Roles.BRIDGE, bridgeAddr));
        assertTrue(factory.hasRole(Roles.PAUSER, pauserAddr));
        assertEq(factory.getRoleAdmin(Roles.OPERATOR), defaultAdmin);
        assertEq(factory.getRoleAdmin(Roles.BRIDGE), defaultAdmin);
        assertEq(factory.getRoleAdmin(Roles.PAUSER), defaultAdmin);
        assertEq(factory.getRoleAdmin(Roles.ADMIN), defaultAdmin);
    }

    /// @dev Regression of the final review PoC: the operational ADMIN used to hold DEFAULT_ADMIN_ROLE and could
    ///      grant itself OPERATOR (and BRIDGE, which mints tokens).
    function test_adminCannotGrantItselfOperatorOrBridge() public {
        bytes32 defaultAdmin = factory.DEFAULT_ADMIN_ROLE();
        vm.startPrank(adminAddr);
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, adminAddr, defaultAdmin)
        );
        factory.grantRole(Roles.OPERATOR, adminAddr);
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, adminAddr, defaultAdmin)
        );
        factory.grantRole(Roles.BRIDGE, adminAddr);
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, adminAddr, defaultAdmin)
        );
        factory.grantRole(defaultAdmin, adminAddr);
        vm.stopPrank();
        assertFalse(factory.hasRole(Roles.OPERATOR, adminAddr));
        assertFalse(factory.hasRole(Roles.BRIDGE, adminAddr));
    }

    function test_roleAdminCanGrantAndRevokeRoles() public {
        address newOperator = makeAddr("newOperator");
        vm.startPrank(roleAdminAddr);
        factory.grantRole(Roles.OPERATOR, newOperator);
        assertTrue(factory.hasRole(Roles.OPERATOR, newOperator));
        factory.revokeRole(Roles.OPERATOR, operatorAddr);
        vm.stopPrank();
        assertFalse(factory.hasRole(Roles.OPERATOR, operatorAddr));
    }

    function test_constructor_revertsWhenRoleAdminEqualsAdmin() public {
        IAttestationRegistry att = IAttestationRegistry(address(attestations));
        vm.expectRevert(KoperasiPoolFactory.RoleAdminIsAdmin.selector);
        new KoperasiPoolFactory(
            adminAddr, adminAddr, _initialRoles(), address(poolImpl), address(governanceImpl), token, att, scorerAddr
        );
    }

    function test_constructor_storesWiring() public view {
        assertEq(factory.token(), address(token));
        assertEq(factory.attestations(), address(attestations));
        assertEq(factory.scorer(), scorerAddr);
        assertFalse(factory.globalPaused());
    }

    function test_constructor_revertsOnZeroAddress() public {
        IAttestationRegistry att = IAttestationRegistry(address(attestations));
        address pi = address(poolImpl);
        address gi = address(governanceImpl);
        InitialRoles memory roles = _initialRoles();
        vm.expectRevert(KoperasiPoolFactory.ZeroAddress.selector);
        new KoperasiPoolFactory(address(0), adminAddr, roles, pi, gi, token, att, scorerAddr);
        vm.expectRevert(KoperasiPoolFactory.ZeroAddress.selector);
        new KoperasiPoolFactory(roleAdminAddr, address(0), roles, pi, gi, token, att, scorerAddr);
        vm.expectRevert(KoperasiPoolFactory.ZeroAddress.selector);
        new KoperasiPoolFactory(roleAdminAddr, adminAddr, roles, address(0), gi, token, att, scorerAddr);
        vm.expectRevert(KoperasiPoolFactory.ZeroAddress.selector);
        new KoperasiPoolFactory(roleAdminAddr, adminAddr, roles, pi, address(0), token, att, scorerAddr);
        vm.expectRevert(KoperasiPoolFactory.ZeroAddress.selector);
        new KoperasiPoolFactory(roleAdminAddr, adminAddr, roles, pi, gi, token, att, address(0));

        roles.operator = address(0);
        vm.expectRevert(KoperasiPoolFactory.ZeroAddress.selector);
        new KoperasiPoolFactory(roleAdminAddr, adminAddr, roles, pi, gi, token, att, scorerAddr);
        roles = _initialRoles();
        roles.bridge = address(0);
        vm.expectRevert(KoperasiPoolFactory.ZeroAddress.selector);
        new KoperasiPoolFactory(roleAdminAddr, adminAddr, roles, pi, gi, token, att, scorerAddr);
        roles = _initialRoles();
        roles.pauser = address(0);
        vm.expectRevert(KoperasiPoolFactory.ZeroAddress.selector);
        new KoperasiPoolFactory(roleAdminAddr, adminAddr, roles, pi, gi, token, att, scorerAddr);
    }

    function _initialRoles() private view returns (InitialRoles memory) {
        return InitialRoles({operator: operatorAddr, bridge: bridgeAddr, pauser: pauserAddr});
    }

    // -- deposits ----------------------------------------------------------------

    function test_deposit_updatesCounters() public {
        deposit(FIFTY_MILLION, REF_1);
        assertEq(koperasiPool.idleCash(), FIFTY_MILLION);
        assertEq(koperasiPool.poolValue(), FIFTY_MILLION);
        assertEq(koperasiPool.outstandingPrincipal(), 0);
        assertEq(koperasiPool.pendingWithdrawals(), 0);
        assertEq(token.balanceOf(address(koperasiPool)), FIFTY_MILLION);
    }

    function test_deposit_emitsFunded() public {
        vm.expectEmit(true, true, true, true, address(koperasiPool));
        emit KoperasiPool.Funded(FIFTY_MILLION, REF_1);
        deposit(FIFTY_MILLION, REF_1);
    }

    function test_deposit_accumulates() public {
        deposit(FIFTY_MILLION, REF_1);
        deposit(1_000, REF_2);
        assertEq(koperasiPool.idleCash(), FIFTY_MILLION + 1_000);
        assertEq(token.balanceOf(address(koperasiPool)), FIFTY_MILLION + 1_000);
    }

    function test_onMint_revertsForNonToken() public {
        vm.prank(bridgeAddr);
        vm.expectRevert(KoperasiPool.NotToken.selector);
        koperasiPool.onMint(1, MintKind.Deposit, REF_1, bytes32(0));
    }

    function test_onMint_revertsOnDepositWithLoanId() public {
        vm.prank(bridgeAddr);
        vm.expectRevert(KoperasiPool.DepositHasLoanId.selector);
        token.mintToPool(address(koperasiPool), 1, MintKind.Deposit, REF_1, keccak256("loan"));
    }

    function test_onMint_revertsOnRepaymentOfUnknownLoan() public {
        vm.prank(bridgeAddr);
        vm.expectRevert(KoperasiPool.UnknownLoan.selector);
        token.mintToPool(address(koperasiPool), 1, MintKind.Repayment, REF_1, keccak256("loan"));
    }

    // -- pause --------------------------------------------------------------------

    function test_pause_revertsForNonPauser() public {
        vm.prank(stranger);
        vm.expectRevert(KoperasiPool.NotPauser.selector);
        koperasiPool.pause();
    }

    function test_unpause_revertsForPauserAndSucceedsForAdmin() public {
        vm.prank(pauserAddr);
        koperasiPool.pause();
        assertTrue(koperasiPool.paused());

        vm.prank(pauserAddr);
        vm.expectRevert(KoperasiPool.NotAdmin.selector);
        koperasiPool.unpause();

        vm.prank(adminAddr);
        koperasiPool.unpause();
        assertFalse(koperasiPool.paused());
    }

    function test_pause_emitsEvents() public {
        vm.expectEmit(true, false, false, true, address(koperasiPool));
        emit KoperasiPool.PoolPaused(pauserAddr);
        vm.prank(pauserAddr);
        koperasiPool.pause();

        vm.expectEmit(true, false, false, true, address(koperasiPool));
        emit KoperasiPool.PoolUnpaused(adminAddr);
        vm.prank(adminAddr);
        koperasiPool.unpause();
    }

    function test_pauseAll_pausesEveryPool() public {
        vm.prank(adminAddr);
        (address second,) = factory.createPool(
            keccak256("k2"), defaultSigners(), defaultParams(), offRampAddr, feeRecipientAddr, WITHDRAWAL_ACCOUNT_REF
        );
        assertFalse(koperasiPool.paused());
        assertFalse(KoperasiPool(second).paused());

        vm.prank(pauserAddr);
        factory.pauseAll();
        assertTrue(factory.globalPaused());
        assertTrue(koperasiPool.paused());
        assertTrue(KoperasiPool(second).paused());

        vm.prank(adminAddr);
        factory.unpauseAll();
        assertFalse(koperasiPool.paused());
        assertFalse(KoperasiPool(second).paused());
    }

    function test_pauseAll_rolesAndEvents() public {
        vm.prank(stranger);
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, stranger, Roles.PAUSER)
        );
        factory.pauseAll();

        vm.prank(pauserAddr);
        vm.expectEmit(true, false, false, true, address(factory));
        emit KoperasiPoolFactory.GlobalPaused(pauserAddr);
        factory.pauseAll();

        vm.prank(pauserAddr);
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, pauserAddr, Roles.ADMIN)
        );
        factory.unpauseAll();

        vm.prank(adminAddr);
        vm.expectEmit(true, false, false, true, address(factory));
        emit KoperasiPoolFactory.GlobalUnpaused(adminAddr);
        factory.unpauseAll();
    }

    function test_deposit_worksWhilePaused() public {
        vm.prank(pauserAddr);
        koperasiPool.pause();
        deposit(FIFTY_MILLION, REF_1);
        assertEq(koperasiPool.idleCash(), FIFTY_MILLION);

        vm.prank(adminAddr);
        koperasiPool.unpause();
        vm.prank(pauserAddr);
        factory.pauseAll();
        deposit(1, REF_2);
        assertEq(koperasiPool.idleCash(), FIFTY_MILLION + 1);
    }

    // -- scorer ---------------------------------------------------------------------

    function test_setScorer_roleAdminOnly() public {
        address newScorer = makeAddr("newScorer");
        vm.prank(operatorAddr);
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, operatorAddr, bytes32(0))
        );
        factory.setScorer(newScorer);

        bytes32 defaultAdmin = factory.DEFAULT_ADMIN_ROLE();
        vm.prank(adminAddr);
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, adminAddr, defaultAdmin)
        );
        factory.setScorer(newScorer);

        vm.expectEmit(true, true, false, true, address(factory));
        emit KoperasiPoolFactory.ScorerSet(scorerAddr, newScorer);
        vm.prank(roleAdminAddr);
        factory.setScorer(newScorer);
        assertEq(factory.scorer(), newScorer);

        vm.prank(roleAdminAddr);
        vm.expectRevert(KoperasiPoolFactory.ZeroAddress.selector);
        factory.setScorer(address(0));
    }

    function _score(uint256 nonce) internal pure returns (Score memory) {
        return Score({
            applicationRef: keccak256("app-1"),
            grade: Grade.B,
            recommendedLimit: 1_000_000_000,
            recommendedMonths: 8,
            featureCommitment: keccak256("features"),
            attestationsHash: keccak256("attestations"),
            rulesVersion: keccak256("rules-v1"),
            nonce: nonce,
            deadline: START_TIME + 1 hours
        });
    }

    function test_scoreDigest_matchesIndependentEip712() public view {
        Score memory s = _score(1);
        bytes memory sig = signScore(scorerPk, address(factory), s);
        assertEq(ECDSA.recover(factory.scoreDigest(s), sig), scorerAddr);
    }

    function test_consumeScore_acceptsValidScoreOnceAndMarksNonce() public {
        Score memory s = _score(7);
        bytes memory sig = signScore(scorerPk, address(factory), s);
        bytes32 digest = factory.scoreDigest(s);

        vm.expectEmit(true, true, false, true, address(factory));
        emit KoperasiPoolFactory.ScoreConsumed(digest, s.nonce, address(koperasiPool));
        vm.prank(address(koperasiPool));
        assertEq(factory.consumeScore(s, sig), digest);
        assertTrue(factory.scoreNonceUsed(7));

        vm.prank(address(koperasiPool));
        vm.expectRevert(abi.encodeWithSelector(KoperasiPoolFactory.ScoreNonceUsed.selector, 7));
        factory.consumeScore(s, sig);
    }

    function test_consumeScore_nonceIsGlobalAcrossPools() public {
        vm.prank(adminAddr);
        (address second,) = factory.createPool(
            keccak256("k2"), defaultSigners(), defaultParams(), offRampAddr, feeRecipientAddr, WITHDRAWAL_ACCOUNT_REF
        );
        Score memory s = _score(9);
        bytes memory sig = signScore(scorerPk, address(factory), s);
        vm.prank(address(koperasiPool));
        factory.consumeScore(s, sig);
        vm.prank(second);
        vm.expectRevert(abi.encodeWithSelector(KoperasiPoolFactory.ScoreNonceUsed.selector, 9));
        factory.consumeScore(s, sig);
    }

    function test_consumeScore_revertsForNonPool() public {
        Score memory s = _score(1);
        bytes memory sig = signScore(scorerPk, address(factory), s);
        vm.prank(stranger);
        vm.expectRevert(KoperasiPoolFactory.NotPool.selector);
        factory.consumeScore(s, sig);
    }

    function test_consumeScore_revertsOnWrongSigner() public {
        Score memory s = _score(1);
        bytes memory sig = signScore(strangerPk, address(factory), s);
        vm.prank(address(koperasiPool));
        vm.expectRevert(KoperasiPoolFactory.InvalidScoreSignature.selector);
        factory.consumeScore(s, sig);
    }

    function test_consumeScore_revertsOnTamperedScore() public {
        Score memory s = _score(1);
        bytes memory sig = signScore(scorerPk, address(factory), s);
        s.recommendedLimit += 1;
        vm.prank(address(koperasiPool));
        vm.expectRevert(KoperasiPoolFactory.InvalidScoreSignature.selector);
        factory.consumeScore(s, sig);
    }

    function test_consumeScore_revertsOnMalformedSignature() public {
        Score memory s = _score(1);
        vm.prank(address(koperasiPool));
        vm.expectRevert(KoperasiPoolFactory.InvalidScoreSignature.selector);
        factory.consumeScore(s, hex"1234");
    }

    function test_consumeScore_revertsAfterDeadlineButAcceptsAtDeadline() public {
        Score memory s = _score(1);
        bytes memory sig = signScore(scorerPk, address(factory), s);
        vm.warp(s.deadline);
        vm.prank(address(koperasiPool));
        factory.consumeScore(s, sig);

        Score memory s2 = _score(2);
        bytes memory sig2 = signScore(scorerPk, address(factory), s2);
        vm.warp(s2.deadline + 1);
        vm.prank(address(koperasiPool));
        vm.expectRevert(abi.encodeWithSelector(KoperasiPoolFactory.ScoreExpired.selector, s2.deadline));
        factory.consumeScore(s2, sig2);
    }

    function test_consumeScore_followsScorerRotation() public {
        Score memory s = _score(1);
        bytes memory sig = signScore(scorerPk, address(factory), s);
        vm.prank(roleAdminAddr);
        factory.setScorer(makeAddr("newScorer"));
        vm.prank(address(koperasiPool));
        vm.expectRevert(KoperasiPoolFactory.InvalidScoreSignature.selector);
        factory.consumeScore(s, sig);
    }

    // -- loan ids -------------------------------------------------------------------

    function test_consumeLoanId_onceGlobally() public {
        bytes32 id = keccak256("loan-1");
        vm.expectEmit(true, true, false, true, address(factory));
        emit KoperasiPoolFactory.LoanIdConsumed(id, address(koperasiPool));
        vm.prank(address(koperasiPool));
        factory.consumeLoanId(id);
        assertTrue(factory.loanIdUsed(id));

        vm.prank(address(koperasiPool));
        vm.expectRevert(abi.encodeWithSelector(KoperasiPoolFactory.LoanIdUsed.selector, id));
        factory.consumeLoanId(id);

        vm.prank(adminAddr);
        (address second,) = factory.createPool(
            keccak256("k2"), defaultSigners(), defaultParams(), offRampAddr, feeRecipientAddr, WITHDRAWAL_ACCOUNT_REF
        );
        vm.prank(second);
        vm.expectRevert(abi.encodeWithSelector(KoperasiPoolFactory.LoanIdUsed.selector, id));
        factory.consumeLoanId(id);
    }

    function test_consumeLoanId_revertsOnZeroAndNonPool() public {
        vm.prank(address(koperasiPool));
        vm.expectRevert(KoperasiPoolFactory.ZeroLoanId.selector);
        factory.consumeLoanId(bytes32(0));

        vm.prank(stranger);
        vm.expectRevert(KoperasiPoolFactory.NotPool.selector);
        factory.consumeLoanId(keccak256("loan-1"));
    }

    // -- size -----------------------------------------------------------------------

    function test_implementationsFitContractSizeLimit() public view {
        uint256 limit = 24_576;
        assertLt(address(poolImpl).code.length, limit);
        assertLt(address(governanceImpl).code.length, limit);
        assertLt(address(factory).code.length, limit);
        assertLt(address(attestations).code.length, limit);
        assertLt(address(token).code.length, limit);
    }
}
