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

/// @notice The EIP-3009 call of Circle's USDC the swap uses to take a holder's USDC on a signed message.
interface IUsdcReceive {
    /// @notice Moves `value` from `from` to the caller, which must be `to`, on `from`'s signature.
    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external;
}

/// @title MockUsdcSwap
/// @notice Testnet-only swap of USDC for MockIDRX at a rate that follows the market (PRD: "kontrak swap mock"). The caller
///         sends USDC and receives newly minted MockIDRX, and states the least it will accept so a rate change
///         cannot catch it out. A contract cannot fetch a price, so a hot `rateUpdater` account (the server's
///         relayer) pushes the market rate in; it may move it by at most {MAX_UPDATE_BPS} per update, and a rate
///         older than {MAX_RATE_AGE} stops swaps until it is refreshed. The owner can set any rate within bounds.
///         It is not a market: there is no pool. Do not use it on mainnet,
///         where IDRX is real; swap on a real venue there.
///         There are two ways in. {swap} is for a holder who sends the transaction: the USDC and the MockIDRX
///         both belong to the caller. {swapWithAuthorization} is for the gasless flow: the holder signs an
///         EIP-3009 message, anyone sends it, and the MockIDRX goes to the platform's `custody` account that backs
///         the holder's Rupiah balance, never to an address the sender picks.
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
    /// @notice Highest change, in basis points of the current rate, one {updateRate} may make.
    uint256 public constant MAX_UPDATE_BPS = 1_000;
    /// @notice A rate older than this (seconds) stops swaps until it is refreshed.
    uint256 public constant MAX_RATE_AGE = 1 hours;

    /// @notice Account that pushes the market rate in. Set by the owner.
    address public rateUpdater;
    /// @notice When the rate was last set.
    uint256 public rateUpdatedAt;
    /// @notice Where the MockIDRX of a gasless swap goes. Set by the owner.
    address public custody;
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
    /// @notice The caller is not the rate updater.
    error NotRateUpdater();
    /// @notice The new rate moves too far from the current one for the rate updater.
    error RateStepTooLarge();
    /// @notice The rate is older than {MAX_RATE_AGE}.
    error StaleRate();
    /// @notice The swap would pay less than the caller's minimum.
    error BelowMinimum(uint256 out, uint256 minOut);

    /// @notice Someone swapped.
    event Swapped(
        address indexed account, address indexed receiver, uint256 usdcIn, uint256 idrxOut, uint256 rate, bytes32 ref
    );
    /// @notice The owner changed where gasless swaps pay out.
    event CustodySet(address indexed previousCustody, address indexed newCustody);
    /// @notice The owner changed the rate.
    event RateSet(uint256 previousRate, uint256 newRate);
    /// @notice The owner changed who pushes the rate in.
    event RateUpdaterSet(address indexed previousUpdater, address indexed newUpdater);
    /// @notice The owner took USDC out.
    event Withdrawn(address indexed to, uint256 amount);

    /// @param usdc_ USDC token.
    /// @param idrx_ MockIDRX.
    /// @param owner_ Sets the rate and withdraws the USDC.
    /// @param custody_ Where the MockIDRX of a gasless swap goes.
    /// @param rateUpdater_ Account that pushes the market rate in.
    /// @param rate_ First rate, in MockIDRX units per USDC.
    constructor(
        IERC20 usdc_,
        IWalletMinter idrx_,
        address owner_,
        address custody_,
        address rateUpdater_,
        uint256 rate_
    ) Ownable(owner_) {
        if (address(usdc_) == address(0) || address(idrx_) == address(0)) revert ZeroAddress();
        _setCustody(custody_);
        _setRateUpdater(rateUpdater_);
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
        bytes32 ref;
        (idrxOut, ref) = _price(msg.sender, msg.sender, usdcIn, minIdrxOut);
        usdc.safeTransferFrom(msg.sender, address(this), usdcIn);
        idrx.mintToWallet(msg.sender, idrxOut, ref);
    }

    /// @notice Takes `usdcIn` USDC from `from` on their EIP-3009 signature and mints the MockIDRX it buys to
    ///         {custody}. Anyone may send it; the signature fixes who pays and how much, and the receiver is not
    ///         the sender's to choose.
    /// @param from USDC holder who signed.
    /// @param usdcIn USDC in its smallest unit, as signed.
    /// @param minIdrxOut Least MockIDRX to accept; the transaction reverts, and the signature stays unused, below it.
    /// @param validBefore Unix seconds the signature stops working, as signed.
    /// @param nonce The signature's single-use nonce, as signed.
    /// @param v Signature part.
    /// @param r Signature part.
    /// @param s Signature part.
    /// @return idrxOut MockIDRX minted.
    function swapWithAuthorization(
        address from,
        uint256 usdcIn,
        uint256 minIdrxOut,
        uint256 validBefore,
        bytes32 nonce,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external nonReentrant returns (uint256 idrxOut) {
        address receiver = custody;
        bytes32 ref;
        (idrxOut, ref) = _price(from, receiver, usdcIn, minIdrxOut);
        IUsdcReceive(address(usdc))
            .receiveWithAuthorization(from, address(this), usdcIn, 0, validBefore, nonce, v, r, s);
        idrx.mintToWallet(receiver, idrxOut, ref);
    }

    /// @notice Sets the rate to any value within bounds. Owner only.
    /// @param newRate MockIDRX units per USDC.
    function setRate(uint256 newRate) external onlyOwner {
        _setRate(newRate);
    }

    /// @notice Pushes the market rate in. Rate updater only, and by at most {MAX_UPDATE_BPS} from the current rate.
    /// @param newRate MockIDRX units per USDC.
    function updateRate(uint256 newRate) external {
        if (msg.sender != rateUpdater) revert NotRateUpdater();
        uint256 current = rate;
        uint256 step = newRate > current ? newRate - current : current - newRate;
        if (step * 10_000 > current * MAX_UPDATE_BPS) revert RateStepTooLarge();
        _setRate(newRate);
    }

    /// @notice Sets who pushes the market rate in. Owner only.
    /// @param newUpdater The account.
    function setRateUpdater(address newUpdater) external onlyOwner {
        _setRateUpdater(newUpdater);
    }

    /// @notice Sets where gasless swaps pay out. Owner only.
    /// @param newCustody The platform's custody account.
    function setCustody(address newCustody) external onlyOwner {
        _setCustody(newCustody);
    }

    /// @notice Sends collected USDC to `to`. Owner only.
    /// @param to Receiver.
    /// @param amount USDC in its smallest unit.
    function withdraw(address to, uint256 amount) external onlyOwner {
        if (to == address(0)) revert ZeroAddress();
        usdc.safeTransfer(to, amount);
        emit Withdrawn(to, amount);
    }

    /// @dev Prices a swap, numbers it and announces it, before any token moves.
    function _price(address account, address receiver, uint256 usdcIn, uint256 minIdrxOut)
        private
        returns (uint256 idrxOut, bytes32 ref)
    {
        // An hour-long window is not worth a validator's while to shift by seconds.
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp > rateUpdatedAt + MAX_RATE_AGE) revert StaleRate();
        idrxOut = quote(usdcIn);
        if (idrxOut == 0) revert InvalidAmount();
        if (idrxOut < minIdrxOut) revert BelowMinimum(idrxOut, minIdrxOut);
        // The caller cannot choose the reference, so nobody can use up one the bridge is about to use.
        ref = keccak256(abi.encode(address(this), swaps++));
        emit Swapped(account, receiver, usdcIn, idrxOut, rate, ref);
    }

    function _setRateUpdater(address newUpdater) private {
        if (newUpdater == address(0)) revert ZeroAddress();
        address previous = rateUpdater;
        rateUpdater = newUpdater;
        emit RateUpdaterSet(previous, newUpdater);
    }

    function _setCustody(address newCustody) private {
        if (newCustody == address(0)) revert ZeroAddress();
        address previous = custody;
        custody = newCustody;
        emit CustodySet(previous, newCustody);
    }

    function _setRate(uint256 newRate) private {
        if (newRate < MIN_RATE || newRate > MAX_RATE) revert RateOutOfBounds();
        uint256 previous = rate;
        rate = newRate;
        rateUpdatedAt = block.timestamp;
        emit RateSet(previous, newRate);
    }
}
