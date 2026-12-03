// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Test} from "forge-std/Test.sol";
import {MockIDRX} from "../src/MockIDRX.sol";
import {IPoolRegistry} from "../src/interfaces/IPoolRegistry.sol";
import {MintKind, Roles} from "../src/types/LokarthaTypes.sol";
import {MockPoolRegistry} from "./utils/MockPoolRegistry.sol";

/// @dev Pool double that records the arguments of the last `onMint` call.
contract RecordingPool {
    uint256 public calls;
    uint256 public lastAmount;
    MintKind public lastKind;
    bytes32 public lastRef;
    bytes32 public lastLoanId;
    bool public paused;

    function onMint(uint256 amount, MintKind kind, bytes32 ref, bytes32 loanId) external {
        calls++;
        lastAmount = amount;
        lastKind = kind;
        lastRef = ref;
        lastLoanId = loanId;
    }
}

contract MockIDRXTest is Test {
    MockIDRX internal token;
    MockPoolRegistry internal registry;
    RecordingPool internal pool;
    RecordingPool internal otherPool;

    address internal deployer = makeAddr("deployer");
    address internal bridge = makeAddr("bridge");
    address internal offRamp = makeAddr("offRamp");
    address internal feeRecipient = makeAddr("feeRecipient");
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");

    bytes32 internal constant REF_1 = keccak256("ref-1");
    bytes32 internal constant REF_2 = keccak256("ref-2");
    bytes32 internal constant LOAN = keccak256("loan-1");

    event RegistrySet(address indexed registry);
    event PoolMint(address indexed pool, uint256 amount, MintKind kind, bytes32 indexed ref, bytes32 loanId);
    event OffRampBurn(address indexed pool, address indexed holder, uint256 amount, bytes32 indexed ref);
    event WalletMint(address indexed to, uint256 amount, bytes32 indexed ref);
    event Redeemed(address indexed holder, uint256 amount, bytes32 indexed redemptionId);
    event RedemptionSettled(bytes32 indexed redemptionId);
    event RedemptionReversed(bytes32 indexed redemptionId, address indexed holder, uint256 amount);

    function setUp() public {
        token = new MockIDRX(deployer);
        registry = new MockPoolRegistry();
        pool = new RecordingPool();
        otherPool = new RecordingPool();

        registry.setRole(Roles.BRIDGE, bridge, true);
        registry.setPool(address(pool), true);
        registry.setPool(address(otherPool), true);
        registry.setOffRamp(address(pool), offRamp);
        registry.setFeeRecipient(address(pool), feeRecipient);

        vm.prank(deployer);
        token.setRegistry(IPoolRegistry(address(registry)));
    }

    // --- metadata ---

    function test_metadata() public view {
        assertEq(token.decimals(), 2);
        assertEq(token.name(), "Mock IDRX");
        assertEq(token.symbol(), "mIDRX");
        assertEq(token.deployer(), deployer);
    }

    function test_constructor_rejectsZeroDeployer() public {
        vm.expectRevert(MockIDRX.ZeroAddress.selector);
        new MockIDRX(address(0));
    }

    // --- setRegistry ---

    function test_setRegistry_onlyDeployer() public {
        MockIDRX fresh = new MockIDRX(deployer);
        vm.prank(alice);
        vm.expectRevert(MockIDRX.NotDeployer.selector);
        fresh.setRegistry(IPoolRegistry(address(registry)));
    }

    function test_setRegistry_onlyOnce() public {
        vm.prank(deployer);
        vm.expectRevert(MockIDRX.RegistryAlreadySet.selector);
        token.setRegistry(IPoolRegistry(address(registry)));
    }

    function test_setRegistry_setsAndEmits() public {
        MockIDRX fresh = new MockIDRX(deployer);
        vm.expectEmit(true, false, false, false, address(fresh));
        emit RegistrySet(address(registry));
        vm.prank(deployer);
        fresh.setRegistry(IPoolRegistry(address(registry)));
        assertEq(address(fresh.registry()), address(registry));
    }

    function test_setRegistry_rejectsZero() public {
        MockIDRX fresh = new MockIDRX(deployer);
        vm.prank(deployer);
        vm.expectRevert(MockIDRX.ZeroAddress.selector);
        fresh.setRegistry(IPoolRegistry(address(0)));
    }

    function test_beforeRegistry_mintAndBurnRevert() public {
        MockIDRX fresh = new MockIDRX(deployer);
        vm.prank(bridge);
        vm.expectRevert(MockIDRX.RegistryNotSet.selector);
        fresh.mintToPool(address(pool), 1, MintKind.Deposit, REF_1, bytes32(0));
        vm.prank(bridge);
        vm.expectRevert(MockIDRX.RegistryNotSet.selector);
        fresh.burnFrom(address(pool), offRamp, 1, REF_1);
    }

    function test_beforeRegistry_plainTransfersAllowed() public {
        MockIDRX fresh = new MockIDRX(deployer);
        // No supply exists before the registry is set; a zero-value transfer still runs _update,
        // which must not call the unset registry.
        vm.prank(alice);
        assertTrue(fresh.transfer(bob, 0));
    }

    // --- mintToPool ---

    function test_mintToPool_revertsForNonBridge() public {
        vm.prank(alice);
        vm.expectRevert(MockIDRX.NotBridge.selector);
        token.mintToPool(address(pool), 100, MintKind.Deposit, REF_1, bytes32(0));
    }

    function test_mintToPool_revertsForNonPool() public {
        vm.prank(bridge);
        vm.expectRevert(MockIDRX.NotAPool.selector);
        token.mintToPool(alice, 100, MintKind.Deposit, REF_1, bytes32(0));
    }

    function test_mintToPool_mintsAndCallsOnMint() public {
        vm.expectEmit(true, true, false, true, address(token));
        emit PoolMint(address(pool), 12_345, MintKind.Repayment, REF_1, LOAN);
        vm.prank(bridge);
        token.mintToPool(address(pool), 12_345, MintKind.Repayment, REF_1, LOAN);

        assertEq(token.balanceOf(address(pool)), 12_345);
        assertEq(token.totalSupply(), 12_345);
        assertTrue(token.refUsed(REF_1));
        assertEq(pool.calls(), 1);
        assertEq(pool.lastAmount(), 12_345);
        assertEq(uint8(pool.lastKind()), uint8(MintKind.Repayment));
        assertEq(pool.lastRef(), REF_1);
        assertEq(pool.lastLoanId(), LOAN);
    }

    function test_mintToPool_depositKindPassedThrough() public {
        vm.prank(bridge);
        token.mintToPool(address(pool), 500, MintKind.Deposit, REF_1, bytes32(0));
        assertEq(uint8(pool.lastKind()), uint8(MintKind.Deposit));
        assertEq(pool.lastLoanId(), bytes32(0));
    }

    function test_mintToPool_refReuseReverts_samePoolSameKind() public {
        vm.startPrank(bridge);
        token.mintToPool(address(pool), 100, MintKind.Deposit, REF_1, bytes32(0));
        vm.expectRevert(MockIDRX.RefAlreadyUsed.selector);
        token.mintToPool(address(pool), 100, MintKind.Deposit, REF_1, bytes32(0));
        vm.stopPrank();
    }

    function test_mintToPool_refReuseReverts_otherPoolOtherKind() public {
        vm.startPrank(bridge);
        token.mintToPool(address(pool), 100, MintKind.Deposit, REF_1, bytes32(0));
        vm.expectRevert(MockIDRX.RefAlreadyUsed.selector);
        token.mintToPool(address(otherPool), 100, MintKind.Repayment, REF_1, LOAN);
        vm.stopPrank();
    }

    function test_mintToPool_refReuseReverts_afterBurn() public {
        vm.startPrank(bridge);
        token.mintToPool(address(pool), 100, MintKind.Deposit, REF_1, bytes32(0));
        vm.stopPrank();
        vm.prank(address(pool));
        token.transfer(offRamp, 100);
        vm.startPrank(bridge);
        token.burnFrom(address(pool), offRamp, 100, REF_2);
        vm.expectRevert(MockIDRX.RefAlreadyUsed.selector);
        token.mintToPool(address(pool), 100, MintKind.Deposit, REF_2, bytes32(0));
        vm.stopPrank();
    }

    // --- burnFrom ---

    function _fundOffRamp(uint256 amount) internal {
        vm.prank(bridge);
        token.mintToPool(address(pool), amount, MintKind.Deposit, keccak256("fund"), bytes32(0));
        vm.prank(address(pool));
        token.transfer(offRamp, amount);
    }

    function test_burnFrom_revertsForNonBridge() public {
        _fundOffRamp(1000);
        vm.prank(alice);
        vm.expectRevert(MockIDRX.NotBridge.selector);
        token.burnFrom(address(pool), offRamp, 1000, REF_1);
    }

    function test_burnFrom_revertsForNonPool() public {
        vm.prank(bridge);
        vm.expectRevert(MockIDRX.NotAPool.selector);
        token.burnFrom(alice, offRamp, 1, REF_1);
    }

    function test_burnFrom_offRampSucceeds() public {
        _fundOffRamp(1000);
        vm.expectEmit(true, true, true, true, address(token));
        emit OffRampBurn(address(pool), offRamp, 400, REF_1);
        vm.prank(bridge);
        token.burnFrom(address(pool), offRamp, 400, REF_1);
        assertEq(token.balanceOf(offRamp), 600);
        assertEq(token.totalSupply(), 600);
        assertTrue(token.refUsed(REF_1));
    }

    function test_burnFrom_feeRecipientSucceeds() public {
        vm.prank(bridge);
        token.mintToPool(address(pool), 1000, MintKind.Deposit, keccak256("fund"), bytes32(0));
        vm.prank(address(pool));
        token.transfer(feeRecipient, 300);
        vm.prank(bridge);
        token.burnFrom(address(pool), feeRecipient, 300, REF_1);
        assertEq(token.balanceOf(feeRecipient), 0);
    }

    function test_burnFrom_otherHolderReverts() public {
        vm.prank(bridge);
        token.mintToPool(address(pool), 1000, MintKind.Deposit, keccak256("fund"), bytes32(0));
        vm.prank(address(pool));
        token.transfer(alice, 300);
        vm.prank(bridge);
        vm.expectRevert(MockIDRX.InvalidBurnHolder.selector);
        token.burnFrom(address(pool), alice, 300, REF_1);
    }

    function test_burnFrom_poolItselfReverts() public {
        vm.prank(bridge);
        token.mintToPool(address(pool), 1000, MintKind.Deposit, keccak256("fund"), bytes32(0));
        vm.prank(bridge);
        vm.expectRevert(MockIDRX.InvalidBurnHolder.selector);
        token.burnFrom(address(pool), address(pool), 300, REF_1);
    }

    function test_burnFrom_zeroHolderReverts() public {
        registry.setOffRamp(address(otherPool), address(0));
        vm.prank(bridge);
        vm.expectRevert(MockIDRX.InvalidBurnHolder.selector);
        token.burnFrom(address(otherPool), address(0), 1, REF_1);
    }

    function test_burnFrom_refSingleUse() public {
        _fundOffRamp(1000);
        vm.startPrank(bridge);
        token.burnFrom(address(pool), offRamp, 100, REF_1);
        vm.expectRevert(MockIDRX.RefAlreadyUsed.selector);
        token.burnFrom(address(pool), offRamp, 100, REF_1);
        vm.stopPrank();
    }

    function test_burnFrom_refSharedWithMint() public {
        _fundOffRamp(1000);
        vm.startPrank(bridge);
        token.mintToPool(address(pool), 1, MintKind.Deposit, REF_1, bytes32(0));
        vm.expectRevert(MockIDRX.RefAlreadyUsed.selector);
        token.burnFrom(address(pool), offRamp, 100, REF_1);
        vm.stopPrank();
    }

    // --- Review Focus 2: no transfer from off-ramp into a pool ---

    function test_transfer_offRampToPoolReverts() public {
        _fundOffRamp(1000);
        vm.prank(offRamp);
        vm.expectRevert(MockIDRX.TransferToPoolNotAllowed.selector);
        token.transfer(address(pool), 100);
    }

    function test_transfer_offRampToOtherPoolReverts() public {
        _fundOffRamp(1000);
        vm.prank(offRamp);
        vm.expectRevert(MockIDRX.TransferToPoolNotAllowed.selector);
        token.transfer(address(otherPool), 100);
    }

    function test_transferFrom_offRampToPoolReverts() public {
        _fundOffRamp(1000);
        vm.prank(offRamp);
        token.approve(alice, 100);
        vm.prank(alice);
        vm.expectRevert(MockIDRX.TransferToPoolNotAllowed.selector);
        token.transferFrom(offRamp, address(pool), 100);
    }

    function test_transfer_ordinaryAddressesStillAllowed() public {
        _fundOffRamp(1000);
        vm.prank(offRamp);
        assertTrue(token.transfer(alice, 100));
        vm.prank(alice);
        assertTrue(token.transfer(bob, 40));
        assertEq(token.balanceOf(alice), 60);
        assertEq(token.balanceOf(bob), 40);

        vm.prank(bob);
        token.approve(alice, 10);
        vm.prank(alice);
        assertTrue(token.transferFrom(bob, alice, 10));
        assertEq(token.balanceOf(alice), 70);
    }

    function test_transfer_poolToOffRampAllowed() public {
        vm.prank(bridge);
        token.mintToPool(address(pool), 1000, MintKind.Deposit, REF_1, bytes32(0));
        vm.prank(address(pool));
        assertTrue(token.transfer(offRamp, 1000));
    }

    // --- wallet mint and redeem (level 1) ---

    function test_mintToWallet_mintsAndEmits() public {
        vm.expectEmit(true, true, false, true, address(token));
        emit WalletMint(alice, 5000, REF_1);
        vm.prank(bridge);
        token.mintToWallet(alice, 5000, REF_1);
        assertEq(token.balanceOf(alice), 5000);
        assertEq(token.totalSupply(), 5000);
        assertTrue(token.refUsed(REF_1));
    }

    function test_mintToWallet_onlyBridge() public {
        vm.prank(alice);
        vm.expectRevert(MockIDRX.NotBridge.selector);
        token.mintToWallet(alice, 5000, REF_1);
    }

    function test_mintToWallet_refIsSingleUseAcrossAllMints() public {
        vm.startPrank(bridge);
        token.mintToWallet(alice, 100, REF_1);
        vm.expectRevert(MockIDRX.RefAlreadyUsed.selector);
        token.mintToWallet(bob, 100, REF_1);
        vm.expectRevert(MockIDRX.RefAlreadyUsed.selector);
        token.mintToPool(address(pool), 100, MintKind.Deposit, REF_1, bytes32(0));
        vm.stopPrank();
    }

    function test_mintToWallet_rejectsAPool() public {
        vm.prank(bridge);
        vm.expectRevert(MockIDRX.PoolNotAWallet.selector);
        token.mintToWallet(address(pool), 100, REF_1);
    }

    function test_mintToWallet_rejectsBeforeRegistry() public {
        MockIDRX fresh = new MockIDRX(deployer);
        vm.prank(bridge);
        vm.expectRevert(MockIDRX.RegistryNotSet.selector);
        fresh.mintToWallet(alice, 100, REF_1);
    }

    function test_redeem_burnsOwnTokensAndNumbersTheId() public {
        vm.prank(bridge);
        token.mintToWallet(alice, 1000, REF_1);

        bytes32 first = keccak256(abi.encode(alice, uint256(0)));
        vm.expectEmit(true, true, false, true, address(token));
        emit Redeemed(alice, 300, first);
        vm.prank(alice);
        assertEq(token.redeem(300), first);

        bytes32 second = keccak256(abi.encode(alice, uint256(1)));
        vm.prank(alice);
        assertEq(token.redeem(200), second);

        assertEq(token.balanceOf(alice), 500);
        assertEq(token.totalSupply(), 500);
        assertEq(token.redemptions(alice), 2);
        assertTrue(first != second);
    }

    function test_redeem_cannotBurnMoreThanOwned() public {
        vm.prank(bridge);
        token.mintToWallet(alice, 100, REF_1);
        vm.prank(alice);
        vm.expectRevert();
        token.redeem(101);
    }

    function test_redeem_doesNotUseUpABridgeReference() public {
        vm.prank(bridge);
        token.mintToWallet(alice, 100, REF_1);
        vm.prank(alice);
        token.redeem(50);
        // The bridge can still use any reference it likes: a holder cannot pick one.
        vm.prank(bridge);
        token.mintToWallet(bob, 100, REF_2);
    }

    function test_redeem_poolCannotRedeem() public {
        vm.prank(address(pool));
        vm.expectRevert(MockIDRX.PoolNotAWallet.selector);
        token.redeem(1);
    }

    function test_redemption_isPendingUntilSettled() public {
        vm.prank(bridge);
        token.mintToWallet(alice, 1000, REF_1);
        vm.prank(alice);
        bytes32 id = token.redeem(400);

        (address holder, uint256 amount, MockIDRX.RedemptionStatus status) = token.redemptionOf(id);
        assertEq(holder, alice);
        assertEq(amount, 400);
        assertEq(uint8(status), uint8(MockIDRX.RedemptionStatus.Pending));

        vm.expectEmit(true, false, false, false, address(token));
        emit RedemptionSettled(id);
        vm.prank(bridge);
        token.settleRedemption(id);
        (,, status) = token.redemptionOf(id);
        assertEq(uint8(status), uint8(MockIDRX.RedemptionStatus.Settled));
    }

    function test_redemption_aFailedPayoutReturnsExactlyWhatWasBurned() public {
        vm.prank(bridge);
        token.mintToWallet(alice, 1000, REF_1);
        vm.prank(alice);
        bytes32 id = token.redeem(400);

        vm.expectEmit(true, true, false, true, address(token));
        emit RedemptionReversed(id, alice, 400);
        vm.prank(bridge);
        token.reverseRedemption(id);
        assertEq(token.balanceOf(alice), 1000);
        assertEq(token.totalSupply(), 1000);
    }

    function test_redemption_settledOrReversedCannotBeUndoneOrRepeated() public {
        vm.prank(bridge);
        token.mintToWallet(alice, 1000, REF_1);
        vm.startPrank(alice);
        bytes32 paid = token.redeem(100);
        bytes32 failed = token.redeem(100);
        vm.stopPrank();

        vm.startPrank(bridge);
        token.settleRedemption(paid);
        vm.expectRevert(MockIDRX.RedemptionNotPending.selector);
        token.reverseRedemption(paid);
        vm.expectRevert(MockIDRX.RedemptionNotPending.selector);
        token.settleRedemption(paid);

        token.reverseRedemption(failed);
        vm.expectRevert(MockIDRX.RedemptionNotPending.selector);
        token.reverseRedemption(failed);
        vm.expectRevert(MockIDRX.RedemptionNotPending.selector);
        token.settleRedemption(failed);
        vm.expectRevert(MockIDRX.RedemptionNotPending.selector);
        token.settleRedemption(keccak256("never redeemed"));
        vm.stopPrank();
    }

    function test_redemption_onlyTheBridgeSettlesOrReverses() public {
        vm.prank(bridge);
        token.mintToWallet(alice, 1000, REF_1);
        vm.prank(alice);
        bytes32 id = token.redeem(100);
        vm.startPrank(alice);
        vm.expectRevert(MockIDRX.NotBridge.selector);
        token.reverseRedemption(id);
        vm.expectRevert(MockIDRX.NotBridge.selector);
        token.settleRedemption(id);
        vm.stopPrank();
    }
}
