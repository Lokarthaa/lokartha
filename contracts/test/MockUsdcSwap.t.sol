// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {MockIDRX} from "../src/MockIDRX.sol";
import {IWalletMinter, MockUsdcSwap} from "../src/MockUsdcSwap.sol";
import {IPoolRegistry} from "../src/interfaces/IPoolRegistry.sol";
import {Roles} from "../src/types/LokarthaTypes.sol";
import {MockPoolRegistry} from "./utils/MockPoolRegistry.sol";

/// @dev USDC double: 6 decimals, free minting.
contract TestUsdc is ERC20 {
    constructor() ERC20("USD Coin", "USDC") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function give(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

contract MockUsdcSwapTest is Test {
    MockIDRX internal idrx;
    TestUsdc internal usdc;
    MockPoolRegistry internal registry;
    MockUsdcSwap internal swapper;

    address internal deployer = makeAddr("deployer");
    address internal owner = makeAddr("owner");
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");

    // Rp16,000 per USDC, in MockIDRX units (2 decimals).
    uint256 internal constant RATE = 1_600_000;
    uint256 internal constant ONE_USDC = 1e6;

    event Swapped(address indexed account, uint256 usdcIn, uint256 idrxOut, uint256 rate, bytes32 indexed ref);
    event RateSet(uint256 previousRate, uint256 newRate);
    event Withdrawn(address indexed to, uint256 amount);

    function setUp() public {
        idrx = new MockIDRX(deployer);
        usdc = new TestUsdc();
        registry = new MockPoolRegistry();
        vm.prank(deployer);
        idrx.setRegistry(IPoolRegistry(address(registry)));

        swapper = new MockUsdcSwap(IERC20(address(usdc)), IWalletMinter(address(idrx)), owner, RATE);
        registry.setRole(Roles.BRIDGE, address(swapper), true);

        usdc.give(alice, 1_000 * ONE_USDC);
        usdc.give(bob, 1_000 * ONE_USDC);
        vm.prank(alice);
        usdc.approve(address(swapper), type(uint256).max);
        vm.prank(bob);
        usdc.approve(address(swapper), type(uint256).max);
    }

    function test_constructor() public view {
        assertEq(address(swapper.usdc()), address(usdc));
        assertEq(address(swapper.idrx()), address(idrx));
        assertEq(swapper.owner(), owner);
        assertEq(swapper.rate(), RATE);
    }

    function test_constructor_rejectsZeroAddressesAndBadRate() public {
        vm.expectRevert(MockUsdcSwap.ZeroAddress.selector);
        new MockUsdcSwap(IERC20(address(0)), IWalletMinter(address(idrx)), owner, RATE);
        vm.expectRevert(MockUsdcSwap.ZeroAddress.selector);
        new MockUsdcSwap(IERC20(address(usdc)), IWalletMinter(address(0)), owner, RATE);
        vm.expectRevert(MockUsdcSwap.RateOutOfBounds.selector);
        new MockUsdcSwap(IERC20(address(usdc)), IWalletMinter(address(idrx)), owner, 0);
    }

    function test_quote_roundsDown() public view {
        assertEq(swapper.quote(ONE_USDC), RATE);
        assertEq(swapper.quote(ONE_USDC / 2), RATE / 2);
        // 1 micro-USDC buys less than one MockIDRX unit at this rate.
        assertEq(swapper.quote(1), 1);
        assertEq(swapper.quote(0), 0);
    }

    function test_swap_movesUsdcAndMintsIdrx() public {
        vm.prank(alice);
        uint256 out = swapper.swap(10 * ONE_USDC, 0);

        assertEq(out, 10 * RATE);
        assertEq(idrx.balanceOf(alice), 10 * RATE);
        assertEq(usdc.balanceOf(alice), 990 * ONE_USDC);
        assertEq(usdc.balanceOf(address(swapper)), 10 * ONE_USDC);
        assertEq(swapper.swaps(), 1);
    }

    function test_swap_emitsEventWithTheReference() public {
        bytes32 ref = keccak256(abi.encode(address(swapper), uint256(0)));
        vm.expectEmit(true, true, true, true, address(swapper));
        emit Swapped(alice, ONE_USDC, RATE, RATE, ref);
        vm.prank(alice);
        swapper.swap(ONE_USDC, RATE);
    }

    function test_swap_eachCallGetsItsOwnReference() public {
        vm.prank(alice);
        swapper.swap(ONE_USDC, 0);
        vm.prank(bob);
        swapper.swap(ONE_USDC, 0);
        vm.prank(alice);
        swapper.swap(ONE_USDC, 0);
        assertEq(swapper.swaps(), 3);
        assertEq(idrx.balanceOf(alice), 2 * RATE);
        assertEq(idrx.balanceOf(bob), RATE);
    }

    function test_swap_revertsBelowTheMinimum() public {
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(MockUsdcSwap.BelowMinimum.selector, RATE, RATE + 1));
        swapper.swap(ONE_USDC, RATE + 1);
    }

    function test_swap_protectsAgainstARateChange() public {
        vm.prank(owner);
        swapper.setRate(RATE / 2);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(MockUsdcSwap.BelowMinimum.selector, RATE / 2, RATE));
        swapper.swap(ONE_USDC, RATE);
        assertEq(usdc.balanceOf(alice), 1_000 * ONE_USDC);
    }

    function test_swap_revertsOnZeroOrDust() public {
        vm.startPrank(alice);
        vm.expectRevert(MockUsdcSwap.InvalidAmount.selector);
        swapper.swap(0, 0);
        vm.stopPrank();

        // A rate low enough that one micro-USDC rounds to nothing.
        uint256 minRate = swapper.MIN_RATE();
        vm.prank(owner);
        swapper.setRate(minRate);
        vm.prank(alice);
        vm.expectRevert(MockUsdcSwap.InvalidAmount.selector);
        swapper.swap(1, 0);
    }

    function test_swap_revertsWithoutAllowance() public {
        address carol = makeAddr("carol");
        usdc.give(carol, ONE_USDC);
        vm.prank(carol);
        vm.expectRevert();
        swapper.swap(ONE_USDC, 0);
    }

    function test_swap_revertsWhenSwapLacksTheBridgeRole() public {
        registry.setRole(Roles.BRIDGE, address(swapper), false);
        vm.prank(alice);
        vm.expectRevert(MockIDRX.NotBridge.selector);
        swapper.swap(ONE_USDC, 0);
        // The USDC went nowhere.
        assertEq(usdc.balanceOf(alice), 1_000 * ONE_USDC);
    }

    function test_setRate_ownerOnlyAndBounded() public {
        vm.expectEmit(address(swapper));
        emit RateSet(RATE, 2_000_000);
        vm.prank(owner);
        swapper.setRate(2_000_000);
        assertEq(swapper.rate(), 2_000_000);

        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        swapper.setRate(2_000_000);

        uint256 low = swapper.MIN_RATE() - 1;
        uint256 high = swapper.MAX_RATE() + 1;
        vm.startPrank(owner);
        vm.expectRevert(MockUsdcSwap.RateOutOfBounds.selector);
        swapper.setRate(low);
        vm.expectRevert(MockUsdcSwap.RateOutOfBounds.selector);
        swapper.setRate(high);
        vm.stopPrank();
    }

    function test_withdraw_ownerOnly() public {
        vm.prank(alice);
        swapper.swap(10 * ONE_USDC, 0);

        vm.expectEmit(true, false, false, true, address(swapper));
        emit Withdrawn(bob, 4 * ONE_USDC);
        vm.prank(owner);
        swapper.withdraw(bob, 4 * ONE_USDC);
        assertEq(usdc.balanceOf(address(swapper)), 6 * ONE_USDC);

        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        swapper.withdraw(alice, ONE_USDC);

        vm.prank(owner);
        vm.expectRevert(MockUsdcSwap.ZeroAddress.selector);
        swapper.withdraw(address(0), ONE_USDC);
    }

    function test_ownershipMovesInTwoSteps() public {
        vm.prank(owner);
        swapper.transferOwnership(bob);
        assertEq(swapper.owner(), owner);
        vm.prank(bob);
        swapper.acceptOwnership();
        assertEq(swapper.owner(), bob);
    }

    function testFuzz_swap_idrxOutMatchesTheRate(uint256 usdcIn, uint256 rate) public {
        rate = bound(rate, swapper.MIN_RATE(), swapper.MAX_RATE());
        usdcIn = bound(usdcIn, 1e4, 1_000 * ONE_USDC);
        vm.prank(owner);
        swapper.setRate(rate);

        uint256 expected = (usdcIn * rate) / ONE_USDC;
        vm.prank(alice);
        uint256 out = swapper.swap(usdcIn, expected);

        assertEq(out, expected);
        assertEq(idrx.balanceOf(alice), expected);
        assertEq(usdc.balanceOf(address(swapper)), usdcIn);
    }
}
