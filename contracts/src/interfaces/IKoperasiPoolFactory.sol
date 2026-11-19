// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {IPoolRegistry} from "./IPoolRegistry.sol";
import {Score} from "../types/LokarthaTypes.sol";

/// @title IKoperasiPoolFactory
/// @notice Surface of the pool factory that pools and governance clones depend on: global roles,
///         the global pause flag, the scorer key and the single-use score nonces and loan ids.
interface IKoperasiPoolFactory is IPoolRegistry {
    /// @notice The governance clone of `pool`, zero when `pool` is not registered.
    /// @param pool Registered pool.
    /// @return The governance address.
    function governanceOf(address pool) external view returns (address);

    /// @notice Address whose EIP-712 signature authenticates a {Score}.
    /// @return The scorer address.
    function scorer() external view returns (address);

    /// @notice EIP-712 digest the scorer must sign for `s`.
    /// @param s The score payload.
    /// @return The typed-data digest, under the factory domain.
    function scoreDigest(Score calldata s) external view returns (bytes32);

    /// @notice Verifies the scorer signature over `s` and burns its nonce. Registered pools only.
    /// @param s The score payload.
    /// @param sig Scorer signature over {scoreDigest}.
    /// @return digest The score digest.
    function consumeScore(Score calldata s, bytes calldata sig) external returns (bytes32 digest);

    /// @notice Marks `loanId` as used across all pools. Registered pools only.
    /// @param loanId Loan identifier, nonzero and never used before.
    function consumeLoanId(bytes32 loanId) external;

    /// @notice Whether every pool is paused.
    /// @return True while the global pause is on.
    function globalPaused() external view returns (bool);

    /// @notice The MockIDRX token the pools hold.
    /// @return The token address.
    function token() external view returns (address);

    /// @notice The attestation registry pools consult.
    /// @return The registry address.
    function attestations() external view returns (address);
}
