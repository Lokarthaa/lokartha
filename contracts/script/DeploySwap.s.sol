// SPDX-License-Identifier: MIT
pragma solidity 0.8.38;

import {Script, console} from "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IWalletMinter, MockUsdcSwap} from "../src/MockUsdcSwap.sol";

/// @title DeploySwap
/// @notice Deploys the testnet-only USDC to MockIDRX swap next to an existing deployment. Never run it on mainnet.
/// @dev Required env: DEPLOYER_PRIVATE_KEY, MOCK_IDRX_ADDRESS, USDC_ADDRESS, SWAP_OWNER_ADDRESS (the address that
///      sets the rate and withdraws the USDC; the cold role admin works), SWAP_CUSTODY_ADDRESS (the bridge account
///      that holds the MockIDRX backing users' Rupiah), SWAP_RATE_UPDATER_ADDRESS (the server's relayer, which
///      pushes the market rate in), SWAP_RATE (MockIDRX units per USDC, 2
///      decimals, so Rp16,000 is 1600000). Afterwards the factory's role admin must grant BRIDGE to the swap address
///      the script prints, or every swap reverts. Under `--broadcast` the address is written to
///      `deployments/<chainId>.swap.json`.
contract DeploySwap is Script {
    function run() external returns (MockUsdcSwap swapper) {
        uint256 deployerKey = vm.envUint("DEPLOYER_PRIVATE_KEY");
        vm.startBroadcast(deployerKey);
        swapper = new MockUsdcSwap(
            IERC20(vm.envAddress("USDC_ADDRESS")),
            IWalletMinter(vm.envAddress("MOCK_IDRX_ADDRESS")),
            vm.envAddress("SWAP_OWNER_ADDRESS"),
            vm.envAddress("SWAP_CUSTODY_ADDRESS"),
            vm.envAddress("SWAP_RATE_UPDATER_ADDRESS"),
            vm.envUint("SWAP_RATE")
        );
        vm.stopBroadcast();

        console.log("MockUsdcSwap:", address(swapper));
        console.log("Grant BRIDGE to it from the role admin before use.");
        if (vm.isContext(VmSafe.ForgeContext.ScriptBroadcast)) {
            string memory key = "swap";
            string memory json = vm.serializeAddress(key, "mockUsdcSwap", address(swapper));
            vm.writeJson(json, string.concat("./deployments/", vm.toString(block.chainid), ".swap.json"));
        }
    }
}
