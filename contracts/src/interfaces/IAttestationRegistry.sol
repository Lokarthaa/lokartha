// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

/// @notice An off-chain verified attestation, signed by the ATTESTOR key (EIP-712 `Attestation`).
/// @dev Holds only salted commitments and an HMAC nullifier, never personal data.
/// @param applicationRef Opaque reference of the loan application the attestation belongs to.
/// @param commitment Salted commitment over the extracted data.
/// @param periodEnd End of the attested period (unix seconds).
/// @param nullifier HMAC nullifier of the proof, single-use. Doubles as the attestation id.
/// @param verifierKind 0 = Dev, 1 = Reclaim.
/// @param deadline Last timestamp at which the signature may be submitted.
struct AttestationInput {
    bytes32 applicationRef;
    bytes32 commitment;
    uint64 periodEnd;
    bytes32 nullifier;
    uint8 verifierKind;
    uint256 deadline;
}

/// @title IAttestationRegistry
/// @notice Registry of off-chain verified attestations, consumed by koperasi pools.
interface IAttestationRegistry {
    /// @notice An attestation was recorded.
    /// @param id Attestation id (the nullifier).
    /// @param applicationRef Application the attestation belongs to.
    /// @param commitment Salted commitment over the extracted data.
    /// @param periodEnd End of the attested period.
    /// @param verifierKind 0 = Dev, 1 = Reclaim.
    event AttestationRecorded(
        bytes32 indexed id, bytes32 indexed applicationRef, bytes32 commitment, uint64 periodEnd, uint8 verifierKind
    );

    /// @notice Records an attestation signed by the ATTESTOR. Callable by anyone.
    /// @param a The attestation payload.
    /// @param signature ATTESTOR signature over {digest}.
    /// @return id The attestation id (`a.nullifier`).
    function record(AttestationInput calldata a, bytes calldata signature) external returns (bytes32 id);

    /// @notice Whether attestation `id` exists, belongs to `applicationRef` and is still fresh.
    /// @param id Attestation id.
    /// @param applicationRef Application reference to match.
    /// @return True while the attestation is within its time-to-live.
    function isValidFor(bytes32 id, bytes32 applicationRef) external view returns (bool);

    /// @notice EIP-712 digest the ATTESTOR must sign for `a`.
    /// @param a The attestation payload.
    /// @return The typed-data digest.
    function digest(AttestationInput calldata a) external view returns (bytes32);
}
