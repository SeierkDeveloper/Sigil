// Everything the vault page does with keys and data, without any UI. All
// encryption and decryption happens here, on the device; the Api only ever
// carries ids, envelopes and hashes.

import {
  cleanGuide,
  cleanImmune,
  type GuideState,
  type ImmuneSettings,
  appBoxTag,
  buildMemory,
  buildProfileBody,
  createBoxKey,
  encryptShareNote,
  formatVaultCode,
  mergeBodies,
  openBoxKey,
  openProposal,
  openShare,
  openShareNote,
  parseVaultCode,
  PROFILE_FOLDER_NAME,
  PROFILE_TITLE,
  randomId,
  rotateFolder,
  sealShare,
  vaultFingerprint,
  type BoxKeyPair,
  type ProfileSections,
  type ProposalPayload,
  type StoredBoxKey,
  createApp as encryptApp,
  createFolder as encryptFolder,
  decryptMemory,
  encryptMemory,
  fromHex32,
  hex32,
  newRecoveryPhrase,
  newVaultKey,
  openAppMeta,
  openAppSecret,
  openFolder,
  openFolderWithRaw,
  passkeyKek,
  phraseKeys,
  readEntryLeaf,
  renameFolder as encryptFolderName,
  unwrapVaultKey,
  vaultCryptoKey,
  verifyProof,
  walletKeys,
  wrapGrants,
  wrapVaultKey,
  type AppKind,
  type AppMeta,
  type KeyslotKind,
  type Memory,
  type MemoryDraft,
  type OpenFolder,
  type ReadKind,
  type StoredFolder,
  type StoredMemory,
  AAD,
  cleanModelSettings,
  cleanRules,
  cleanThinking,
  decryptJson,
  deleteAfter,
  DEFAULT_THINKING,
  openSetting,
  type AskLinkSecret,
  type ModelSettings,
  type SelfRules,
  type ThinkingSettings,
  cleanYou,
  cleanTelegram,
  type TelegramSettings,
  emptyYou,
  type YouState,
} from "@sigil/core";
import type { Api } from "./api";
import type { CapsuleTrigger } from "@sigil/core";
import { isAiSite, type SiteRules } from "@sigil/core";
import { NO_CAPSULES, openCapsuleState, type CapsuleState, type ServerCapsules } from "./capsuleOps";
import { NO_INSTRUCTIONS, openInstructionState, type InstructionState, type ServerInstructions } from "./instructionOps";
import { openLegacyState, openTrusted, type LegacyState, type ServerLegacy, type ServerTrusted, type TrustedView } from "./legacyOps";
import { openSpaces, type AgentView, type ServerAgent, type ServerSpace, type SpaceView } from "./agentOps";
import { openOrgs, type OrgView, type ServerOrg } from "./orgOps";
import { ensureSignKey, type CertificateView, type PresenceCounts } from "./lifeOps";
import { rememberKeyslot } from "./offline";
import type { AccessRequestView } from "./protectOps";
import { openSources, type ServerSource, type SyncSourceView } from "./syncOps";
import { openPublicSelf, type PublicSelfView, type ServerPublicSelf } from "./publicOps";
import { openMeets, type MeetView, type ServerMeet } from "./meetOps";
import { openChoices, openIdentity, openRules, type IdentityChoices, type IdentityView, type ServerIdentity } from "./identityOps";
import { openDrafts, openWork, type DraftView, type ServerDraft } from "./workOps";
import { openLimits } from "./limitsOps";
import { openTelegramSettings } from "./telegramOps";
import { openActs, type ActView, type ServerAct } from "./actingOps";
import { openDisclosures, openProofRequests, type DisclosureView, type ProofRequestView, type ServerDisclosure, type ServerProofRequest } from "./discloseOps";
import type { SharedScoreView } from "./scoreOps";
import { openEmergency, type EmergencyView, type ServerEmergency } from "./emergencyOps";
import { openAgreements, type AgreementView, type ServerAgreement } from "./agreementOps";
import { openFollows, type PackRow } from "./packOps";
import { EMPTY_CHOICES } from "./identityOps";
import { openBackups, type BackupView, type ServerBackups } from "./storageOps";
import { NO_NODES, type NodesView } from "./nodeOps";
import { openCaptureKeys, type CaptureKeyView, type ServerCaptureKey } from "./captureKeyOps";
import { openSessions, type ServerSessions, type SessionsView } from "./sessionOps";
import { DEFAULT_LIMITS, DEFAULT_WORK, type FollowedPack, type SelfLimits, type WalletRules, type WorkSettings } from "@sigil/core";

// ---------------------------------------------------------------- types


/** How many memories are opened at once when the vault loads. */
const DECRYPT_BATCH = 256;
export interface Unlocked {
  raw: Uint8Array;
  key: CryptoKey;
}

export interface KeyslotView {
  id: string;
  kind: KeyslotKind;
  label: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  /** For a device: its name, encrypted under the vault key. */
  note?: string | null;
}

export interface AppView {
  id: string;
  name: string;
  kind: AppKind;
  createdAt: string;
  revokedAt: string | null;
  lastUsedAt: string | null;
  folderIds: string[];
  meta: string;
  secret: string;
  /** For the browser extension: the folders each AI site may be shown. A site left out may be shown every folder the key holds. */
  sites: SiteRules;
  /** May suggest memories to the inbox. Off unless the owner turns it on. */
  canPropose: boolean;
  /** May answer as the AI self (the ask_self tool, and links it serves). */
  canAskSelf: boolean;
  /** May act within the thresholds under Limits (check_action, report_action, negotiate). */
  canAct: boolean;
  /** Folders it may write: only agents have any. */
  writeIds: string[];
}

export interface AskLinkView {
  id: string;
  publicKey: string;
  /** The link's private key, rules and label, opened on this device. Null if it would not open. */
  secret: AskLinkSecret | null;
  label: string;
  /** The app that answers it, or null when this vault answers it while open. */
  appId: string | null;
  expiresAt: string;
  maxUses: number;
  perHour: number;
  uses: number;
  answered: number;
  lastAskedAt: string | null;
  online: boolean;
  createdAt: string;
  revokedAt: string | null;
}

export interface ProposalView {
  id: string;
  appId: string;
  createdAt: string;
  /** Null when the sealed box did not open with this vault's key. */
  payload: ProposalPayload | null;
}

export interface OutgoingShareView {
  id: string;
  folderId: string;
  label: string;
  /** The recipient's public key, from the owner's own encrypted note. */
  recipient: string;
  /** False if the server holds another key for this share than the owner entered. */
  verified: boolean;
  /** The name the owner signed the share with. */
  from: string;
  createdAt: string;
  acceptedAt: string | null;
}

export interface IncomingShareView {
  id: string;
  folderId: string;
  /** The shared folder, opened with the key sealed to this vault. Null if it would not open. */
  folder: OpenFolder | null;
  from: string;
  createdAt: string;
  acceptedAt: string | null;
  memories: Memory[];
}

export interface VaultData {
  folders: OpenFolder[];
  /** At a fast unlock, memories still `pending` carry only their first lines until `opening` is gone. */
  memories: Memory[];
  /** Set while a fast unlock is still bringing in bodies: how many are left of how many. */
  opening?: { left: number; total: number };
  apps: AppView[];
  keyslots: KeyslotView[];
  usage: { memories: number; bytes: number };
  /** Items that did not decrypt. Should always be zero; shown if not. */
  unreadable: number;
  /** The vault's own X25519 key pair, unwrapped on this device. */
  box: BoxKeyPair | null;
  boxPublic: string | null;
  proposals: ProposalView[];
  shares: { outgoing: OutgoingShareView[]; incoming: IncomingShareView[] };
  /** The owner's own model and key, opened on this device. Never readable on the server. */
  model: ModelSettings | null;
  /** The AI self's rules. Null until the owner saves them. */
  self: SelfRules | null;
  thinking: ThinkingSettings;
  /** The getting-started guide: null for a vault made before it existed, or when it could not be opened. */
  guide: GuideState | null;
  /** How strictly memories from outside are checked for hidden instructions. */
  immune: ImmuneSettings;
  askLinks: AskLinkView[];
  /** When the vault's first folder was made: the vault's age, for the first weekly brief. */
  createdAt: string | null;
  /** The owner's legacy plan, opened on this device. */
  legacy: LegacyState;
  /** Plans of other vaults that name this one as a trusted person. */
  trusted: TrustedView[];
  /** Time capsules: the ones this vault sealed, the ones that are for it, and the ones it was asked to confirm. */
  capsules: CapsuleState;
  /** Last instructions: the set this vault signed, and what other vaults passed on to it once their set was carried out. */
  instructions: InstructionState;
  agents: AgentView[];
  spaces: SpaceView[];
  /** Organisations this vault is in or was invited to: their shape and the keys sealed to it. Titles and memories are read one folder at a time. */
  orgs: OrgView[];
  /** The vault's signing key for presence statements. */
  signKey: string | null;
  presence: PresenceCounts;
  certificates: CertificateView[];
  /** Requests to read a protected folder, waiting for the owner or answered. */
  access: AccessRequestView[];
  /** Live sync sources, opened on this device. */
  sync: SyncSourceView[];
  /** The public AI self, with its key and rules opened on this device. */
  publicSelf: PublicSelfView | null;
  /** Conversations between this vault's AI self and others. */
  meets: MeetView[];
  /** The AI self's identity: its self key's address and its signed statement. */
  identity: IdentityView | null;
  /** What the owner chose to say about the self, kept encrypted. */
  identityChoices: IdentityChoices;
  /** The draft rules of the self wallet, kept encrypted. */
  walletRules: WalletRules | null;
  /** What the AI self may do on its own, kept encrypted. */
  limits: SelfLimits;
  /** What the AI self holds for approval, and how it learns. */
  work: WorkSettings;
  /** The approval queue. */
  drafts: DraftView[];
  /** Steps with mail, invites and offers: taken alone, waiting for the owner, or refused. */
  acts: ActView[];
  /** Proofs of a fact, opened on this device. */
  disclosures: DisclosureView[];
  /** Questions apps asked, to be answered with a proof, opened on this device. */
  proofRequests: ProofRequestView[];
  /** Privacy scores this vault shared, as the site keeps them. */
  sharedScores: SharedScoreView[];
  /** The emergency card and who opened it. */
  emergency: EmergencyView;
  /** Agreements with other vaults, opened on this device. */
  agreements: AgreementView[];
  /** The holder tier: the linked wallet, its tier and today's included answers. */
  holder: HolderView | null;
  /** A model of you: lessons, choices and the ranker trained on them, opened on this device. */
  you: YouState;
  /** Knowledge packs this vault publishes. */
  packs: PackRow[];
  /** Knowledge packs this vault follows. */
  follows: FollowedPack[];
  /** Where the vault's bundles go, and each backup made. */
  backups: BackupView;
  /** Where the vault lives: this node, the nodes it came from or went to, moves under way. */
  nodes: NodesView;
  /** Capture keys for phones, watches and shortcuts. */
  captureKeys: CaptureKeyView[];
  /** Sessions with the public AI self: the offer and the bookings. */
  sessions: SessionsView;
  /** Whether the owner turned voice on for the test chat (kept encrypted). */
  voiceOn: boolean;
  /** What the self does in Telegram: drafts, rules for answering alone, promises, routines (kept encrypted). */
  telegram: TelegramSettings;
}

export interface LogEntryView {
  id: string;
  appId: string;
  kind: ReadKind;
  memoryId: string | null;
  count: number;
  at: string;
  salt: string;
  leaf: string;
  hour: number;
  sealed: boolean;
  /** For an answer of the AI self: the question and answer, sealed to this vault's key. */
  note?: string;
  /** For an entry that came with the vault from another node: where it was sealed, with its proof, or that it was not sealed there yet. */
  carried?: { origin: string; periodSeconds: number; root: string; index: number; proof: string[] } | { origin: string; unsealed: true };
}

export interface LogData {
  periodSeconds: number;
  mode: "local" | "anchored";
  entries: LogEntryView[];
}

/** The holder tier as the server reports it (see server/holders.ts). */
export interface HolderView {
  linked: boolean;
  address: string | null;
  balance: number;
  tier: "bearer" | "keeper" | "warden" | null;
  /** The partner whose token gives the tier, when it is not the wallet's own balance. */
  partner?: string | null;
  answersPerDay: number;
  answersUsedToday: number;
  includedOn: boolean;
  checkedAt: string | null;
  anchors: { day: string; root: string; leaves: number; tx: string | null }[];
  pass: { byWallet: boolean; checks: number; lastCheckAt: string | null; createdAt: string } | null;
}

export interface ServerVault {
  folders: (StoredFolder & { createdAt: string; protected?: boolean })[];
  memories: (StoredMemory & { updatedAt: string })[];
  apps: {
    id: string;
    meta: string;
    secret: string;
    createdAt: string;
    revokedAt: string | null;
    lastUsedAt: string | null;
    grants: { folderId: string; mode?: "read" | "write" }[];
    sites?: unknown;
    canPropose?: boolean;
    canAskSelf?: boolean;
    canAct?: boolean;
  }[];
  settings?: Record<string, string>;
  askLinks?: {
    id: string;
    publicKey: string;
    ownerBox: string;
    appId: string | null;
    expiresAt: string;
    maxUses: number;
    perHour: number;
    uses: number;
    answered: number;
    lastAskedAt: string | null;
    online: boolean;
    createdAt: string;
    revokedAt: string | null;
  }[];
  keyslots: KeyslotView[];
  usage: { memories: number; bytes: number };
  legacy?: ServerLegacy;
  trusted?: ServerTrusted[];
  capsules?: ServerCapsules;
  instructions?: ServerInstructions;
  agents?: ServerAgent[];
  spaces?: ServerSpace[];
  orgs?: ServerOrg[];
  signKey?: string | null;
  presence?: PresenceCounts;
  certificates?: CertificateView[];
  access?: AccessRequestView[];
  sync?: ServerSource[];
  publicSelf?: ServerPublicSelf | null;
  meets?: ServerMeet[];
  identity?: ServerIdentity | null;
  drafts?: ServerDraft[];
  acts?: ServerAct[];
  disclosures?: ServerDisclosure[];
  proofRequests?: ServerProofRequest[];
  sharedScores?: SharedScoreView[];
  holder?: HolderView;
  emergency?: ServerEmergency;
  agreements?: ServerAgreement[];
  packs?: PackRow[];
  captureKeys?: ServerCaptureKey[];
  backups?: ServerBackups;
  nodes?: NodesView;
  sessions?: ServerSessions;
  box?: StoredBoxKey | null;
  proposals?: { id: string; appId: string; sealed: string; createdAt: string }[];
  shares?: {
    outgoing: { id: string; folderId: string; recipientKey: string; note: string; createdAt: string; acceptedAt: string | null }[];
    incoming: { id: string; folderId: string; sealedKey: string; folderMeta: string; createdAt: string; acceptedAt: string | null; memories: StoredMemory[] }[];
  };
}

export const DEFAULT_FOLDER = "Notes";

export async function unlockedFrom(raw: Uint8Array): Promise<Unlocked> {
  return { raw, key: await vaultCryptoKey(raw) };
}

// ---------------------------------------------------------------- creating a vault

export interface NewVault {
  vault: Unlocked;
  phrase: string;
}

async function vaultInit(kek: Uint8Array, kind: KeyslotKind) {
  const raw = newVaultKey();
  const vault = await unlockedFrom(raw);
  const phrase = newRecoveryPhrase();
  const pk = await phraseKeys(phrase);
  const { stored: folder } = await encryptFolder(vault.key, DEFAULT_FOLDER);
  const { stored: box } = await createBoxKey(vault.key);
  return {
    vault,
    phrase,
    body: {
      wrappedKey: await wrapVaultKey(kek, raw, kind),
      recovery: { lookupId: pk.lookupId, authToken: pk.authToken, wrappedKey: await wrapVaultKey(pk.kek, raw, "phrase") },
      folder,
      box,
    },
  };
}

export class WalletSignatureUnstable extends Error {
  constructor() {
    super("This wallet gives a different signature each time, so it cannot hold a vault key. Use a passkey or another wallet.");
    this.name = "WalletSignatureUnstable";
  }
}

/** Two signatures of the same message must match, or the wallet could never open the vault again. */
export function assertStableSignature(first: string, second: string): void {
  if (first.toLowerCase() !== second.toLowerCase()) throw new WalletSignatureUnstable();
}

export async function signUpWithWallet(api: Api, address: string, signature: string): Promise<NewVault> {
  const wk = await walletKeys(address, signature);
  const init = await vaultInit(wk.kek, "wallet");
  await api.post("auth/wallet/register", { address, authToken: wk.authToken, ...init.body });
  rememberKeyslot({ kind: "wallet", wrappedKey: init.body.wrappedKey, address });
  return { vault: init.vault, phrase: init.phrase };
}

export async function signInWithWallet(api: Api, address: string, signature: string): Promise<Unlocked> {
  const wk = await walletKeys(address, signature);
  const r = await api.post<{ keyslot: { wrappedKey: string } }>("auth/wallet/login", { address, authToken: wk.authToken });
  rememberKeyslot({ kind: "wallet", wrappedKey: r.keyslot.wrappedKey, address });
  return unlockedFrom(await unwrapVaultKey(wk.kek, r.keyslot.wrappedKey, "wallet"));
}

export async function signInWithPhrase(api: Api, phrase: string): Promise<Unlocked> {
  const pk = await phraseKeys(phrase);
  const r = await api.post<{ keyslot: { wrappedKey: string } }>("auth/phrase/login", { lookupId: pk.lookupId, authToken: pk.authToken });
  rememberKeyslot({ kind: "phrase", wrappedKey: r.keyslot.wrappedKey });
  return unlockedFrom(await unwrapVaultKey(pk.kek, r.keyslot.wrappedKey, "phrase"));
}

// ---------------------------------------------------------------- passkeys

/** The browser side of WebAuthn, injected so this module stays testable. */
export interface PasskeyDriver {
  create(options: unknown): Promise<{ response: Record<string, unknown>; credentialId: string; prf: Uint8Array | null }>;
  /** Asks the passkey for its PRF output. With a credential id it targets that passkey only. */
  get(options: unknown): Promise<{ response: Record<string, unknown>; prf: Uint8Array | null }>;
  prf(credentialId: string): Promise<Uint8Array | null>;
}

export class PasskeyPrfUnsupported extends Error {
  constructor() {
    super(
      "This passkey cannot create an encryption key (it does not support the PRF extension). Use a passkey from a recent browser or phone, or sign in with a wallet.",
    );
    this.name = "PasskeyPrfUnsupported";
  }
}

export async function signUpWithPasskey(api: Api, driver: PasskeyDriver): Promise<NewVault> {
  const { options, challengeId } = await api.post<{ options: unknown; challengeId: string }>("auth/passkey/register/options");
  const created = await driver.create(options);
  const prf = created.prf ?? (await driver.prf(created.credentialId));
  if (!prf) throw new PasskeyPrfUnsupported();
  const init = await vaultInit(await passkeyKek(prf), "passkey");
  await api.post("auth/passkey/register", { challengeId, response: created.response, ...init.body });
  rememberKeyslot({ kind: "passkey", wrappedKey: init.body.wrappedKey });
  return { vault: init.vault, phrase: init.phrase };
}

export async function signInWithPasskey(api: Api, driver: PasskeyDriver): Promise<Unlocked> {
  const { options, challengeId } = await api.post<{ options: unknown; challengeId: string }>("auth/passkey/login/options");
  const got = await driver.get(options);
  if (!got.prf) throw new PasskeyPrfUnsupported();
  const r = await api.post<{ keyslot: { wrappedKey: string } }>("auth/passkey/login", { challengeId, response: got.response });
  rememberKeyslot({ kind: "passkey", wrappedKey: r.keyslot.wrappedKey });
  return unlockedFrom(await unwrapVaultKey(await passkeyKek(got.prf), r.keyslot.wrappedKey, "passkey"));
}

// ---------------------------------------------------------------- more ways in

export async function addPasskey(api: Api, vault: Unlocked, driver: PasskeyDriver): Promise<KeyslotView[]> {
  const { options, challengeId } = await api.post<{ options: unknown; challengeId: string }>("keyslots/passkey/options");
  const created = await driver.create(options);
  const prf = created.prf ?? (await driver.prf(created.credentialId));
  if (!prf) throw new PasskeyPrfUnsupported();
  const wrappedKey = await wrapVaultKey(await passkeyKek(prf), vault.raw, "passkey");
  const r = await api.post<{ keyslots: KeyslotView[] }>("keyslots/passkey", { challengeId, response: created.response, wrappedKey });
  return r.keyslots;
}

export async function addWallet(api: Api, vault: Unlocked, address: string, signature: string): Promise<KeyslotView[]> {
  const wk = await walletKeys(address, signature);
  const wrappedKey = await wrapVaultKey(wk.kek, vault.raw, "wallet");
  const r = await api.post<{ keyslots: KeyslotView[] }>("keyslots/wallet", { address, authToken: wk.authToken, wrappedKey });
  return r.keyslots;
}

/** Makes a new recovery phrase. The old phrase stops working. */
export async function replaceRecoveryPhrase(api: Api, vault: Unlocked): Promise<string> {
  const phrase = newRecoveryPhrase();
  const pk = await phraseKeys(phrase);
  await api.post("keyslots/phrase", { lookupId: pk.lookupId, authToken: pk.authToken, wrappedKey: await wrapVaultKey(pk.kek, vault.raw, "phrase") });
  return phrase;
}

export async function removeKeyslot(api: Api, id: string): Promise<KeyslotView[]> {
  return (await api.del<{ keyslots: KeyslotView[] }>(`keyslots/${id}`)).keyslots;
}

// ---------------------------------------------------------------- loading

export async function loadVault(api: Api, vault: Unlocked, opts: { onRaw?: (raw: ServerVault) => void } = {}): Promise<VaultData> {
  const data = await api.get<ServerVault>("vault");
  opts.onRaw?.(data);
  return decodeVault(data, vault, api);
}

/**
 * Opens what the server sent, on this device. Without an api (the copy kept on
 * this device for offline reading) nothing is sent back: a vault from before
 * box keys or signing keys existed simply stays without them until it is next opened online.
 */
export async function decodeVault(data: ServerVault, vault: Unlocked, api: Api | null, opened?: { memories: Memory[]; unreadable: number; opening: VaultData["opening"] }): Promise<VaultData> {
  let unreadable = opened?.unreadable ?? 0;
  const folders: OpenFolder[] = [];
  for (const f of data.folders) {
    try {
      const open = await openFolder(vault.key, f);
      // The server's flag and the encrypted meta should agree; if either says protected, it is treated as protected.
      folders.push(f.protected && !open.protect ? { ...open, protect: "other" } : open);
    } catch {
      unreadable++;
    }
  }
  const byId = new Map(folders.map((f) => [f.id, f]));
  // Decrypted in batches that run side by side: one memory after another would wait on each in turn.
  // A fast unlock opens the memories itself, from their heads (fastUnlock.ts).
  const memories: Memory[] = opened ? opened.memories : [];
  for (let i = 0; opened ? false : i < data.memories.length; i += DECRYPT_BATCH) {
    const opened = await Promise.all(
      data.memories.slice(i, i + DECRYPT_BATCH).map(async (m) => {
        const folder = byId.get(m.folderId);
        try {
          if (!folder) throw new Error("missing folder");
          return await decryptMemory(folder, m);
        } catch {
          return null;
        }
      }),
    );
    for (const m of opened) {
      if (m) memories.push(m);
      else unreadable++;
    }
  }
  memories.sort((a, b) => (a.editedAt < b.editedAt ? 1 : a.editedAt > b.editedAt ? -1 : 0));
  const apps: AppView[] = [];
  for (const a of data.apps) {
    let meta: AppMeta = { name: "Unreadable app", kind: "other" };
    try {
      meta = await openAppMeta(vault.key, a);
    } catch {
      unreadable++;
    }
    apps.push({
      id: a.id,
      name: meta.name,
      kind: meta.kind,
      createdAt: a.createdAt,
      revokedAt: a.revokedAt,
      lastUsedAt: a.lastUsedAt,
      folderIds: a.grants.map((g) => g.folderId),
      writeIds: a.grants.filter((g) => g.mode === "write").map((g) => g.folderId),
      meta: a.meta,
      secret: a.secret,
      sites: cleanSiteRules(a.sites),
      canPropose: a.canPropose === true,
      canAskSelf: a.canAskSelf === true,
      canAct: a.canAct === true,
    });
  }

  // Settings: each one opened with the vault key on this device.
  const settings = data.settings ?? {};
  const open = async <T,>(name: "model" | "self" | "thinking"): Promise<T | null> => {
    if (!settings[name]) return null;
    try {
      return await openSetting<T>(vault.key, name, settings[name]);
    } catch {
      unreadable++;
      return null;
    }
  };
  const model = cleanModelSettings(await open("model"));
  const selfRaw = await open<unknown>("self");
  const self = selfRaw ? cleanRules(selfRaw) : null;
  const thinking = cleanThinking(await open("thinking"));

  const askLinks: AskLinkView[] = [];
  for (const l of data.askLinks ?? []) {
    let secret: AskLinkSecret | null = null;
    try {
      secret = await decryptJson<AskLinkSecret>(vault.key, l.ownerBox, AAD.askLinkOwner(l.id));
    } catch {
      unreadable++;
    }
    const { ownerBox: _box, ...rest } = l;
    askLinks.push({ ...rest, secret, label: secret?.label ?? "Unreadable link" });
  }

  // The vault's box key: made now for a vault from before box keys existed.
  let box: BoxKeyPair | null = null;
  let boxPublic: string | null = data.box?.publicKey ?? null;
  if (data.box) {
    try {
      box = await openBoxKey(vault.key, data.box);
    } catch {
      unreadable++;
    }
  } else if (api) {
    const made = await createBoxKey(vault.key);
    try {
      await api.post("vault/box-key", made.stored);
      box = made.pair;
      boxPublic = made.stored.publicKey;
    } catch {
      // Another device may have made it at the same moment; it is picked up on the next load.
    }
  }

  const proposals: ProposalView[] = (data.proposals ?? []).map((p) => {
    let payload: ProposalPayload | null = null;
    try {
      if (box) payload = openProposal(box, p);
    } catch {
      payload = null;
    }
    return { id: p.id, appId: p.appId, createdAt: p.createdAt, payload };
  });

  const outgoing: OutgoingShareView[] = [];
  for (const s of data.shares?.outgoing ?? []) {
    try {
      const note = await openShareNote(vault.key, s.id, s.note);
      outgoing.push({
        id: s.id,
        folderId: s.folderId,
        label: note.label,
        recipient: note.recipient,
        from: note.from ?? "",
        verified: note.recipient === s.recipientKey,
        createdAt: s.createdAt,
        acceptedAt: s.acceptedAt,
      });
    } catch {
      unreadable++;
    }
  }

  const incoming: IncomingShareView[] = [];
  for (const s of data.shares?.incoming ?? []) {
    let folder: OpenFolder | null = null;
    let from = "";
    const shared: Memory[] = [];
    try {
      if (!box) throw new Error("no box key");
      const opened = openShare(box, s);
      from = opened.from;
      folder = await openFolderWithRaw({ id: s.folderId, meta: s.folderMeta }, opened.raw);
      for (const m of s.memories) shared.push(await decryptMemory(folder, m));
    } catch {
      folder = null;
    }
    shared.sort((a, b) => (a.editedAt < b.editedAt ? 1 : a.editedAt > b.editedAt ? -1 : 0));
    incoming.push({ id: s.id, folderId: s.folderId, folder, from, createdAt: s.createdAt, acceptedAt: s.acceptedAt, memories: shared });
  }

  const legacy = await openLegacyState(vault, data.legacy ?? { lastActiveAt: null, plan: null });
  if (legacy.unreadable) unreadable++;
  const trusted = await openTrusted(vault, box, data.trusted ?? []);
  const capsules = await openCapsuleState(vault, box, data.capsules ?? NO_CAPSULES);
  unreadable += capsules.unreadable;
  const instructions = await openInstructionState(vault, data.instructions ?? NO_INSTRUCTIONS);
  unreadable += instructions.unreadable;
  const { spaces, unreadable: badSpaces } = await openSpaces(box, data.spaces ?? []);
  unreadable += badSpaces;
  const { orgs, unreadable: badOrgs } = await openOrgs(box, data.orgs ?? []);
  unreadable += badOrgs;
  const signKey = api ? await ensureSignKey(api, vault, data.signKey ?? null) : (data.signKey ?? null);
  const synced = await openSources(vault, apps, data.sync ?? []);
  unreadable += synced.unreadable;
  const pub = await openPublicSelf(vault, data.publicSelf);
  unreadable += pub.unreadable;
  const met = await openMeets(vault, box, data.meets ?? []);
  unreadable += met.unreadable;
  const later = async <T,>(fn: () => Promise<T>, fallback: T): Promise<T> => {
    try {
      return await fn();
    } catch {
      unreadable++;
      return fallback;
    }
  };
  const identityChoices = await later(() => openChoices(vault, settings.identity), EMPTY_CHOICES);
  const walletRules = await later(() => openRules(vault, settings.wallet), null);
  const limits = await later(() => openLimits(vault, settings.limits), DEFAULT_LIMITS);
  const work = await later(() => openWork(vault, settings.work), DEFAULT_WORK);
  const follows = await later(() => openFollows(vault, settings.packs), []);
  const drafted = await openDrafts(vault, data.drafts ?? []);
  unreadable += drafted.unreadable;
  const acted = openActs(box, data.acts ?? []);
  unreadable += acted.unreadable;
  const disclosed = await openDisclosures(vault, data.disclosures ?? []);
  unreadable += disclosed.unreadable;
  const asked = await openProofRequests(vault, data.proofRequests ?? [], apps);
  unreadable += asked.unreadable;
  const em = await openEmergency(vault, data.emergency);
  unreadable += em.unreadable;
  const agreed = await openAgreements(vault, box, data.agreements ?? []);
  unreadable += agreed.unreadable;
  const backed = await openBackups(vault, box, settings.backup, data.backups);
  unreadable += backed.unreadable;
  const captured = await openCaptureKeys(vault, data.captureKeys ?? []);
  unreadable += captured.unreadable;
  const booked = openSessions(pub.self, box, data.sessions);
  unreadable += booked.unreadable;
  const voice = await later(async () => (settings.voice ? (await openSetting<{ on?: boolean }>(vault.key, "voice", settings.voice)).on === true : false), false);
  const guide = await later(async () => (settings.guide ? cleanGuide(await openSetting<unknown>(vault.key, "guide", settings.guide)) : null), null);
  const immune = await later(async () => cleanImmune(settings.immune ? await openSetting<unknown>(vault.key, "immune", settings.immune) : null), cleanImmune(null));
  const you = await later(async () => cleanYou(settings.you ? await openSetting<unknown>(vault.key, "you", settings.you) : null), emptyYou());
  const telegram = await later(() => openTelegramSettings(vault, settings.telegram), cleanTelegram({}));

  return {
    access: data.access ?? [],
    sync: synced.sources,
    publicSelf: pub.self,
    meets: met.meets,
    identity: openIdentity(data.identity),
    identityChoices,
    walletRules,
    limits,
    work,
    drafts: drafted.drafts,
    acts: acted.acts,
    disclosures: disclosed.disclosures,
    proofRequests: asked.requests,
    sharedScores: data.sharedScores ?? [],
    emergency: em.emergency,
    agreements: agreed.agreements,
    holder: data.holder ?? null,
    you,
    packs: data.packs ?? [],
    follows,
    backups: backed.backups,
    nodes: data.nodes ?? NO_NODES,
    captureKeys: captured.keys,
    sessions: booked.sessions,
    voiceOn: voice,
    telegram,
    legacy,
    trusted,
    capsules,
    instructions,
    agents: (data.agents ?? []).map((a) => ({ appId: a.appId, homeFolderId: a.homeFolderId, rules: a.rules, publicKey: a.publicKey, createdAt: a.createdAt })),
    spaces,
    orgs,
    signKey,
    presence: data.presence ?? { total: 0, sealed: 0, firstHour: null, lastHour: null },
    certificates: data.certificates ?? [],
    folders,
    memories,
    ...(opened?.opening ? { opening: opened.opening } : {}),
    apps,
    keyslots: data.keyslots,
    usage: data.usage,
    unreadable,
    box,
    boxPublic,
    proposals,
    shares: { outgoing, incoming },
    model,
    self,
    thinking,
    guide,
    immune,
    askLinks,
    createdAt: data.folders.reduce<string | null>((min, f) => (!min || f.createdAt < min ? f.createdAt : min), null),
  };
}

// ---------------------------------------------------------------- folders

export async function addFolder(api: Api, vault: Unlocked, name: string, kind?: "profile"): Promise<OpenFolder> {
  const { stored, folder } = await encryptFolder(vault.key, name, undefined, kind);
  await api.post("folders", stored);
  return folder;
}

export async function renameFolder(api: Api, folder: OpenFolder, name: string): Promise<OpenFolder> {
  const meta = await encryptFolderName(folder, name);
  await api.patch(`folders/${folder.id}`, { meta });
  return { ...folder, name: name.trim().slice(0, 120) || "Untitled" };
}

export async function removeFolder(api: Api, folderId: string): Promise<void> {
  await api.del(`folders/${folderId}`);
}

export async function findOrCreateFolder(api: Api, vault: Unlocked, folders: OpenFolder[], name: string): Promise<{ folder: OpenFolder; created: boolean }> {
  const existing = folders.find((f) => f.name.toLowerCase() === name.toLowerCase());
  if (existing) return { folder: existing, created: false };
  return { folder: await addFolder(api, vault, name), created: true };
}

// ---------------------------------------------------------------- memories

/**
 * Encrypts a memory for saving. A memory with an expiry also carries, in the
 * clear, the time the server deletes it for real: the expiry plus the grace
 * period. That time is all the server learns; the expiry itself stays encrypted.
 */
export async function storedForSave(folder: OpenFolder, memory: Memory, graceDays = DEFAULT_THINKING.graceDays): Promise<StoredMemory & { deleteAfter: string | null }> {
  return { ...(await encryptMemory(folder, memory)), deleteAfter: deleteAfter(memory.expiresAt, graceDays) };
}

export async function saveMemory(api: Api, folder: OpenFolder, memory: Memory, graceDays?: number): Promise<Memory> {
  await api.put("memories", { memories: [await storedForSave(folder, memory, graceDays)] });
  return memory;
}

export async function createMemory(api: Api, folder: OpenFolder, draft: MemoryDraft, graceDays?: number): Promise<Memory> {
  return saveMemory(api, folder, buildMemory(draft, folder.id), graceDays);
}

export async function updateMemory(
  api: Api,
  folders: OpenFolder[],
  memory: Memory,
  changes: Partial<Pick<Memory, "title" | "body" | "tags" | "folderId">> & { expiresAt?: string | null },
  graceDays?: number,
): Promise<Memory> {
  const next = buildMemory(
    {
      title: changes.title ?? memory.title,
      body: changes.body ?? memory.body,
      tags: changes.tags ?? memory.tags,
      source: memory.source,
      createdAt: memory.createdAt,
      editedAt: new Date().toISOString(),
      expiresAt: changes.expiresAt === undefined ? memory.expiresAt : changes.expiresAt,
      image: memory.image ?? null,
    },
    changes.folderId ?? memory.folderId,
    memory.id,
  );
  const folder = folders.find((f) => f.id === next.folderId);
  if (!folder) throw new Error("That folder no longer exists.");
  // An approval by the immune system's review stays while the text it approved stays.
  if (memory.cleared && next.body === memory.body) next.cleared = memory.cleared;
  // Moving to another folder re-encrypts the memory under that folder's key.
  return saveMemory(api, folder, next, graceDays);
}

export async function deleteMemories(api: Api, ids: string[]): Promise<number> {
  let deleted = 0;
  for (let i = 0; i < ids.length; i += 5000) {
    deleted += (await api.post<{ deleted: number }>("memories/delete", { ids: ids.slice(i, i + 5000) })).deleted;
  }
  return deleted;
}

const BATCH_COUNT = 200;
const BATCH_BYTES = 8 * 1024 * 1024;

/** Encrypts and uploads drafts in batches. Calls onProgress after each batch. */
export async function importDrafts(
  api: Api,
  folder: OpenFolder,
  drafts: MemoryDraft[],
  onProgress?: (done: number, total: number) => void,
): Promise<Memory[]> {
  const saved: Memory[] = [];
  let batch: StoredMemory[] = [];
  let pending: Memory[] = [];
  let bytes = 0;
  const flush = async () => {
    if (batch.length === 0) return;
    await api.put("memories", { memories: batch });
    saved.push(...pending);
    onProgress?.(saved.length, drafts.length);
    batch = [];
    pending = [];
    bytes = 0;
  };
  for (const draft of drafts) {
    const memory = buildMemory(draft, folder.id);
    const stored = await encryptMemory(folder, memory);
    const size = stored.head.length + (stored.body?.length ?? 0);
    if (batch.length >= BATCH_COUNT || (batch.length > 0 && bytes + size > BATCH_BYTES)) await flush();
    batch.push(stored);
    pending.push(memory);
    bytes += size;
  }
  await flush();
  return saved;
}

// ---------------------------------------------------------------- connected apps

export async function connectApp(
  api: Api,
  vault: Unlocked,
  meta: AppMeta,
  folders: OpenFolder[],
  opts: { canPropose?: boolean; boxPublic?: string | null } = {},
): Promise<{ appKey: string; appId: string }> {
  const app = await encryptApp(vault.key, meta, folders);
  await api.post("apps", app.stored);
  if (opts.canPropose) {
    if (!opts.boxPublic) throw new Error("This vault has no public key yet. Reload the vault and try again.");
    const secret = await openAppSecret(vault.key, app.stored);
    await api.put(`apps/${app.stored.id}/inbox`, { enabled: true, tag: await appBoxTag(secret, opts.boxPublic) });
  }
  return { appKey: app.appKey, appId: app.stored.id };
}

/**
 * Lets an app suggest memories, or stops it. Turning it on tags the vault public
 * key with the app's own secret, so the app can tell the key really is this vault's.
 */
export async function setAppSuggestions(api: Api, vault: Unlocked, app: Pick<AppView, "id" | "secret">, boxPublic: string | null, enabled: boolean): Promise<void> {
  if (!enabled) {
    await api.put(`apps/${app.id}/inbox`, { enabled: false });
    return;
  }
  if (!boxPublic) throw new Error("This vault has no public key yet. Reload the vault and try again.");
  const secret = await openAppSecret(vault.key, app);
  await api.put(`apps/${app.id}/inbox`, { enabled: true, tag: await appBoxTag(secret, boxPublic) });
}

export async function setAppFolders(api: Api, vault: Unlocked, app: Pick<AppView, "id" | "secret">, folders: OpenFolder[]): Promise<void> {
  const secret = await openAppSecret(vault.key, app);
  await api.put(`apps/${app.id}/grants`, { grants: await wrapGrants(app.id, secret, folders) });
}

function cleanSiteRules(value: unknown): SiteRules {
  const out: SiteRules = {};
  if (!value || typeof value !== "object") return out;
  for (const [site, ids] of Object.entries(value as Record<string, unknown>)) if (isAiSite(site) && Array.isArray(ids)) out[site] = ids.filter((x): x is string => typeof x === "string");
  return out;
}

/**
 * One memory across AI sites: which folders the browser extension may show
 * each AI. The key is given every folder any site may see (and keeps the ones
 * it had), then the rule per site is stored with it.
 */
export async function setAppSites(api: Api, vault: Unlocked, app: Pick<AppView, "id" | "secret" | "folderIds">, folders: OpenFolder[], rules: SiteRules): Promise<{ folderIds: string[]; sites: SiteRules }> {
  const wanted = new Set<string>(app.folderIds);
  for (const ids of Object.values(rules)) for (const id of ids ?? []) wanted.add(id);
  const granted = folders.filter((f) => wanted.has(f.id));
  const clean: SiteRules = {};
  for (const [site, ids] of Object.entries(rules)) if (isAiSite(site) && ids) clean[site] = ids.filter((id) => granted.some((f) => f.id === id));
  if (granted.some((f) => !app.folderIds.includes(f.id))) await setAppFolders(api, vault, app, granted);
  await api.put(`apps/${app.id}/sites`, { sites: clean });
  return { folderIds: granted.map((f) => f.id), sites: clean };
}

export async function revokeApp(api: Api, appId: string): Promise<void> {
  await api.post(`apps/${appId}/revoke`);
}

export async function removeApp(api: Api, appId: string): Promise<void> {
  await api.del(`apps/${appId}`);
}

// ---------------------------------------------------------------- the inbox

export interface ProposalEdits {
  title: string;
  body: string;
  tags: string[];
}

function proposalSource(app: Pick<AppView, "name"> | undefined, payload: ProposalPayload): Memory["source"] {
  if (payload.source?.ref) return payload.source;
  if (payload.via === "capture") return payload.url ? { kind: "capture", ref: payload.url } : { kind: "capture" };
  if (payload.via === "extension" && payload.url) return { kind: "web", ref: payload.url };
  return { kind: "app", ref: app?.name ?? "an app" };
}

/** Approves a suggestion as a new memory, encrypted on this device into the chosen folder. */
export async function approveProposal(api: Api, folder: OpenFolder, proposal: ProposalView, edits: ProposalEdits, app?: Pick<AppView, "name">): Promise<Memory> {
  if (!proposal.payload) throw new Error("This suggestion could not be opened with your vault key.");
  const memory = buildMemory({ title: edits.title, body: edits.body, tags: edits.tags, source: proposalSource(app, proposal.payload), image: proposal.payload.image ?? null }, folder.id);
  await api.post(`proposals/${proposal.id}/approve`, { memory: await encryptMemory(folder, memory) });
  return memory;
}

/** Merges a suggestion into an existing memory: its text is added under a dated line, its tags joined. */
export async function mergeProposal(api: Api, folders: OpenFolder[], proposal: ProposalView, edits: ProposalEdits, into: Memory, graceDays?: number): Promise<Memory> {
  const folder = folders.find((f) => f.id === into.folderId);
  if (!folder) throw new Error("That memory's folder no longer exists.");
  const merged = buildMemory(
    {
      title: into.title,
      body: mergeBodies(into.body, edits.body),
      tags: [...into.tags, ...edits.tags],
      source: into.source,
      createdAt: into.createdAt,
      editedAt: new Date().toISOString(),
      expiresAt: into.expiresAt,
      image: into.image ?? proposal.payload?.image ?? null,
    },
    into.folderId,
    into.id,
  );
  await api.post(`proposals/${proposal.id}/approve`, { memory: await storedForSave(folder, merged, graceDays) });
  return merged;
}

/** The memory a synced suggestion changes: the one imported from the same note. */
export function syncedTarget(data: Pick<VaultData, "memories">, proposal: ProposalView): Memory | null {
  const src = proposal.payload?.source;
  if (!src?.ref) return null;
  return data.memories.find((m) => m.source.kind === src.kind && m.source.ref === src.ref) ?? null;
}

/** Applies a change from a synced note: the memory's title, text and tags become the suggested ones; its source and dates stay. */
export async function updateFromProposal(api: Api, folders: OpenFolder[], proposal: ProposalView, edits: ProposalEdits, into: Memory, graceDays?: number): Promise<Memory> {
  const folder = folders.find((f) => f.id === into.folderId);
  if (!folder) throw new Error("That memory's folder no longer exists.");
  const next = buildMemory(
    { title: edits.title, body: edits.body, tags: edits.tags, source: into.source, createdAt: into.createdAt, editedAt: new Date().toISOString(), expiresAt: into.expiresAt },
    into.folderId,
    into.id,
  );
  await api.post(`proposals/${proposal.id}/approve`, { memory: await storedForSave(folder, next, graceDays) });
  return next;
}

export async function rejectProposal(api: Api, proposalId: string): Promise<void> {
  await api.del(`proposals/${proposalId}`);
}

// ---------------------------------------------------------------- the Self card

export function profileFolder(data: Pick<VaultData, "folders">): OpenFolder | null {
  return data.folders.find((f) => f.kind === "profile") ?? null;
}

export function profileMemory(data: Pick<VaultData, "folders" | "memories">): Memory | null {
  const folder = profileFolder(data);
  if (!folder) return null;
  return data.memories.filter((m) => m.folderId === folder.id && m.source.kind === "profile").sort((a, b) => (a.editedAt < b.editedAt ? 1 : -1))[0] ?? null;
}

/** Saves the Self card, making its own folder the first time. */
export async function saveProfile(
  api: Api,
  vault: Unlocked,
  data: Pick<VaultData, "folders" | "memories">,
  sections: ProfileSections,
): Promise<{ folder: OpenFolder; memory: Memory; createdFolder: boolean }> {
  let folder = profileFolder(data);
  let createdFolder = false;
  if (!folder) {
    folder = await addFolder(api, vault, PROFILE_FOLDER_NAME, "profile");
    createdFolder = true;
  }
  const existing = profileMemory(data);
  const memory = buildMemory(
    {
      title: PROFILE_TITLE,
      body: buildProfileBody(sections),
      tags: ["self-card"],
      source: { kind: "profile" },
      createdAt: existing?.createdAt,
      editedAt: new Date().toISOString(),
    },
    folder.id,
    existing?.id,
  );
  await saveMemory(api, folder, memory);
  return { folder, memory, createdFolder };
}

// ---------------------------------------------------------------- sharing

/** The code another person enters to share a folder with this vault. */
export function vaultCode(data: Pick<VaultData, "boxPublic">): { code: string; fingerprint: string } | null {
  return data.boxPublic ? { code: formatVaultCode(data.boxPublic), fingerprint: vaultFingerprint(data.boxPublic) } : null;
}

export async function shareFolder(api: Api, vault: Unlocked, folder: OpenFolder, code: string, label: string, from: string): Promise<OutgoingShareView> {
  const recipient = parseVaultCode(code);
  const id = randomId();
  const note = await encryptShareNote(vault.key, id, { label, recipient, from });
  await api.post("shares", { id, folderId: folder.id, recipientKey: recipient, sealedKey: sealShare(recipient, id, folder.id, folder.raw, from), note });
  return {
    id,
    folderId: folder.id,
    label: label.trim().slice(0, 80) || "Another vault",
    recipient,
    from: from.trim().slice(0, 80),
    verified: true,
    createdAt: new Date().toISOString(),
    acceptedAt: null,
  };
}

export async function acceptShare(api: Api, shareId: string): Promise<void> {
  await api.post(`shares/${shareId}/accept`);
}

export async function leaveShare(api: Api, shareId: string): Promise<void> {
  await api.del(`shares/${shareId}`);
}

/**
 * Stops sharing a folder with one vault. The folder gets a new key on this
 * device: every memory in it is encrypted again, and the new key is wrapped for
 * this vault, for each app that may read the folder and for every other share.
 * The vault that was removed keeps only the old key, which opens nothing new.
 */
export async function revokeShare(api: Api, vault: Unlocked, data: VaultData, folder: OpenFolder, shareId: string): Promise<OpenFolder> {
  const shares = data.shares.outgoing.filter((s) => s.folderId === folder.id);
  if (!shares.some((s) => s.id === shareId)) throw new Error("That share was not found.");
  const apps = [];
  for (const a of data.apps.filter((x) => !x.revokedAt && x.folderIds.includes(folder.id))) {
    apps.push({ id: a.id, secret: await openAppSecret(vault.key, a) });
  }
  const kept = shares.filter((s) => s.id !== shareId);
  const r = await rotateFolder(
    vault.key,
    folder,
    data.memories.filter((m) => m.folderId === folder.id),
    apps,
    kept.map((s) => ({ id: s.id, recipient: s.recipient, from: s.from })),
  );
  await api.post(`folders/${folder.id}/rotate`, {
    wrappedKey: r.wrappedKey,
    meta: r.meta,
    memories: r.memories,
    grants: r.grants.map((g) => ({ appId: g.appId, wrappedKey: g.wrappedKey })),
    shares: r.shares,
    revoke: [shareId],
  });
  return r.folder;
}

// ---------------------------------------------------------------- read log and seals

export async function loadLog(api: Api, limit = 300): Promise<LogData> {
  return api.get<LogData>(`log?limit=${limit}`);
}

export type VerifyResult = { ok: true; hour: number; root: string; index: number; origin?: string } | { ok: false; reason: string };

/**
 * Checks one log entry against its hour's seal, on the device: recompute the
 * leaf from the entry's own fields, walk the proof up to the root, and compare
 * with the root the server publishes for that hour.
 */
export async function verifyEntry(api: Api, entry: LogEntryView): Promise<VerifyResult> {
  const leaf = hex32(readEntryLeaf(entry));
  if (leaf !== entry.leaf) return { ok: false, reason: "The entry does not match its own fingerprint." };
  let proof: { hour: number; root: string; leaf: string; index: number; proof: string[] };
  try {
    proof = await api.get(`log/${entry.id}/proof`);
  } catch (err) {
    return { ok: false, reason: (err as Error).message };
  }
  if (proof.leaf !== leaf) return { ok: false, reason: "The server returned a different fingerprint." };
  if (entry.carried && "root" in entry.carried) {
    // Sealed on the node the vault came from: the path is checked here; the root is the one that node published for that hour.
    const ok = verifyProof(fromHex32(entry.carried.root), fromHex32(leaf), entry.carried.proof.map(fromHex32));
    return ok ? { ok: true, hour: entry.hour, root: entry.carried.root, index: entry.carried.index, origin: entry.carried.origin } : { ok: false, reason: "The proof does not lead to the seal." };
  }
  const seals = await api.get<{ seals: { hour: number; root: string }[] }>("seals?limit=200");
  const published = seals.seals.find((s) => s.hour === proof.hour);
  if (published && published.root !== proof.root) return { ok: false, reason: "The proof does not match the published seal." };
  const ok = verifyProof(fromHex32(proof.root), fromHex32(leaf), proof.proof.map(fromHex32));
  return ok ? { ok: true, hour: proof.hour, root: proof.root, index: proof.index } : { ok: false, reason: "The proof does not lead to the seal." };
}

// ---------------------------------------------------------------- export and account

export interface VaultExport {
  format: "sigil-export";
  version: 1;
  exportedAt: string;
  folders: { id: string; name: string; protect?: string; redact?: string[] }[];
  memories: Omit<Memory, "snippet">[];
  apps: { id: string; name: string; kind: AppKind; createdAt: string; revokedAt: string | null; folders: string[] }[];
  readLog: Omit<LogEntryView, "salt" | "leaf" | "hour" | "sealed">[];
  /** Suggestions still waiting in the inbox, opened on the device. */
  inbox: { app: string; createdAt: string; title: string; body: string; tags: string[]; folder: string | null; url: string | null }[];
  /** Folders shared with other vaults, by what you call them. */
  shares: { folder: string; with: string; createdAt: string; acceptedAt: string | null }[];
  /** The AI self's rules, which model it uses (the key itself is left out of the file), and the ask links. */
  aiSelf: {
    rules: SelfRules | null;
    model: { provider: ModelSettings["provider"]; model: string } | null;
    links: { label: string; createdAt: string; expiresAt: string; uses: number; answered: number; revokedAt: string | null }[];
  };
  thinking: ThinkingSettings;
  /** The legacy plan as the owner sees it, without the legacy key. */
  legacy: { owner: string; periodDays: number; threshold: number; people: { label: string; folders: string[]; aiSelf: boolean; added: "vault code" | "invite"; words: string }[]; voice: { on: boolean; lessons: boolean; learnFrom: string[] | null } } | null;
  /** Plans of other vaults that name this one. */
  namedIn: { owner: string; as: string; folders: string[] }[];
  /** The time capsules this vault sealed, from the outside: neither a key nor what is inside is in the vault to export. */
  capsules: { title: string; for: string[]; opens: CapsuleTrigger; confirmedBy: string[]; sealedAt: string; unlockedAt: string | null; openedBy: string[] }[];
  /** Capsules that are for this vault. One that was opened is kept in the vault and can be read under Time capsules. */
  capsulesForYou: { from: string; title: string; sealedAt: string; state: "locked" | "ready to open" | "opened" }[];
  /** Your last instructions as you signed them: what is deleted, kept and passed on, and to whom. Null when you have none. */
  lastInstructions: { signedAt: string; state: "waiting" | "carried out" | "refused"; decisions: { what: "folder" | "memory"; name: string; action: "delete" | "keep" | "pass"; to: string[] }[] } | null;
  agents: { name: string; ownFolder: string | null; rules: AgentView["rules"]; revokedAt: string | null }[];
  spaces: { name: string; role: string; members: { name: string; kind: string; role: string }[]; memories: { title: string; body: string; editedAt: string }[] }[];
  devices: { addedAt: string; lastUsedAt: string | null }[];
  certificates: { link: string; from: string; to: string; createdAt: string }[];
  /** Live sync sources, without their sign-in tokens. */
  sync: { service: string; account: string; folder: string; paused: boolean; lastSyncAt: string | null; inBackground: boolean }[];
  /** The public AI self: its settings, which folders are public, and the answers it showed. */
  publicSelf: { handle: string; name: string; greeting: string; enabled: boolean; folders: string[]; perVisitorHour: number; answers: { question: string; answer: string; hidden: boolean; createdAt: string }[] } | null;
  /** Conversations of your AI self with others, with their transcripts. */
  meets: { with: string; purpose: string; state: string; createdAt: string; transcript: { turn: number; by: string; text: string }[] }[];
  /** The AI self's identity, its signed statement and the draft rules of its wallet. The self key itself is never in the file: it is made again from the vault key. */
  identity: { address: string; statement: unknown; choices: IdentityChoices; walletRules: WalletRules | null } | null;
  /** The approval queue and what is held back. */
  work: {
    settings: WorkSettings;
    drafts: { kind: string; state: string; title: string; draft: string; final: string | null; createdAt: string }[];
    /** Steps with mail, invites and offers: what, with whom, why, and what became of each. */
    steps?: { area: string; state: string; alone: boolean; who: string; subject: string; next: string; reason: string; createdAt: string }[];
  };
  /** Proofs of a fact, complete with their evidence. */
  proofs: unknown[];
  /** The emergency card, without its key. */
  emergency: { card: unknown; published: string | null; opens: { at: string; device: string; lang: string }[] };
  /** Agreements, with their texts and signatures. */
  agreements: { title: string; text: string; version: number; state: string; hash: string; parties: string[]; signatures: (string | null)[]; createdAt: string; signedAt: string | null }[];
  packs: { published: { title: string; version: number; folder: string }[]; following: { title: string; version: number; origin: string; id: string }[] };
}

/** Everything in the vault, decrypted, as one JSON document. Built on the device. */
export function buildExport(data: VaultData, log: LogEntryView[]): VaultExport {
  const folderName = new Map(data.folders.map((f) => [f.id, f.name]));
  return {
    format: "sigil-export",
    version: 1,
    exportedAt: new Date().toISOString(),
    folders: data.folders.map((f) => ({ id: f.id, name: f.name, ...(f.protect ? { protect: f.protect } : {}), ...(f.redact?.length ? { redact: f.redact } : {}) })),
    memories: data.memories.map(({ snippet: _snippet, ...m }) => m),
    apps: data.apps.map((a) => ({
      id: a.id,
      name: a.name,
      kind: a.kind,
      createdAt: a.createdAt,
      revokedAt: a.revokedAt,
      folders: a.folderIds.map((id) => folderName.get(id) ?? id),
    })),
    readLog: log.map(({ salt: _s, leaf: _l, hour: _h, sealed: _x, ...e }) => e),
    inbox: data.proposals.flatMap((p) =>
      p.payload
        ? [
            {
              app: data.apps.find((a) => a.id === p.appId)?.name ?? "Removed app",
              createdAt: p.createdAt,
              title: p.payload.title,
              body: p.payload.body,
              tags: p.payload.tags,
              folder: p.payload.folder,
              url: p.payload.url,
            },
          ]
        : [],
    ),
    shares: data.shares.outgoing.map((s) => ({ folder: folderName.get(s.folderId) ?? s.folderId, with: s.label, createdAt: s.createdAt, acceptedAt: s.acceptedAt })),
    aiSelf: {
      rules: data.self,
      model: data.model ? { provider: data.model.provider, model: data.model.model } : null,
      links: data.askLinks.map((l) => ({ label: l.label, createdAt: l.createdAt, expiresAt: l.expiresAt, uses: l.uses, answered: l.answered, revokedAt: l.revokedAt })),
    },
    thinking: data.thinking,
    legacy: data.legacy.record
      ? {
          owner: data.legacy.record.owner,
          periodDays: data.legacy.record.periodDays,
          threshold: data.legacy.record.threshold,
          people: data.legacy.record.people.map((p) => ({ label: p.label, folders: p.folderIds.map((id) => folderName.get(id) ?? id), aiSelf: p.self, added: p.publicKey ? ("vault code" as const) : ("invite" as const), words: p.words ?? "" })),
          voice: { on: data.legacy.record.voice.on, lessons: data.legacy.record.voice.lessons, learnFrom: data.legacy.record.voice.folderIds?.map((id) => folderName.get(id) ?? id) ?? null },
        }
      : null,
    namedIn: data.trusted.flatMap((t) => (t.note ? [{ owner: t.note.owner, as: t.note.label, folders: t.note.folders }] : [])),
    capsules: data.capsules.mine.flatMap((c) =>
      c.record
        ? [
            {
              title: c.record.title,
              for: c.record.recipients.map((p) => (p.self ? "yourself" : p.label)),
              opens: c.record.trigger,
              confirmedBy: c.record.confirmers.filter((x) => c.server.confirmers.find((y) => y.id === x.id)?.confirmedAt).map((x) => x.label),
              sealedAt: c.record.sealedAt,
              unlockedAt: c.server.unlockedAt,
              openedBy: c.record.recipients.filter((p) => c.server.recipients.find((y) => y.id === p.id)?.openedAt).map((p) => (p.self ? "yourself" : p.label)),
            },
          ]
        : [],
    ),
    capsulesForYou: data.capsules.forMe.flatMap((c) =>
      c.note ? [{ from: c.note.owner, title: c.note.title, sealedAt: c.note.sealedAt, state: c.server.openedAt ? ("opened" as const) : c.server.state === "open" ? ("ready to open" as const) : ("locked" as const) }] : [],
    ),
    lastInstructions: data.instructions.mine?.record
      ? {
          signedAt: data.instructions.mine.record.signedAt,
          state: data.instructions.mine.server.state === "carried" ? ("carried out" as const) : data.instructions.mine.server.state,
          decisions: data.instructions.mine.record.rules.map((r) => ({
            what: r.kind,
            name: r.name,
            action: r.action,
            to: r.to.map((id) => data.instructions.mine!.record!.heirs.find((h) => h.id === id)?.label ?? ""),
          })),
        }
      : null,
    agents: data.agents.map((a) => {
      const app = data.apps.find((x) => x.id === a.appId);
      return { name: app?.name ?? "Removed agent", ownFolder: folderName.get(a.homeFolderId) ?? null, rules: a.rules, revokedAt: app?.revokedAt ?? null };
    }),
    spaces: data.spaces.map((sp) => ({
      name: sp.name,
      role: sp.me.role,
      members: sp.members.map((m) => ({ name: m.label, kind: m.kind, role: m.role })),
      memories: sp.memories.map((m) => ({ title: m.title, body: m.body, editedAt: m.editedAt })),
    })),
    devices: data.keyslots.filter((k) => k.kind === "device").map((k) => ({ addedAt: k.createdAt, lastUsedAt: k.lastUsedAt })),
    certificates: data.certificates.map((c) => ({ link: `/verify?certificate=${c.id}`, from: c.summary.from, to: c.summary.to, createdAt: c.createdAt })),
    sync: data.sync.map((x) => ({
      service: x.state?.kind ?? "unreadable",
      account: x.state?.account ?? "",
      folder: folderName.get(x.folderId) ?? x.folderId,
      paused: x.paused,
      lastSyncAt: x.lastSyncAt,
      inBackground: !!x.appId,
    })),
    publicSelf: data.publicSelf
      ? {
          handle: data.publicSelf.handle,
          name: data.publicSelf.name,
          greeting: data.publicSelf.greeting,
          enabled: data.publicSelf.enabled,
          folders: (data.publicSelf.secret?.folderIds ?? []).map((id) => folderName.get(id) ?? id),
          perVisitorHour: data.publicSelf.perVisitorHour,
          answers: data.publicSelf.wall.map((w) => ({ question: w.question, answer: w.answer, hidden: w.hidden, createdAt: w.createdAt })),
        }
      : null,
    meets: data.meets.map((m) => ({
      with: m.record?.label ?? m.peerName,
      purpose: m.purpose,
      state: m.state,
      createdAt: m.createdAt,
      transcript: m.lines.filter((l) => l.ok).map((l) => ({ turn: l.turn, by: l.mine ? "my AI self" : `${m.peerName}'s AI self`, text: l.text })),
    })),
    identity: data.identity ? { address: data.identity.address, statement: data.identity.statement, choices: data.identityChoices, walletRules: data.walletRules } : null,
    work: {
      settings: data.work,
      drafts: data.drafts
        .filter((d) => d.record)
        .map((d) => ({ kind: d.kind, state: d.state, title: d.record!.title, draft: d.record!.draft, final: d.record!.final, createdAt: d.createdAt })),
      steps: (data.acts ?? [])
        .filter((a) => a.request)
        .map((a) => ({ area: a.area, state: a.state, alone: a.alone, who: a.request!.who, subject: a.request!.subject, next: a.request!.next, reason: a.request!.reason, createdAt: a.createdAt })),
    },
    proofs: data.disclosures.map((d) => d.proof).filter(Boolean),
    emergency: { card: data.emergency.card?.card ?? null, published: data.emergency.card?.createdAt ?? null, opens: data.emergency.opens.map((o) => ({ at: o.at, device: o.device, lang: o.lang })) },
    agreements: data.agreements
      .filter((a) => a.doc)
      .map((a) => ({
        title: a.doc!.title,
        text: a.doc!.text,
        version: a.version,
        state: a.state,
        hash: a.hash,
        parties: a.doc!.parties.map((p) => p.name),
        signatures: [a.fromSig, a.toSig],
        createdAt: a.createdAt,
        signedAt: a.signedAt,
      })),
    packs: {
      published: data.packs.map((p) => ({ title: p.title, version: p.version, folder: folderName.get(p.folderId) ?? "" })),
      following: data.follows.map((f) => ({ title: f.title, version: f.version, origin: f.origin, id: f.id })),
    },
  };
}

export async function deleteAccount(api: Api): Promise<void> {
  await api.del("account");
}

export async function signOut(api: Api): Promise<void> {
  await api.post("auth/logout");
}

