// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {IRoleRegistry} from "./IRoleRegistry.sol";

/// @title IPoolRegistry
/// @notice Read-only view of the registry of deployed koperasi pools.
interface IPoolRegistry is IRoleRegistry {
    /// @notice Whether `pool` was deployed by the factory.
    /// @param pool Address to check.
    /// @return True when `pool` is a registered pool.
    function isPool(address pool) external view returns (bool);

    /// @notice The off-ramp address registered for `pool`.
    /// @param pool Registered pool.
    /// @return The off-ramp address, or zero when none is set.
    function offRampOf(address pool) external view returns (address);

    /// @notice The service-fee recipient registered for `pool`.
    /// @param pool Registered pool.
    /// @return The fee recipient, or zero when none is set.
    function feeRecipientOf(address pool) external view returns (address);
}
