// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {KeptRegistry} from "../src/KeptRegistry.sol";

contract KeptRegistryTest is Test {
    KeptRegistry reg;
    address owner = makeAddr("owner");
    address updater = makeAddr("updater");
    address tokenA = makeAddr("A");
    address tokenB = makeAddr("B");

    function setUp() public {
        reg = new KeptRegistry(owner, updater);
    }

    function _status(KeptRegistry.State state, bool clean, uint16 kept, uint16 decided) internal pure returns (KeptRegistry.Status memory) {
        return KeptRegistry.Status({state: state, clean: clean, kept: kept, decided: decided, verifiedSince: 1_796_000_000, updatedAt: 0, record: keccak256("leaf")});
    }

    function test_the_updater_writes_and_anyone_reads() public {
        address[] memory tokens = new address[](2);
        tokens[0] = tokenA;
        tokens[1] = tokenB;
        KeptRegistry.Status[] memory s = new KeptRegistry.Status[](2);
        s[0] = _status(KeptRegistry.State.Verified, true, 6, 6);
        s[1] = _status(KeptRegistry.State.Revoked, false, 1, 3);
        vm.warp(1_796_650_000);
        vm.prank(updater);
        reg.setStatuses(tokens, s);
        assertTrue(reg.isVerified(tokenA));
        assertTrue(reg.isClean(tokenA));
        assertFalse(reg.isVerified(tokenB));
        assertFalse(reg.isClean(tokenB));
        KeptRegistry.Status memory a = reg.statusOf(tokenA);
        assertEq(a.kept, 6);
        assertEq(a.updatedAt, 1_796_650_000);
        assertEq(a.record, keccak256("leaf"));
        assertEq(reg.entries(), 2);
        // An unknown token reads as Unknown.
        assertEq(uint8(reg.statusOf(makeAddr("C")).state), uint8(KeptRegistry.State.Unknown));
        // Writing again does not count a new entry.
        vm.prank(updater);
        reg.setStatuses(tokens, s);
        assertEq(reg.entries(), 2);
    }

    function test_only_the_updater_writes() public {
        address[] memory tokens = new address[](1);
        tokens[0] = tokenA;
        KeptRegistry.Status[] memory s = new KeptRegistry.Status[](1);
        s[0] = _status(KeptRegistry.State.Verified, true, 1, 1);
        vm.expectRevert(KeptRegistry.NotUpdater.selector);
        reg.setStatuses(tokens, s);
        vm.prank(owner);
        reg.setUpdater(address(this));
        reg.setStatuses(tokens, s);
        assertTrue(reg.isClean(tokenA));
    }

    function test_refuses_bad_input() public {
        address[] memory tokens = new address[](1);
        tokens[0] = tokenA;
        KeptRegistry.Status[] memory none = new KeptRegistry.Status[](0);
        vm.startPrank(updater);
        vm.expectRevert(KeptRegistry.LengthMismatch.selector);
        reg.setStatuses(tokens, none);
        KeptRegistry.Status[] memory s = new KeptRegistry.Status[](1);
        s[0] = _status(KeptRegistry.State.Verified, false, 4, 3);
        vm.expectRevert(KeptRegistry.BadCounts.selector);
        reg.setStatuses(tokens, s);
        vm.stopPrank();
    }
}
