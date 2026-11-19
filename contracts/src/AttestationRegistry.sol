// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {IAttestationRegistry, AttestationInput} from "./interfaces/IAttestationRegistry.sol";
import {Limits} from "./types/LokarthaTypes.sol";

/// @title AttestationRegistry
/// @notice On-chain record of zkTLS attestations. Only salted commitments and HMAC nullifiers are
///         stored, never personal data.
/// @dev TRUST MODEL: an attestation is only as strong as the ATTESTOR key. The API verifies the
///      zkTLS proof off-chain and signs the result, so this registry relies on a trusted oracle
///      (the API's ATTESTOR key), not on trustless proof verification. Proofs are deliberately not
///      verified on-chain, to keep the extracted data out of public calldata.
contract AttestationRegistry is IAttestationRegistry, AccessControl, EIP712 {
    /// @notice Role of the API key that signs verified attestations.
    bytes32 public constant ATTESTOR_ROLE = keccak256("LOKARTHA_ATTESTOR");

    /// @dev EIP-712 typehash of {AttestationInput}.
    bytes32 private constant ATTESTATION_TYPEHASH = keccak256(
        "Attestation(bytes32 applicationRef,bytes32 commitment,uint64 periodEnd,bytes32 nullifier,uint8 verifierKind,uint256 deadline)"
    );

    /// @dev Highest accepted `verifierKind` (0 = Dev, 1 = Reclaim).
    uint8 private constant MAX_VERIFIER_KIND = 1;

    struct Stored {
        bytes32 applicationRef;
        bytes32 commitment;
        uint64 periodEnd;
        uint8 verifierKind;
        uint64 recordedAt;
    }

    mapping(bytes32 id => Stored) private _attestations;

    /// @notice An address argument is zero.
    error ZeroAddress();
    /// @notice The application reference is zero.
    error ZeroApplicationRef();
    /// @notice The verifier kind is not 0 (Dev) or 1 (Reclaim).
    error InvalidVerifierKind();
    /// @notice The signature deadline has passed.
    error DeadlineExpired();
    /// @notice The attested period ends in the future.
    error PeriodEndInFuture();
    /// @notice The attested period ended more than {Limits.MAX_PERIOD_AGE} ago.
    error PeriodTooOld();
    /// @notice The nullifier was already recorded.
    error NullifierUsed();
    /// @notice The signature is malformed or not from an ATTESTOR.
    error InvalidSigner();

    /// @param admin Receives DEFAULT_ADMIN_ROLE, which manages the ATTESTOR role.
    /// @param attestor Initial ATTESTOR (the API signing key).
    constructor(address admin, address attestor) EIP712("Lokartha Attestation Registry", "1") {
        if (admin == address(0) || attestor == address(0)) revert ZeroAddress();
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(ATTESTOR_ROLE, attestor);
    }

    /// @inheritdoc IAttestationRegistry
    /// @dev Anyone may submit; the ATTESTOR signature is the authority. Reverts on a reused
    ///      nullifier, an expired deadline, a future or over-age `periodEnd`, an unknown
    ///      `verifierKind`, a zero `applicationRef`, or a signer without ATTESTOR_ROLE.
    function record(AttestationInput calldata a, bytes calldata signature) external returns (bytes32 id) {
        if (a.applicationRef == bytes32(0)) revert ZeroApplicationRef();
        if (a.verifierKind > MAX_VERIFIER_KIND) revert InvalidVerifierKind();
        // Time-based checks tolerate validator drift: windows are days wide, deadlines are minutes to hours.
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp > a.deadline) revert DeadlineExpired();
        // forge-lint: disable-next-line(block-timestamp)
        if (a.periodEnd > block.timestamp) revert PeriodEndInFuture();
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp - a.periodEnd > Limits.MAX_PERIOD_AGE) revert PeriodTooOld();

        id = a.nullifier;
        if (_attestations[id].recordedAt != 0) revert NullifierUsed();

        // The error is checked below; the third return value (the error argument) is not needed.
        // slither-disable-next-line unused-return
        (address signer, ECDSA.RecoverError err,) = ECDSA.tryRecover(_digest(a), signature);
        if (err != ECDSA.RecoverError.NoError || !hasRole(ATTESTOR_ROLE, signer)) revert InvalidSigner();

        _attestations[id] = Stored({
            applicationRef: a.applicationRef,
            commitment: a.commitment,
            periodEnd: a.periodEnd,
            verifierKind: a.verifierKind,
            // casting to 'uint64' is safe because block.timestamp stays below 2^64 for billions of years
            // forge-lint: disable-next-line(unsafe-typecast)
            recordedAt: uint64(block.timestamp)
        });
        // tryRecover and hasRole are internal and make no external call, so logs cannot be reordered.
        // forge-lint: disable-next-line(reentrancy-events)
        emit AttestationRecorded(id, a.applicationRef, a.commitment, a.periodEnd, a.verifierKind);
    }

    /// @inheritdoc IAttestationRegistry
    function isValidFor(bytes32 id, bytes32 applicationRef) external view returns (bool) {
        Stored storage s = _attestations[id];
        uint256 recordedAt = s.recordedAt;
        if (recordedAt == 0 || s.applicationRef != applicationRef) return false;
        // forge-lint: disable-next-line(block-timestamp)
        return block.timestamp < recordedAt + Limits.ATTESTATION_TTL;
    }

    /// @inheritdoc IAttestationRegistry
    function digest(AttestationInput calldata a) external view returns (bytes32) {
        return _digest(a);
    }

    /// @notice Returns the stored attestation `id`. All fields are zero for an unknown id.
    /// @param id Attestation id (the nullifier).
    /// @return applicationRef Application the attestation belongs to.
    /// @return commitment Salted commitment over the extracted data.
    /// @return periodEnd End of the attested period.
    /// @return verifierKind 0 = Dev, 1 = Reclaim.
    /// @return recordedAt Timestamp at which it was recorded.
    function getAttestation(bytes32 id)
        external
        view
        returns (bytes32 applicationRef, bytes32 commitment, uint64 periodEnd, uint8 verifierKind, uint64 recordedAt)
    {
        Stored storage s = _attestations[id];
        return (s.applicationRef, s.commitment, s.periodEnd, s.verifierKind, s.recordedAt);
    }

    function _digest(AttestationInput calldata a) private view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(
                abi.encode(
                    ATTESTATION_TYPEHASH,
                    a.applicationRef,
                    a.commitment,
                    a.periodEnd,
                    a.nullifier,
                    a.verifierKind,
                    a.deadline
                )
            )
        );
    }
}
