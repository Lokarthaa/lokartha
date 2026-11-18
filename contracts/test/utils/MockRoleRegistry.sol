// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {IRoleRegistry} from "../../src/interfaces/IRoleRegistry.sol";

/// @dev Test double for {IRoleRegistry} with a free-form setter.
contract MockRoleRegistry is IRoleRegistry {
    mapping(bytes32 role => mapping(address account => bool)) private _roles;

    function setRole(bytes32 role, address account, bool granted) external {
        _roles[role][account] = granted;
    }

    function hasRole(bytes32 role, address account) external view returns (bool) {
        return _roles[role][account];
    }
}
