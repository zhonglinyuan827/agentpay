// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Checkout} from "../src/Checkout.sol";
import {MockUSD8} from "../src/mocks/MockUSD8.sol";

/// @notice AgentPay deploy script.
///   - Aevum testnet (44005) and the local fork (440050): uses the real tUSD8.
///   - Plain local anvil (31337) only: deploys MockUSD8 first and mints 1,000 to the deployer.
///   Env: TOKEN (optional override), MERCHANT (optional; defaults to the deployer).
contract Deploy is Script {
    address constant AEVUM_TUSD8 = 0x456569838f1d43009A91ebA4263147Afd7233483;

    function run() external returns (Checkout checkout, address token) {
        vm.startBroadcast();
        (, address deployer,) = vm.readCallers();
        address merchant = vm.envOr("MERCHANT", deployer);
        address tokenOverride = vm.envOr("TOKEN", address(0));

        if (tokenOverride != address(0)) {
            token = tokenOverride;
        } else if (AEVUM_TUSD8.code.length > 0) {
            token = AEVUM_TUSD8;
        } else {
            require(block.chainid == 31337, "tUSD8 not found on this chain. Check the RPC (Aevum testnet is 44005).");
            MockUSD8 mock = new MockUSD8();
            mock.mint(deployer, 1_000e6);
            token = address(mock);
        }
        checkout = new Checkout(IERC20(token), merchant);
        vm.stopBroadcast();

        console.log("chainId  ", block.chainid);
        console.log("token    ", token);
        console.log("merchant ", merchant);
        console.log("Checkout ", address(checkout));
    }
}
