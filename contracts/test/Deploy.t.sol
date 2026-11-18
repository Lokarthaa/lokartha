// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Test} from "forge-std/Test.sol";
import {Deploy, DeployConfig, Deployment} from "../script/Deploy.s.sol";
import {Roles} from "../src/types/LokarthaTypes.sol";

contract DeployTest is Test {
    Deploy internal script;
    DeployConfig internal cfg;

    function setUp() public {
        script = new Deploy();
        cfg = DeployConfig({
            deployer: makeAddr("deployer"),
            relayer: makeAddr("relayer"),
            attestor: makeAddr("attestor"),
            scorer: makeAddr("scorer"),
            bridge: makeAddr("bridge")
        });
    }

    /// @dev Under `forge script --broadcast` the broadcaster sends every call of `deploy`; in a test the script
    ///      contract itself is the sender, so it plays the deployer role here.
    function _deploy() internal returns (Deployment memory) {
        cfg.deployer = address(script);
        return script.deploy(cfg);
    }

    function test_deployWiresRoles() public {
        Deployment memory d = _deploy();

        assertTrue(d.factory.hasRole(d.factory.DEFAULT_ADMIN_ROLE(), cfg.deployer));
        assertTrue(d.factory.hasRole(Roles.ADMIN, cfg.deployer));
        assertTrue(d.factory.hasRole(Roles.PAUSER, cfg.deployer));
        assertTrue(d.factory.hasRole(Roles.OPERATOR, cfg.relayer));
        assertTrue(d.factory.hasRole(Roles.BRIDGE, cfg.bridge));

        assertFalse(d.factory.hasRole(Roles.ADMIN, cfg.relayer));
        assertFalse(d.factory.hasRole(Roles.OPERATOR, cfg.deployer));
        assertFalse(d.factory.hasRole(Roles.BRIDGE, cfg.deployer));
        assertFalse(d.factory.hasRole(d.factory.DEFAULT_ADMIN_ROLE(), cfg.relayer));
        assertFalse(d.factory.hasRole(d.factory.DEFAULT_ADMIN_ROLE(), cfg.bridge));

        assertTrue(d.attestations.hasRole(d.attestations.DEFAULT_ADMIN_ROLE(), cfg.deployer));
        assertTrue(d.attestations.hasRole(d.attestations.ATTESTOR_ROLE(), cfg.attestor));
        assertEq(d.factory.scorer(), cfg.scorer);
    }

    function test_deployWiresContracts() public {
        Deployment memory d = _deploy();

        assertEq(address(d.token.registry()), address(d.factory));
        assertEq(d.token.deployer(), cfg.deployer);
        assertEq(d.factory.POOL_IMPLEMENTATION(), address(d.poolImplementation));
        assertEq(d.factory.GOVERNANCE_IMPLEMENTATION(), address(d.governanceImplementation));
        assertEq(address(d.factory.token()), address(d.token));
        assertEq(address(d.factory.attestations()), address(d.attestations));
        assertEq(d.token.decimals(), 2);
    }

    function test_deployRevertsOnDuplicateAddress() public {
        cfg.relayer = cfg.deployer;
        vm.expectRevert(Deploy.DuplicateRoleAddress.selector);
        script.deploy(cfg);

        cfg.relayer = makeAddr("relayer");
        cfg.bridge = cfg.scorer;
        vm.expectRevert(Deploy.DuplicateRoleAddress.selector);
        script.deploy(cfg);
    }

    function test_deployRevertsOnZeroAddress() public {
        cfg.attestor = address(0);
        vm.expectRevert(Deploy.ZeroRoleAddress.selector);
        script.deploy(cfg);
    }

    function test_runRevertsWhenKeysAreNotDistinct() public {
        vm.setEnv("DEPLOYER_PRIVATE_KEY", "1");
        vm.setEnv("RELAYER_PRIVATE_KEY", "2");
        vm.setEnv("ATTESTOR_PRIVATE_KEY", "3");
        vm.setEnv("SCORER_PRIVATE_KEY", "3");
        vm.setEnv("BRIDGE_PRIVATE_KEY", "5");
        vm.expectRevert(Deploy.DuplicateRoleAddress.selector);
        script.run();
    }
}
