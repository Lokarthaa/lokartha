// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Script, console} from "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {AttestationRegistry} from "../src/AttestationRegistry.sol";
import {KoperasiPool} from "../src/KoperasiPool.sol";
import {KoperasiPoolFactory} from "../src/KoperasiPoolFactory.sol";
import {DirectLoanBook} from "../src/DirectLoanBook.sol";
import {InvoiceBook} from "../src/InvoiceBook.sol";
import {LokarthaCreditSFT} from "../src/LokarthaCreditSFT.sol";
import {MockIDRX} from "../src/MockIDRX.sol";
import {PoolGovernance} from "../src/PoolGovernance.sol";
import {IAttestationRegistry} from "../src/interfaces/IAttestationRegistry.sol";
import {InitialRoles} from "../src/types/LokarthaTypes.sol";

/// @notice Addresses that hold a role in the deployed system.
/// @param deployer ADMIN and PAUSER on the factory; deploys MockIDRX and wires its registry. It cannot grant roles.
/// @param relayer OPERATOR on the factory.
/// @param attestor ATTESTOR on the attestation registry.
/// @param scorer Scorer address accepted by the factory.
/// @param bridge BRIDGE on the factory.
/// @param feeRecipient Receives the platform's part of the interest of level 1 and level 2 loans. May equal
///        any other address.
/// @param roleAdmin DEFAULT_ADMIN_ROLE on the factory: grants and revokes roles and sets the scorer. A cold key's
///        address; the key itself never sits on the deploy host.
struct DeployConfig {
    address deployer;
    address relayer;
    address attestor;
    address scorer;
    address bridge;
    address roleAdmin;
    address feeRecipient;
}

/// @notice Contracts created by {Deploy.deploy}.
struct Deployment {
    MockIDRX token;
    AttestationRegistry attestations;
    KoperasiPool poolImplementation;
    PoolGovernance governanceImplementation;
    KoperasiPoolFactory factory;
    DirectLoanBook directLoans;
    LokarthaCreditSFT shares;
    InvoiceBook invoices;
}

/// @title Deploy
/// @notice Deploys the Lokartha M1 system and assigns the operational roles.
/// @dev Role plan (MVP): the cold role admin holds only DEFAULT_ADMIN_ROLE; the deployer holds ADMIN and, for the MVP,
///      PAUSER (a separate pauser key is out of scope); relayer is OPERATOR; bridge is BRIDGE. Only DEFAULT_ADMIN_ROLE
///      can grant roles, so the factory constructor hands OPERATOR, BRIDGE and PAUSER out and the deployer never
///      holds the power to grant them. The six addresses must be distinct (PRD 11.3). {deploy} is environment-free so
///      tests can call it; {run} reads the keys, broadcasts and, only under `--broadcast`, writes
///      `deployments/<chainId>.json`.
contract Deploy is Script {
    /// @dev Two role holders share the same address.
    error DuplicateRoleAddress();
    /// @dev A role address is the zero address.
    error ZeroRoleAddress();

    /// @notice Reads the role keys from the environment, deploys under broadcast and writes the deployment file.
    /// @dev Required env: DEPLOYER_PRIVATE_KEY, RELAYER_PRIVATE_KEY, ATTESTOR_PRIVATE_KEY, SCORER_PRIVATE_KEY,
    ///      BRIDGE_PRIVATE_KEY, and ROLE_ADMIN_ADDRESS (an address, never a key). A dry run (no `--broadcast`) leaves
    ///      no file on disk. Only the deployer key signs; the other keys are used to derive addresses.
    function run() external returns (Deployment memory d) {
        uint256 deployerKey = vm.envUint("DEPLOYER_PRIVATE_KEY");
        DeployConfig memory cfg = DeployConfig({
            deployer: vm.addr(deployerKey),
            relayer: vm.addr(vm.envUint("RELAYER_PRIVATE_KEY")),
            attestor: vm.addr(vm.envUint("ATTESTOR_PRIVATE_KEY")),
            scorer: vm.addr(vm.envUint("SCORER_PRIVATE_KEY")),
            bridge: vm.addr(vm.envUint("BRIDGE_PRIVATE_KEY")),
            roleAdmin: vm.envAddress("ROLE_ADMIN_ADDRESS"),
            feeRecipient: vm.envAddress("FEE_RECIPIENT_ADDRESS")
        });

        vm.startBroadcast(deployerKey);
        d = deploy(cfg);
        vm.stopBroadcast();

        if (vm.isContext(VmSafe.ForgeContext.ScriptBroadcast)) {
            _write(cfg, d);
        } else {
            console.log("dry run: deployment file not written");
        }
    }

    /// @notice Deploys every contract and assigns the roles. Must be executed as `cfg.deployer`.
    /// @param cfg Role addresses; all six must be nonzero and pairwise distinct.
    /// @return d The deployed contracts.
    function deploy(DeployConfig memory cfg) public returns (Deployment memory d) {
        _checkDistinct(cfg);

        d.attestations = new AttestationRegistry(cfg.deployer, cfg.attestor);
        d.token = new MockIDRX(cfg.deployer);
        d.poolImplementation = new KoperasiPool();
        d.governanceImplementation = new PoolGovernance();
        d.factory = new KoperasiPoolFactory(
            cfg.roleAdmin,
            cfg.deployer,
            InitialRoles({operator: cfg.relayer, bridge: cfg.bridge, pauser: cfg.deployer}),
            address(d.poolImplementation),
            address(d.governanceImplementation),
            d.token,
            IAttestationRegistry(address(d.attestations)),
            cfg.scorer
        );
        d.token.setRegistry(d.factory);

        // Level 1 and level 2 books use the factory as their role registry (OPERATOR) and the same attestations.
        if (cfg.feeRecipient == address(0)) revert ZeroRoleAddress();
        d.directLoans =
            new DirectLoanBook(d.token, d.factory, cfg.feeRecipient, IAttestationRegistry(address(d.attestations)));
        d.shares = new LokarthaCreditSFT(cfg.deployer);
        d.invoices = new InvoiceBook(
            d.token, d.factory, cfg.feeRecipient, IAttestationRegistry(address(d.attestations)), d.shares
        );
        d.shares.initialize(address(d.invoices));
    }

    function _checkDistinct(DeployConfig memory c) private pure {
        address[6] memory a = [c.deployer, c.relayer, c.attestor, c.scorer, c.bridge, c.roleAdmin];
        for (uint256 i = 0; i < a.length; ++i) {
            if (a[i] == address(0)) revert ZeroRoleAddress();
            for (uint256 j = i + 1; j < a.length; ++j) {
                if (a[i] == a[j]) revert DuplicateRoleAddress();
            }
        }
    }

    function _write(DeployConfig memory cfg, Deployment memory d) private {
        string memory key = "deployment";
        vm.serializeUint(key, "chainId", block.chainid);
        vm.serializeAddress(key, "mockIdrx", address(d.token));
        vm.serializeAddress(key, "attestationRegistry", address(d.attestations));
        vm.serializeAddress(key, "koperasiPoolImplementation", address(d.poolImplementation));
        vm.serializeAddress(key, "poolGovernanceImplementation", address(d.governanceImplementation));
        vm.serializeAddress(key, "koperasiPoolFactory", address(d.factory));
        vm.serializeAddress(key, "directLoanBook", address(d.directLoans));
        vm.serializeAddress(key, "lokarthaCreditSft", address(d.shares));
        vm.serializeAddress(key, "invoiceBook", address(d.invoices));
        vm.serializeAddress(key, "feeRecipient", cfg.feeRecipient);
        vm.serializeAddress(key, "deployer", cfg.deployer);
        vm.serializeAddress(key, "relayer", cfg.relayer);
        vm.serializeAddress(key, "attestor", cfg.attestor);
        vm.serializeAddress(key, "scorer", cfg.scorer);
        vm.serializeAddress(key, "bridge", cfg.bridge);
        string memory json = vm.serializeAddress(key, "roleAdmin", cfg.roleAdmin);
        vm.writeJson(json, string.concat("./deployments/", vm.toString(block.chainid), ".json"));
    }
}
