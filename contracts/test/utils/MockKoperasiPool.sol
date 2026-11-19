// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

/// @dev Test double for the pool surface governance reads: a settable `paused()` flag.
contract MockKoperasiPool {
    bool public paused;

    function setPaused(bool value) external {
        paused = value;
    }
}
