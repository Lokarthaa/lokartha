// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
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
            bridge: makeAddr("bridge"),
            roleAdmin: makeAddr("roleAdmin"),
            feeRecipient: makeAddr("feeRecipient")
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

        // The cold role admin holds only DEFAULT_ADMIN_ROLE; the deployer (ADMIN, PAUSER) cannot grant roles.
        assertTrue(d.factory.hasRole(d.factory.DEFAULT_ADMIN_ROLE(), cfg.roleAdmin));
        assertFalse(d.factory.hasRole(Roles.ADMIN, cfg.roleAdmin));
        assertFalse(d.factory.hasRole(Roles.PAUSER, cfg.roleAdmin));
        assertFalse(d.factory.hasRole(d.factory.DEFAULT_ADMIN_ROLE(), cfg.deployer));
        assertTrue(d.factory.hasRole(Roles.ADMIN, cfg.deployer));
        assertTrue(d.factory.hasRole(Roles.PAUSER, cfg.deployer));
        assertTrue(d.factory.hasRole(Roles.OPERATOR, cfg.relayer));
        assertTrue(d.factory.hasRole(Roles.BRIDGE, cfg.bridge));

        assertFalse(d.factory.hasRole(Roles.ADMIN, cfg.relayer));
        assertFalse(d.factory.hasRole(Roles.OPERATOR, cfg.deployer));
        assertFalse(d.factory.hasRole(Roles.BRIDGE, cfg.deployer));
        assertFalse(d.factory.hasRole(d.factory.DEFAULT_ADMIN_ROLE(), cfg.relayer));
        assertFalse(d.factory.hasRole(Roles.OPERATOR, cfg.roleAdmin));
        assertFalse(d.factory.hasRole(d.factory.DEFAULT_ADMIN_ROLE(), cfg.bridge));

        assertTrue(d.attestations.hasRole(d.attestations.DEFAULT_ADMIN_ROLE(), cfg.deployer));
        assertTrue(d.attestations.hasRole(d.attestations.ATTESTOR_ROLE(), cfg.attestor));
        assertEq(d.factory.scorer(), cfg.scorer);
    }

    function test_deployerCannotGrantRoles() public {
        Deployment memory d = _deploy();
        bytes32 defaultAdmin = d.factory.DEFAULT_ADMIN_ROLE();
        vm.prank(cfg.deployer);
        vm.expectRevert(
            abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, cfg.deployer, defaultAdmin)
        );
        d.factory.grantRole(Roles.OPERATOR, cfg.deployer);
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

        cfg.bridge = makeAddr("bridge");
        cfg.roleAdmin = cfg.deployer;
        vm.expectRevert(Deploy.DuplicateRoleAddress.selector);
        script.deploy(cfg);
    }

    function test_deployRevertsOnZeroAddress() public {
        cfg.attestor = address(0);
        vm.expectRevert(Deploy.ZeroRoleAddress.selector);
        script.deploy(cfg);

        cfg.attestor = makeAddr("attestor");
        cfg.roleAdmin = address(0);
        vm.expectRevert(Deploy.ZeroRoleAddress.selector);
        script.deploy(cfg);
    }

    function test_runRevertsWhenKeysAreNotDistinct() public {
        vm.setEnv("DEPLOYER_PRIVATE_KEY", "1");
        vm.setEnv("RELAYER_PRIVATE_KEY", "2");
        vm.setEnv("ATTESTOR_PRIVATE_KEY", "3");
        vm.setEnv("SCORER_PRIVATE_KEY", "3");
        vm.setEnv("BRIDGE_PRIVATE_KEY", "5");
        vm.setEnv("ROLE_ADMIN_ADDRESS", vm.toString(makeAddr("roleAdmin")));
        vm.setEnv("FEE_RECIPIENT_ADDRESS", vm.toString(makeAddr("feeRecipient")));
        vm.expectRevert(Deploy.DuplicateRoleAddress.selector);
        script.run();
    }

    function test_runRevertsWhenRoleAdminIsADeployKey() public {
        vm.setEnv("DEPLOYER_PRIVATE_KEY", "1");
        vm.setEnv("RELAYER_PRIVATE_KEY", "2");
        vm.setEnv("ATTESTOR_PRIVATE_KEY", "3");
        vm.setEnv("SCORER_PRIVATE_KEY", "4");
        vm.setEnv("BRIDGE_PRIVATE_KEY", "5");
        vm.setEnv("ROLE_ADMIN_ADDRESS", vm.toString(vm.addr(2)));
        vm.setEnv("FEE_RECIPIENT_ADDRESS", vm.toString(makeAddr("feeRecipient")));
        vm.expectRevert(Deploy.DuplicateRoleAddress.selector);
        script.run();
    }

    function test_deploy_wiresTheLevelBooks() public {
        Deployment memory d = _deploy();
        assertEq(address(d.directLoans.asset()), address(d.token));
        assertEq(address(d.invoices.asset()), address(d.token));
        assertEq(address(d.invoices.shares()), address(d.shares));
        assertEq(d.shares.book(), address(d.invoices));
        assertEq(d.directLoans.feeRecipient(), cfg.feeRecipient);
        assertEq(d.invoices.feeRecipient(), cfg.feeRecipient);
        // The relayer is OPERATOR on the factory, so it can open loans and invoices.
        assertTrue(d.factory.hasRole(Roles.OPERATOR, cfg.relayer));
    }
}
