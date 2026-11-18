// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Action, PoolParams, SignedApproval, SignerRole} from "../types/LokarthaTypes.sol";

/// @title IPoolGovernance
/// @notice Signer registry, parameter store and EIP-712 approval verifier of one koperasi pool.
interface IPoolGovernance {
    /// @notice Role of `account` in the pool, {SignerRole.None} when it is not a signer.
    /// @param account Address to look up.
    /// @return The signer role of `account`.
    function roleOf(address account) external view returns (SignerRole);

    /// @notice Current pool parameters.
    /// @return The parameters, bounded by {Limits}.
    function getParams() external view returns (PoolParams memory);

    /// @notice Off-ramp address payouts are sent to.
    /// @return The off-ramp address.
    function offRamp() external view returns (address);

    /// @notice Reference of the cooperative bank account withdrawals are paid to.
    /// @return The account reference.
    function withdrawalAccountRef() external view returns (bytes32);

    /// @notice EIP-712 digest a signer signs to approve `action` on this pool.
    /// @param action Action being approved.
    /// @param subject Action subject, see the approval table.
    /// @param paramsHash Hash of the action parameters, or zero.
    /// @param nonce Unordered per-signer nonce.
    /// @param deadline Last timestamp the signature is valid.
    /// @return The digest to sign.
    function approvalDigest(Action action, bytes32 subject, bytes32 paramsHash, uint256 nonce, uint256 deadline)
        external
        view
        returns (bytes32);

    /// @notice Verify and consume the approvals for an action. Callable by the pool only.
    /// @dev `approvals[i]` must come from a signer holding `required[i]`;
    ///      {SignerRole.None} accepts any registered signer.
    /// @param action Action being approved.
    /// @param subject Action subject.
    /// @param paramsHash Hash of the action parameters, or zero.
    /// @param approvals Signed approvals, positional against `required`.
    /// @param required Roles required, one per approval.
    function verifyApprovals(
        Action action,
        bytes32 subject,
        bytes32 paramsHash,
        SignedApproval[] calldata approvals,
        SignerRole[] calldata required
    ) external;

    /// @notice Whether `signer` already used `nonce`.
    /// @param signer Approval signer.
    /// @param nonce Nonce to check.
    /// @return True when the nonce is consumed.
    function nonceUsed(address signer, uint256 nonce) external view returns (bool);
}
