// Post-quantum signatures on the hourly seals. The server signs each seal with
// one SLH-DSA-SHA2-128s key (FIPS 205), a hash-based signature that a quantum
// computer cannot forge. Anyone can check a signature against the seal stored
// in the SigilSeal contract, on chain, with Mortise's SLH-DSA verifier.
//
// The signed message is exactly 96 bytes, packed, big-endian:
//
//   chainId  uint256   32 bytes
//   contract address   20 bytes   (the SigilSeal contract)
//   hour     uint64     8 bytes
//   root     bytes32   32 bytes
//   leaves   uint32     4 bytes
//
// and the signing context is the UTF-8 string "sigil/seal/v1".

import { concatBytes, fromHex, toHex, utf8 } from "./encoding";

/** The signature scheme of the seal signatures. */
export const SEAL_SIGNATURE_SCHEME = "SLH-DSA-SHA2-128s";
/** The FIPS 205 context string every seal signature is made with. */
export const SEAL_SIGNATURE_CONTEXT = "sigil/seal/v1";
/** The length of the signed message in bytes. */
export const SEAL_MESSAGE_BYTES = 96;
/** Mortise's on-chain SLH-DSA verifier on Robinhood Chain: verify(bytes pk, bytes ctx, bytes message, bytes signature) returns (bool). */
export const SEAL_SIGNATURE_VERIFIER = "0x69f2f5a002ACF42e49c2e3A785576ba1c4A6A4b3";

export interface SealMessageInput {
  /** The chain the SigilSeal contract is on (4663 for Robinhood Chain). */
  chainId: number | bigint;
  /** The SigilSeal contract address, 0x and 40 hex characters (any case). */
  contract: string;
  /** The seal number: Unix time divided by 3600, rounded down. */
  hour: number | bigint;
  /** The Merkle root of the hour, 0x and 64 hex characters, as sealOf(hour) returns it. */
  root: string;
  /** The leaf count of the seal, as sealOf(hour) returns it. A uint32 in SigilSeal. */
  leaves: number | bigint;
}

function uintBytes(value: number | bigint, bytes: number, name: string): Uint8Array {
  if (typeof value === "number" && !Number.isSafeInteger(value)) throw new Error(`${name} must be a whole number`);
  let n = BigInt(value);
  if (n < 0n || n >= 1n << BigInt(bytes * 8)) throw new Error(`${name} does not fit in ${bytes * 8} bits`);
  const out = new Uint8Array(bytes);
  for (let i = bytes - 1; i >= 0; i--) {
    out[i] = Number(n & 0xffn);
    n >>= 8n;
  }
  return out;
}

function fixedHex(value: string, bytes: number, name: string): Uint8Array {
  if (!new RegExp(`^0x[0-9a-fA-F]{${bytes * 2}}$`).test(value)) throw new Error(`${name} must be 0x and ${bytes * 2} hex characters`);
  return fromHex(value);
}

/**
 * The exact 96 bytes a seal signature signs:
 * chainId uint256 | contract address | hour uint64 | root bytes32 | leaves uint32,
 * packed and big-endian, the same as Solidity's
 * abi.encodePacked(uint256(chainId), address(contract), uint64(hour), bytes32(root), uint32(leaves)).
 *
 * Rebuild it from sealOf(hour) on the SigilSeal contract, then check the signature with
 * verify(publicKey, utf8("sigil/seal/v1"), message, signature) on Mortise's verifier.
 */
export function sealMessage(input: SealMessageInput): Uint8Array {
  const out = concatBytes(
    uintBytes(input.chainId, 32, "chainId"),
    fixedHex(input.contract, 20, "contract"),
    uintBytes(input.hour, 8, "hour"),
    fixedHex(input.root, 32, "root"),
    uintBytes(input.leaves, 4, "leaves"),
  );
  if (out.length !== SEAL_MESSAGE_BYTES) throw new Error("A seal message is 96 bytes");
  return out;
}

/** The same message as 0x-prefixed hex, ready for an eth_call. */
export function sealMessageHex(input: SealMessageInput): string {
  return "0x" + toHex(sealMessage(input));
}

/** The signing context as bytes. */
export function sealSignatureContext(): Uint8Array {
  return utf8(SEAL_SIGNATURE_CONTEXT);
}
