// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

/// @notice A signed EIP-3009 `ReceiveWithAuthorization` to a Lokartha contract, sent by the relayer.
/// @param validAfter The signature is valid after this time (seconds).
/// @param validBefore The signature is valid before this time (seconds).
/// @param salt Makes the nonce unique; chosen by the signer. The contract derives the nonce from it, the action
///        and the target, so a signature for one action cannot be spent on another.
/// @param signature EOA or EIP-1271 signature.
struct Authorization {
    uint256 validAfter;
    uint256 validBefore;
    bytes32 salt;
    bytes signature;
}

/// @title IERC3009
/// @notice Transfers signed by the holder and sent by anyone (EIP-3009), with the `bytes` signature form so
///         smart wallets (EIP-1271) can sign too. Lokartha's relayer sends them, so users never need gas.
interface IERC3009 {
    /// @notice Moves `value` from `from` to `to` on `from`'s signature. Anyone may submit it.
    function transferWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        bytes calldata signature
    ) external;

    /// @notice Like {transferWithAuthorization}, but only `to` may submit it, so a contract can pull a payment
    ///         and act on it in the same call without anyone front-running the transfer alone.
    function receiveWithAuthorization(
        address from,
        address to,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        bytes calldata signature
    ) external;

    /// @notice Whether `authorizer` already used or cancelled `nonce`.
    function authorizationState(address authorizer, bytes32 nonce) external view returns (bool);
}
