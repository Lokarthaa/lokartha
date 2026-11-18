// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {MintKind} from "../types/LokarthaTypes.sol";

/// @title IKoperasiPool
/// @notice Callback surface a pool exposes to MockIDRX.
interface IKoperasiPool {
    /// @notice Called by MockIDRX right after tokens are minted to the pool.
    /// @param amount Amount minted, in token units.
    /// @param kind Whether the mint is a deposit or a repayment.
    /// @param ref Off-chain payment reference, unique across all mints and burns.
    /// @param loanId Loan the repayment belongs to, zero for deposits.
    function onMint(uint256 amount, MintKind kind, bytes32 ref, bytes32 loanId) external;

    /// @notice Whether the pool is paused. Governance refuses to execute changes while it is.
    /// @return True when the pool is paused.
    function paused() external view returns (bool);

    /// @notice Cash held by the pool and not committed to a withdrawal.
    /// @return Idle cash, in token units.
    function idleCash() external view returns (uint256);

    /// @notice Principal lent out and not yet repaid or written down.
    /// @return Outstanding principal, in token units.
    function outstandingPrincipal() external view returns (uint256);

    /// @notice Funds reserved for withdrawal requests that are not yet paid out.
    /// @return Pending withdrawals, in token units.
    function pendingWithdrawals() external view returns (uint256);

    /// @notice Pool value: idle cash plus outstanding principal.
    /// @return The pool value, in token units.
    function poolValue() external view returns (uint256);

    /// @notice Recipient of the pool's service fees.
    /// @return The fee recipient address.
    function feeRecipient() external view returns (address);

    /// @notice The governance clone of this pool.
    /// @return The governance address.
    function governance() external view returns (address);
}
