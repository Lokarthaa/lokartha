// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

/// @title IERC3525
/// @notice The ERC-3525 semi-fungible token interface: a token has a slot and a value, and value can move
///         between tokens of the same slot. Written from EIP-3525; the value-moving calls are not payable.
/// @dev Combine with ERC-721. ERC-165 id of this interface: 0xd5358140.
interface IERC3525 {
    /// @notice Value moved between two tokens of one slot (`_fromTokenId` is 0 on mint, `_toTokenId` on burn).
    event TransferValue(uint256 indexed _fromTokenId, uint256 indexed _toTokenId, uint256 _value);
    /// @notice An operator was approved to move up to `_value` out of a token.
    event ApprovalValue(uint256 indexed _tokenId, address indexed _operator, uint256 _value);
    /// @notice A token's slot was set (on mint) or changed.
    event SlotChanged(uint256 indexed _tokenId, uint256 indexed _oldSlot, uint256 indexed _newSlot);

    /// @notice Decimals of a token's value.
    function valueDecimals() external view returns (uint8);

    /// @notice The value of a token.
    function balanceOf(uint256 _tokenId) external view returns (uint256);

    /// @notice The slot of a token.
    function slotOf(uint256 _tokenId) external view returns (uint256);

    /// @notice Lets `_operator` move up to `_value` out of `_tokenId`.
    function approve(uint256 _tokenId, address _operator, uint256 _value) external;

    /// @notice How much `_operator` may still move out of `_tokenId`.
    function allowance(uint256 _tokenId, address _operator) external view returns (uint256);

    /// @notice Moves `_value` from one token to another of the same slot.
    function transferFrom(uint256 _fromTokenId, uint256 _toTokenId, uint256 _value) external;

    /// @notice Moves `_value` out of a token into a new token for `_to`, in the same slot.
    /// @return newTokenId The new token.
    function transferFrom(uint256 _fromTokenId, address _to, uint256 _value) external returns (uint256 newTokenId);
}
