// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {SigilRangeVerifier} from "../src/zk/SigilRangeVerifier.sol";
import {SigilOneOfVerifier} from "../src/zk/SigilOneOfVerifier.sol";
import {SigilMemberVerifier} from "../src/zk/SigilMemberVerifier.sol";

interface IZkVerifier {
    function verify(bytes calldata proof, bytes32[] calldata publicInputs) external view returns (bool);
}

/// The Solidity verifiers of the three circuits of zero-knowledge proofs (open standard,
/// part 8), against proofs made in TypeScript by the same code the vault runs
/// (packages/core/test/fixtures/zkfixtures.ts, written to test/fixtures/zk). A proof checks
/// on chain as it is; changed in any way, or with any public input changed, it does not.
contract SigilZkVerifierTest is Test {
    uint256 internal constant R = 21888242871839275222246405745257275088548364400416034343698204186575808495617;

    IZkVerifier internal range;
    IZkVerifier internal oneOf;
    IZkVerifier internal member;

    function setUp() public {
        range = IZkVerifier(address(new SigilRangeVerifier()));
        oneOf = IZkVerifier(address(new SigilOneOfVerifier()));
        member = IZkVerifier(address(new SigilMemberVerifier()));
    }

    function _fixture(string memory file) internal view returns (bytes memory proof, bytes32[] memory inputs, bytes32 statementHash) {
        string memory json = vm.readFile(string.concat(vm.projectRoot(), "/test/fixtures/zk/", file));
        proof = vm.parseJsonBytes(json, ".proof");
        inputs = vm.parseJsonBytes32Array(json, ".publicInputs");
        statementHash = vm.parseJsonBytes32(json, ".statementHash");
    }

    /// A verifier that reverts or answers false has refused the proof.
    function _accepts(IZkVerifier v, bytes memory proof, bytes32[] memory inputs) internal view returns (bool) {
        try v.verify{gas: 10_000_000}(proof, inputs) returns (bool ok) {
            return ok;
        } catch {
            return false;
        }
    }

    function _check(IZkVerifier v, string memory file, uint256 publicInputs) internal view {
        (bytes memory proof, bytes32[] memory inputs, bytes32 statementHash) = _fixture(file);
        assertEq(inputs.length, publicInputs, "public inputs");
        // The first public input ties the proof to its signed statement: the statement's hash mod r.
        assertEq(uint256(inputs[0]), uint256(statementHash) % R, "bound to its statement");
        assertTrue(v.verify(proof, inputs), "the proof from TypeScript checks on chain");
    }

    function test_rangeProofFromTypeScriptVerifies() public view {
        _check(range, "range.json", 5);
    }

    function test_oneOfProofFromTypeScriptVerifies() public view {
        _check(oneOf, "one-of.json", 34);
    }

    function test_memberProofFromTypeScriptVerifies() public view {
        _check(member, "member.json", 3);
    }

    function _tamperedProofFails(IZkVerifier v, string memory file) internal view {
        (bytes memory proof, bytes32[] memory inputs,) = _fixture(file);
        for (uint256 at = 0; at < proof.length; at += proof.length / 7) {
            bytes memory bad = bytes.concat(proof);
            bad[at] = bytes1(uint8(bad[at]) ^ 0x01);
            assertFalse(_accepts(v, bad, inputs), "a changed byte of the proof");
        }
        bytes memory short = new bytes(proof.length - 32);
        for (uint256 i = 0; i < short.length; i++) short[i] = proof[i];
        assertFalse(_accepts(v, short, inputs), "a shorter proof");
    }

    function test_tamperedProofsFail() public view {
        _tamperedProofFails(range, "range.json");
        _tamperedProofFails(oneOf, "one-of.json");
        _tamperedProofFails(member, "member.json");
    }

    function _changedInputFails(IZkVerifier v, string memory file) internal view {
        (bytes memory proof, bytes32[] memory inputs,) = _fixture(file);
        for (uint256 i = 0; i < inputs.length; i++) {
            bytes32[] memory bad = new bytes32[](inputs.length);
            for (uint256 j = 0; j < inputs.length; j++) bad[j] = inputs[j];
            bad[i] = bytes32(uint256(bad[i]) ^ 1);
            assertFalse(_accepts(v, proof, bad), "a changed public input");
        }
    }

    function test_changedPublicInputsFail() public view {
        // The bind (another statement), the commitment (another value), the bounds, the list, the space and its tag.
        _changedInputFails(range, "range.json");
        _changedInputFails(oneOf, "one-of.json");
        _changedInputFails(member, "member.json");
    }

    function test_aProofForOneCircuitFailsInAnother() public view {
        (bytes memory proof, bytes32[] memory inputs,) = _fixture("range.json");
        assertFalse(_accepts(member, proof, inputs), "range proof in the member verifier");
        (proof, inputs,) = _fixture("member.json");
        assertFalse(_accepts(range, proof, inputs), "member proof in the range verifier");
    }

    /// Each run checks a whole proof, so fewer runs than the other fuzz tests.
    /// forge-config: default.fuzz.runs = 64
    /// forge-config: ci.fuzz.runs = 256
    function testFuzz_randomProofFails(bytes32 seed) public view {
        (bytes memory proof, bytes32[] memory inputs,) = _fixture("member.json");
        uint256 at = uint256(seed) % proof.length;
        bytes1 flip = bytes1(uint8(uint256(seed >> 8) % 255) + 1);
        proof[at] = proof[at] ^ flip;
        assertFalse(_accepts(member, proof, inputs));
    }
}
