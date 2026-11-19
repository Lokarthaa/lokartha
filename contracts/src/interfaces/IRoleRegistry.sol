// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

/// @title IRoleRegistry
/// @notice Read-only view of the protocol role registry.
interface IRoleRegistry {
    /// @notice Whether `account` holds `role`.
    /// @param role Role id, see {Roles}.
    /// @param account Address to check.
    /// @return True when `account` holds `role`.
    function hasRole(bytes32 role, address account) external view returns (bool);
}
