// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {KeptBond} from "../src/KeptBond.sol";

/// A token with a burn that lowers the supply, like SIGIL; optionally keeps a share of each transfer.
contract BurnToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    uint256 public totalSupply;
    uint256 public feeBps;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
        totalSupply += amount;
    }

    function setFee(uint256 bps) external {
        feeBps = bps;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        _move(msg.sender, to, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        allowance[from][msg.sender] -= amount;
        _move(from, to, amount);
        return true;
    }

    function burn(uint256 amount) external {
        balanceOf[msg.sender] -= amount;
        totalSupply -= amount;
    }

    function _move(address from, address to, uint256 amount) private {
        balanceOf[from] -= amount;
        uint256 fee = (amount * feeBps) / 10_000;
        balanceOf[to] += amount - fee;
        totalSupply -= fee;
    }
}

contract KeptBondTest is Test {
    BurnToken sigil;
    KeptBond bond;
    address owner = makeAddr("owner");
    address keeper = makeAddr("keeper");
    address team = makeAddr("team");
    address token = makeAddr("token");
    bytes32 promiseId = keccak256("promise-1");
    bytes32 evidence = keccak256("sealed record of the broken period");

    function setUp() public {
        sigil = new BurnToken();
        bond = new KeptBond(address(sigil), owner, keeper);
        sigil.mint(team, 10_000_000e18);
        vm.prank(team);
        sigil.approve(address(bond), type(uint256).max);
    }

    function _post(uint256 amount, uint64 term) internal returns (uint256 id) {
        vm.prank(team);
        id = bond.post(token, promiseId, amount, uint64(block.timestamp) + term);
    }

    function test_post_locks_the_tokens() public {
        uint256 id = _post(1_000_000e18, 30 days);
        KeptBond.Bond memory b = bond.bondOf(id);
        assertEq(b.team, team);
        assertEq(b.token, token);
        assertEq(b.promiseId, promiseId);
        assertEq(b.amount, 1_000_000e18);
        assertEq(uint8(b.state), uint8(KeptBond.State.Active));
        assertEq(sigil.balanceOf(address(bond)), 1_000_000e18);
        assertEq(bond.totalBonded(), 1_000_000e18);
    }

    function test_records_what_actually_arrived() public {
        sigil.setFee(300);
        uint256 id = _post(1_000_000e18, 30 days);
        assertEq(bond.bondOf(id).amount, 970_000e18);
    }

    function test_term_must_be_within_bounds() public {
        vm.startPrank(team);
        vm.expectRevert(KeptBond.BadTerm.selector);
        bond.post(token, promiseId, 1e18, uint64(block.timestamp) + 1 hours);
        vm.expectRevert(KeptBond.BadTerm.selector);
        bond.post(token, promiseId, 1e18, uint64(block.timestamp) + 731 days);
        vm.expectRevert(KeptBond.ZeroAmount.selector);
        bond.post(token, promiseId, 0, uint64(block.timestamp) + 30 days);
        vm.stopPrank();
    }

    function test_release_only_after_the_term_and_only_to_the_team() public {
        uint256 id = _post(1_000_000e18, 30 days);
        vm.expectRevert(KeptBond.NotYet.selector);
        bond.release(id);
        vm.warp(block.timestamp + 30 days);
        vm.prank(makeAddr("anyone"));
        bond.release(id);
        assertEq(sigil.balanceOf(team), 10_000_000e18);
        assertEq(uint8(bond.bondOf(id).state), uint8(KeptBond.State.Released));
        vm.expectRevert(KeptBond.NotActive.selector);
        bond.release(id);
    }

    function test_a_broken_promise_burns_the_bond_after_the_wait() public {
        uint256 id = _post(2_000_000e18, 60 days);
        uint256 supply = sigil.totalSupply();
        vm.prank(team);
        vm.expectRevert(KeptBond.NotKeeper.selector);
        bond.proposeBurn(id, evidence);
        vm.prank(keeper);
        bond.proposeBurn(id, evidence);
        vm.expectRevert(KeptBond.NotYet.selector);
        bond.executeBurn(id);
        // A pending burn holds the release back, even past the term.
        vm.warp(block.timestamp + 61 days);
        vm.expectRevert(KeptBond.BurnPending.selector);
        bond.release(id);
        bond.executeBurn(id);
        assertEq(sigil.totalSupply(), supply - 2_000_000e18);
        assertEq(bond.totalBurned(), 2_000_000e18);
        assertEq(bond.totalBonded(), 0);
        assertEq(uint8(bond.bondOf(id).state), uint8(KeptBond.State.Burned));
    }

    function test_the_owner_can_cancel_a_wrong_burn() public {
        uint256 id = _post(1e24, 60 days);
        vm.prank(keeper);
        bond.proposeBurn(id, evidence);
        vm.prank(keeper);
        vm.expectRevert(KeptBond.NotOwner.selector);
        bond.cancelBurn(id);
        vm.prank(owner);
        bond.cancelBurn(id);
        vm.warp(block.timestamp + 3 days);
        vm.expectRevert(KeptBond.NoBurnPending.selector);
        bond.executeBurn(id);
        vm.warp(block.timestamp + 60 days);
        bond.release(id);
        assertEq(sigil.balanceOf(team), 10_000_000e18);
    }

    function test_no_burn_after_the_term_ended() public {
        uint256 id = _post(1e24, 10 days);
        vm.warp(block.timestamp + 10 days);
        vm.prank(keeper);
        vm.expectRevert(KeptBond.Ended.selector);
        bond.proposeBurn(id, evidence);
    }

    function test_nobody_can_take_a_bond() public {
        _post(1e24, 10 days);
        // The only ways out are release (to the team) and burn: no function sends SIGIL anywhere else.
        vm.prank(owner);
        bond.setKeeper(makeAddr("newKeeper"));
        assertEq(sigil.balanceOf(address(bond)), 1e24);
    }

    function testFuzz_bonds_add_up(uint96 a, uint96 b) public {
        vm.assume(a > 0 && b > 0 && uint256(a) + b <= 10_000_000e18);
        uint256 x = _post(a, 5 days);
        uint256 y = _post(b, 9 days);
        assertEq(bond.totalBonded(), uint256(a) + b);
        vm.warp(block.timestamp + 5 days);
        bond.release(x);
        assertEq(bond.totalBonded(), b);
        vm.prank(keeper);
        bond.proposeBurn(y, evidence);
        vm.warp(block.timestamp + 2 days);
        bond.executeBurn(y);
        assertEq(bond.totalBonded(), 0);
        assertEq(sigil.balanceOf(address(bond)), 0);
    }
}
