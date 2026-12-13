import { describe, expect, it } from "vitest";
import { encodePacked } from "viem";
import { SEAL_MESSAGE_BYTES, SEAL_SIGNATURE_CONTEXT, sealMessage, sealMessageHex, sealSignatureContext, toHex } from "../src";

const input = {
  chainId: 4663,
  contract: "0xA482Fcc6b0Febee91dD80E244bB56712688BddCD",
  hour: 499191,
  root: "0xe602cce677225c39963e909f4c7fed2ffda023d3f658eb2115d301b609f427aa",
  leaves: 2,
};

// chainId uint256 | contract address | hour uint64 | root bytes32 | leaves uint32
const VECTOR =
  "0x" +
  "0000000000000000000000000000000000000000000000000000000000001237" +
  "a482fcc6b0febee91dd80e244bb56712688bddcd" +
  "0000000000079df7" +
  "e602cce677225c39963e909f4c7fed2ffda023d3f658eb2115d301b609f427aa" +
  "00000002";

describe("seal signature message", () => {
  it("packs the fixed vector in exactly 96 bytes", () => {
    const msg = sealMessage(input);
    expect(msg.length).toBe(SEAL_MESSAGE_BYTES);
    expect("0x" + toHex(msg)).toBe(VECTOR);
    expect(sealMessageHex(input)).toBe(VECTOR);
  });

  it("matches Solidity's abi.encodePacked", () => {
    const packed = encodePacked(
      ["uint256", "address", "uint64", "bytes32", "uint32"],
      [BigInt(input.chainId), input.contract as `0x${string}`, BigInt(input.hour), input.root as `0x${string}`, input.leaves],
    );
    expect(sealMessageHex(input)).toBe(packed.toLowerCase());
  });

  it("takes bigints and any address case", () => {
    expect(sealMessageHex({ ...input, chainId: 4663n, hour: 499191n, leaves: 2n, contract: input.contract.toLowerCase() })).toBe(VECTOR);
  });

  it("refuses values that do not fit", () => {
    expect(() => sealMessage({ ...input, leaves: 2 ** 32 })).toThrow(/32 bits/);
    expect(() => sealMessage({ ...input, leaves: -1 })).toThrow();
    expect(() => sealMessage({ ...input, hour: 2n ** 64n })).toThrow(/64 bits/);
    expect(() => sealMessage({ ...input, root: "0x1234" })).toThrow(/root/);
    expect(() => sealMessage({ ...input, contract: "0xA482" })).toThrow(/contract/);
    expect(() => sealMessage({ ...input, hour: 1.5 })).toThrow(/whole/);
  });

  it("uses the agreed context", () => {
    expect(SEAL_SIGNATURE_CONTEXT).toBe("sigil/seal/v1");
    expect(new TextDecoder().decode(sealSignatureContext())).toBe("sigil/seal/v1");
  });
});
