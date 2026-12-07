// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {KeptBond} from "../src/KeptBond.sol";
import {KeptRegistry} from "../src/KeptRegistry.sol";

/// Deploys Kept v3's two contracts on Robinhood Chain. KEEPER is the key the site burns broken bonds with
/// (SIGIL_KEPT_BOND_KEEPER_KEY) and writes the registry with (SIGIL_KEPT_REGISTRY_KEY); OWNER can replace it,
/// cancel a wrong burn in its two-day wait, and nothing else. The SIGIL token is fixed in the bond contract.
///   OWNER=0x... KEEPER=0x... forge script script/DeployKept.s.sol --rpc-url https://rpc.mainnet.chain.robinhood.com --interactives 1 --broadcast
/// Then set on the site: SIGIL_KEPT_BOND, SIGIL_KEPT_BOND_FROM (the deploy block), SIGIL_KEPT_BOND_KEEPER_KEY,
/// SIGIL_KEPT_REGISTRY and SIGIL_KEPT_REGISTRY_KEY.
contract DeployKept is Script {
    address constant SIGIL = 0x1e786d31934fC64F450eE47e3F61B41516312f4E;

    function run() external returns (KeptBond bond, KeptRegistry registry) {
        address owner = vm.envAddress("OWNER");
        address keeper = vm.envAddress("KEEPER");
        require(owner != address(0) && keeper != address(0), "OWNER and KEEPER are needed");
        vm.startBroadcast();
        bond = new KeptBond(SIGIL, owner, keeper);
        registry = new KeptRegistry(owner, keeper);
        vm.stopBroadcast();
        console2.log("SIGIL_KEPT_BOND", address(bond));
        console2.log("SIGIL_KEPT_REGISTRY", address(registry));
        console2.log("block", block.number);
    }
}
