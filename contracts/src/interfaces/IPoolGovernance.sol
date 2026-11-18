// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Action, ChangeKind, PoolParams, SignedApproval, SignerRole, Signers} from "../types/LokarthaTypes.sol";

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

    /// @notice The pending change with this id; `executableAt` is zero when there is none.
    /// @param changeId Change identifier.
    /// @return kind Kind of change.
    /// @return payload ABI-encoded payload.
    /// @return executableAt First timestamp the change can be executed.
    function pendingChange(bytes32 changeId)
        external
        view
        returns (ChangeKind kind, bytes memory payload, uint256 executableAt);

    /// @notice The pending recovery; both values are zero when there is none.
    /// @return recoveryId Recovery identifier.
    /// @return executableAt First timestamp the recovery can be executed.
    function pendingRecovery() external view returns (bytes32 recoveryId, uint256 executableAt);

    /// @notice When the last signer recovery executed. For {Limits.RECOVERY_COOLDOWN} after it, SetOffRamp and
    ///         SetWithdrawalAccount changes cannot be proposed.
    /// @return Timestamp of the last executed recovery, zero when none ran.
    function recoveredAt() external view returns (uint256);

    /// @notice Propose a signer, parameter, withdrawal-account or off-ramp change. OPERATOR only.
    /// @dev Needs one Manager and one Supervisor approval of `ProposeChange` over
    ///      `keccak256(abi.encode(kind, keccak256(payload)))`. Payload formats: AddSigner
    ///      `(address, SignerRole)`, RemoveSigner `(address)`, SetParams `(PoolParams)`,
    ///      SetWithdrawalAccount `(bytes32)`, SetOffRamp `(address)`.
    /// @param kind Kind of change.
    /// @param payload ABI-encoded change payload.
    /// @param approvals Manager and Supervisor approvals, in that order.
    /// @return changeId Identifier of the change.
    function proposeChange(ChangeKind kind, bytes calldata payload, SignedApproval[] calldata approvals)
        external
        returns (bytes32 changeId);

    /// @notice Apply a pending change once its 72 hour delay passed. OPERATOR only; reverts while paused
    ///         and for a change proposed before the latest executed recovery (it is void).
    /// @param changeId Identifier of the change.
    function executeChange(bytes32 changeId) external;

    /// @notice Cancel a pending change with the approval of any current signer. Works while paused, and
    ///         also clears a change a recovery has voided. A signer cannot cancel the change that removes itself.
    /// @param changeId Identifier of the change.
    /// @param approval `CancelChange` approval over `changeId` from any registered signer.
    function cancelChange(bytes32 changeId, SignedApproval calldata approval) external;

    /// @notice Propose replacing all signers. ADMIN only; one recovery can be pending at a time.
    /// @param newSigners The complete new signer set.
    /// @return recoveryId Identifier of the recovery.
    function proposeRecovery(Signers calldata newSigners) external returns (bytes32 recoveryId);

    /// @notice Replace all signers once the 7 day delay passed. OPERATOR only; reverts while paused.
    function executeRecovery() external;

    /// @notice Cancel the pending recovery with the approval of a current (old) Manager or Supervisor.
    ///         An Officer cannot cancel a recovery.
    /// @param approval `CancelRecovery` approval over the recovery id.
    function cancelRecovery(SignedApproval calldata approval) external;
}
