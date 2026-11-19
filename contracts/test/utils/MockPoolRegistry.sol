// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {IPoolRegistry} from "../../src/interfaces/IPoolRegistry.sol";

/// @dev Test double for {IPoolRegistry} with free-form setters.
contract MockPoolRegistry is IPoolRegistry {
    mapping(bytes32 role => mapping(address account => bool)) private _roles;
    mapping(address pool => bool) private _isPool;
    mapping(address pool => address) private _offRamp;
    mapping(address pool => address) private _feeRecipient;

    function setRole(bytes32 role, address account, bool granted) external {
        _roles[role][account] = granted;
    }

    function setPool(address pool, bool registered) external {
        _isPool[pool] = registered;
    }

    function setOffRamp(address pool, address offRamp) external {
        _offRamp[pool] = offRamp;
    }

    function setFeeRecipient(address pool, address feeRecipient) external {
        _feeRecipient[pool] = feeRecipient;
    }

    function hasRole(bytes32 role, address account) external view returns (bool) {
        return _roles[role][account];
    }

    function isPool(address pool) external view returns (bool) {
        return _isPool[pool];
    }

    function offRampOf(address pool) external view returns (address) {
        return _offRamp[pool];
    }

    function feeRecipientOf(address pool) external view returns (address) {
        return _feeRecipient[pool];
    }
}
