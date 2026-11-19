// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Test} from "forge-std/Test.sol";
import {Strings} from "@openzeppelin/contracts/utils/Strings.sol";

contract ToolchainTest is Test {
    function test_OpenZeppelinRemappingResolves() public pure {
        assertEq(Strings.toString(84532), "84532");
    }
}
