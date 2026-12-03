// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/// @notice The one call of MockIDRX the swap needs.
interface IWalletMinter {
    /// @notice Mints to a user's wallet. The caller must hold the BRIDGE role.
    function mintToWallet(address to, uint256 amount, bytes32 ref) external;
}

/// @title MockUsdcSwap
/// @notice Testnet-only swap of USDC for MockIDRX at a rate the owner sets (PRD: "kontrak swap mock"). The caller
///         sends USDC and receives newly minted MockIDRX, and states the least it will accept so a rate change
///         cannot catch it out. It is not a market: there is no pool and no price feed. Do not use it on mainnet,
///         where IDRX is real; swap on a real venue there.
/// @dev The contract must hold the BRIDGE role on the role registry behind MockIDRX, granted by that registry's
///      admin, or {swap} reverts. The USDC it collects stays here until the owner withdraws it.
contract MockUsdcSwap is Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    /// @notice One USDC, in its smallest unit (6 decimals).
    uint256 public constant USDC_UNIT = 1e6;
    /// @notice Lowest rate the owner can set: Rp1,000 per USDC, in MockIDRX units (2 decimals).
    uint256 public constant MIN_RATE = 100_000;
    /// @notice Highest rate the owner can set: Rp100,000 per USDC, in MockIDRX units.
    uint256 public constant MAX_RATE = 10_000_000;

    /// @notice USDC taken in.
    IERC20 public immutable usdc;
    /// @notice MockIDRX paid out.
    IWalletMinter public immutable idrx;
    /// @notice MockIDRX units paid for one USDC.
    uint256 public rate;
    /// @notice Counts swaps; each one gets its own mint reference from this.
    uint256 public swaps;

    /// @notice An amount, or the rate, is zero or out of bounds.
    error InvalidAmount();
    /// @notice The rate is outside {MIN_RATE} to {MAX_RATE}.
    error RateOutOfBounds();
    /// @notice A zero address was given.
    error ZeroAddress();
    /// @notice The swap would pay less than the caller's minimum.
    error BelowMinimum(uint256 out, uint256 minOut);

    /// @notice Someone swapped.
    event Swapped(address indexed account, uint256 usdcIn, uint256 idrxOut, uint256 rate, bytes32 indexed ref);
    /// @notice The owner changed the rate.
    event RateSet(uint256 previousRate, uint256 newRate);
    /// @notice The owner took USDC out.
    event Withdrawn(address indexed to, uint256 amount);

    /// @param usdc_ USDC token.
    /// @param idrx_ MockIDRX.
    /// @param owner_ Sets the rate and withdraws the USDC.
    /// @param rate_ First rate, in MockIDRX units per USDC.
    constructor(IERC20 usdc_, IWalletMinter idrx_, address owner_, uint256 rate_) Ownable(owner_) {
        if (address(usdc_) == address(0) || address(idrx_) == address(0)) revert ZeroAddress();
        _setRate(rate_);
        usdc = usdc_;
        idrx = idrx_;
    }

    /// @notice What `usdcIn` buys now, rounded down.
    /// @param usdcIn USDC in its smallest unit.
    /// @return idrxOut MockIDRX units.
    function quote(uint256 usdcIn) public view returns (uint256 idrxOut) {
        idrxOut = (usdcIn * rate) / USDC_UNIT;
    }

    /// @notice Takes `usdcIn` USDC from the caller and mints the MockIDRX it buys to the caller.
    /// @dev The caller must have approved this contract for `usdcIn`.
    /// @param usdcIn USDC in its smallest unit.
    /// @param minIdrxOut Least MockIDRX the caller accepts.
    /// @return idrxOut MockIDRX minted.
    function swap(uint256 usdcIn, uint256 minIdrxOut) external nonReentrant returns (uint256 idrxOut) {
        idrxOut = quote(usdcIn);
        if (idrxOut == 0) revert InvalidAmount();
        if (idrxOut < minIdrxOut) revert BelowMinimum(idrxOut, minIdrxOut);

        // The caller cannot choose the reference, so nobody can use up one the bridge is about to use.
        bytes32 ref = keccak256(abi.encode(address(this), swaps++));
        emit Swapped(msg.sender, usdcIn, idrxOut, rate, ref);
        usdc.safeTransferFrom(msg.sender, address(this), usdcIn);
        idrx.mintToWallet(msg.sender, idrxOut, ref);
    }

    /// @notice Sets the rate. Owner only.
    /// @param newRate MockIDRX units per USDC.
    function setRate(uint256 newRate) external onlyOwner {
        _setRate(newRate);
    }

    /// @notice Sends collected USDC to `to`. Owner only.
    /// @param to Receiver.
    /// @param amount USDC in its smallest unit.
    function withdraw(address to, uint256 amount) external onlyOwner {
        if (to == address(0)) revert ZeroAddress();
        usdc.safeTransfer(to, amount);
        emit Withdrawn(to, amount);
    }

    function _setRate(uint256 newRate) private {
        if (newRate < MIN_RATE || newRate > MAX_RATE) revert RateOutOfBounds();
        uint256 previous = rate;
        rate = newRate;
        emit RateSet(previous, newRate);
    }
}
