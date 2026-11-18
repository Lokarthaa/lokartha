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
}
