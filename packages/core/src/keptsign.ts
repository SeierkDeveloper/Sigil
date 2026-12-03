// Sigil Kept: a verified team's updates are signed with a key made from its
// claim key. The claim key is the secret the team got once, when it claimed
// its token; the signing key is derived from it in the team's own browser, so
// every update it posts carries an Ed25519 signature anyone can check against
// the public key shown on the token's page.

import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { fromBase64Url, toBase64Url, toHex, utf8 } from "./encoding";
import { canonicalJson } from "./life";

export const KEPT_UPDATE_TITLE_MAX = 120;
export const KEPT_UPDATE_BODY_MAX = 2_000;

/** One update as the team signs it. */
export interface KeptUpdateStatement {
  v: 1;
  type: "sigil-kept-update";
  chainId: number;
  /** The token's contract address, lower case. */
  token: string;
  title: string;
  body: string;
  /** When the team signed it (ISO time). */
  at: string;
  /** The public key the signature checks against (base64url). */
  signingKey: string;
}

/** The signing key a claim key gives: the same every time, and nothing else can be derived from it. */
export function keptSigningKey(claimKey: string): { seed: Uint8Array; publicKey: string } {
  const seed = sha256(utf8(`sigil-kept-signing-v1\n${claimKey.trim()}`));
  return { seed, publicKey: toBase64Url(ed25519.getPublicKey(seed)) };
}

export function keptUpdateMessage(s: KeptUpdateStatement): Uint8Array {
  return utf8(`sigil-kept-update-v1\n${canonicalJson(s)}`);
}

/** A short fingerprint of a signing key, for showing next to an update. */
export function keptKeyFingerprint(publicKey: string): string {
  return toHex(sha256(utf8(publicKey))).slice(0, 16);
}

export function signKeptUpdate(claimKey: string, s: KeptUpdateStatement): string {
  const key = keptSigningKey(claimKey);
  if (s.signingKey !== key.publicKey) throw new Error("The update names another signing key.");
  return toBase64Url(ed25519.sign(keptUpdateMessage(s), key.seed));
}

/** Whether an update is signed by the key it names. */
export function keptUpdateHolds(s: KeptUpdateStatement, signature: string): boolean {
  try {
    return ed25519.verify(fromBase64Url(signature), keptUpdateMessage(s), fromBase64Url(s.signingKey));
  } catch {
    return false;
  }
}
