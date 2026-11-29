// The Telegram key: an X25519 key pair of its own for everything the bot
// receives for one vault. The bot seals each message to its public half the
// moment it arrives (a DM, a question, a group message to catch up on), keeps
// only the sealed box, and can open none of it. The private half is wrapped by
// the vault key, so any open vault opens the boxes, and, when the owner runs a
// node of their own, under a key derived from that node's app secret too.
//
//   item box   sealed box (part 2) to the Telegram key, context sigil:tg-item:<item id>
//   node box   AES-256-GCM under HKDF(app secret, "sigil:wrap:telegram"), AAD sigil:tg-node:<app id>
//
// It is a key apart from the vault box key on purpose: a node given this key
// can open what the bot sealed, and nothing sealed to the vault itself.

import { boxKeyPairFromSecret, decodeBoxPublicKey, encodeBoxPublicKey, newBoxKeyPair, openSealedJson, sealJson, type BoxKeyPair } from "../box";
import { decryptBytes, decryptJson, encryptBytes, encryptJson, hkdf, importKey } from "../crypto";
import { fromBase64Url, toBase64Url } from "../encoding";

export const TG_KEY_AAD = "sigil:telegram-key";

export interface StoredTelegramKey {
  publicKey: string;
  /** The private half under the vault key. */
  wrappedSecret: string;
}

export async function createTelegramKey(vaultKey: CryptoKey): Promise<{ stored: StoredTelegramKey; pair: BoxKeyPair }> {
  const pair = newBoxKeyPair();
  const wrappedSecret = await encryptBytes(vaultKey, pair.secretKey, TG_KEY_AAD);
  return { stored: { publicKey: encodeBoxPublicKey(pair.publicKey), wrappedSecret }, pair };
}

export async function openTelegramKey(vaultKey: CryptoKey, stored: StoredTelegramKey): Promise<BoxKeyPair> {
  const secret = await decryptBytes(vaultKey, stored.wrappedSecret, TG_KEY_AAD);
  const pair = boxKeyPairFromSecret(secret);
  if (encodeBoxPublicKey(pair.publicKey) !== stored.publicKey) throw new Error("The Telegram key does not match its public half.");
  return pair;
}

export const tgItemContext = (itemId: string) => `sigil:tg-item:${itemId}`;

export function sealItem(publicKey: string, itemId: string, payload: unknown): string {
  return sealJson(decodeBoxPublicKey(publicKey), payload, tgItemContext(itemId));
}

export function openItem<T>(pair: BoxKeyPair, itemId: string, sealed: string): T {
  return openSealedJson<T>(pair, sealed, tgItemContext(itemId));
}

// ---------------------------------------------------------------- the owner's own node

/** What the vault hands a node of the owner's own: the Telegram key, and what it needs to answer as the owner. */
export interface NodeConfig {
  v: 1;
  /** The Telegram key's private half, base64url. */
  tgSecret: string;
  tgPublic: string;
  /** The owner's Telegram settings (rules, routines, voice), as the vault keeps them. */
  settings: unknown;
  /** The vault's public key, to seal notes for the owner's log. */
  boxPublic: string;
  origin: string;
}

const nodeAad = (appId: string) => `sigil:tg-node:${appId}`;

async function nodeKey(appSecret: Uint8Array): Promise<CryptoKey> {
  return importKey(await hkdf(appSecret, "sigil:wrap:telegram"));
}

export async function sealNodeConfig(appSecret: Uint8Array, appId: string, config: NodeConfig): Promise<string> {
  return encryptJson(await nodeKey(appSecret), config, nodeAad(appId));
}

export async function openNodeConfig(appSecret: Uint8Array, appId: string, envelope: string): Promise<NodeConfig> {
  const c = await decryptJson<NodeConfig>(await nodeKey(appSecret), envelope, nodeAad(appId));
  if (!c || c.v !== 1 || typeof c.tgSecret !== "string") throw new Error("This node's Telegram settings could not be read.");
  return c;
}

/** The Telegram key's private half as a node config carries it. */
export function telegramSecretText(pair: BoxKeyPair): string {
  return toBase64Url(pair.secretKey);
}

/** The key pair a node opens items with, from its config. */
export function nodeTelegramPair(config: NodeConfig): BoxKeyPair {
  const pair = boxKeyPairFromSecret(fromBase64Url(config.tgSecret));
  if (encodeBoxPublicKey(pair.publicKey) !== config.tgPublic) throw new Error("The Telegram key in this node's settings is damaged.");
  return pair;
}

/** What a node keeps between runs (the promises it tracks, the voice and lessons it learned), under its own key: its owner's vault can open it, the server cannot. */
export interface NodeState {
  v: 1;
  settings: unknown;
  voice: unknown;
  lessons: string[];
  at: string;
}

const stateAad = (appId: string) => `sigil:tg-node-state:${appId}`;

export async function sealNodeState(appSecret: Uint8Array, appId: string, state: NodeState): Promise<string> {
  return encryptJson(await nodeKey(appSecret), state, stateAad(appId));
}

export async function openNodeState(appSecret: Uint8Array, appId: string, envelope: string): Promise<NodeState> {
  return decryptJson<NodeState>(await nodeKey(appSecret), envelope, stateAad(appId));
}
