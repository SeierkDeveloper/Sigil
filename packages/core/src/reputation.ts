// Sealed reputation: a record made only of sealed agreements, kept or broken.
//
// Once an agreement is signed by both, each party may give one verdict on the
// other: "kept" or "broken". The verdict names the agreement by its hash, the
// party who gives it and the party it is about, both by their vault signing
// keys, and is signed by the giver's vault key. It goes into both vaults' read
// logs as an "agreement" entry whose memory id is "verdict-<hash>", and so into
// both hourly seals. A verdict is final: nothing changes it.
//
// Every verdict about one vault is a link in that vault's chain: it carries the
// number of the verdict about that vault (1, 2, 3 ...) and the hash of the one
// before it, and the giver signs both. A reputation file is the whole chain, so
// no verdict can be left out of the middle, and the node that keeps the vault
// answers in public with the chain's head, so none can be left off the end.
//
// The file shows no text of any agreement: only its hash and the two parties'
// signatures over it, which prove both vaults signed the same agreement. Anyone
// can check a file on their own device, on any node:
//
//   verdict hash  hex32(SHA-256("sigil-verdict-v1" \n canonical JSON of the verdict))
//   verdict sig   Ed25519 by the giver's vault key over "sigil-verdict-sign-v1" \n <hash>
//   file sig      Ed25519 by the subject's vault key over "sigil-reputation-sign-v1" \n <canonical JSON of the file without it>

import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { fromBase64Url, toBase64Url, utf8 } from "./encoding";
import { verifyAgreementSignature } from "./agreement";
import { entryLeaf, type SealedEntry } from "./disclose";
import { canonicalJson, isSigningKey, signingFingerprint, type CertificateCheck, type RootSource, type SigningKey } from "./life";
import { fromHex32, hex32, verifyProof } from "./merkle";

export const VERDICT_FORMAT = "sigil-verdict";
export const REPUTATION_FORMAT = "sigil-reputation";

export type VerdictOutcome = "kept" | "broken";

export interface AgreementVerdict {
  /** The hash of the signed agreement it judges. */
  agreement: string;
  /** The vault signing key of the party who gives it. */
  by: string;
  /** The vault signing key of the party it is about. */
  about: string;
  outcome: VerdictOutcome;
  /** Which verdict about `about` this is, from 1. */
  seq: number;
  /** The hash of verdict seq - 1 about the same vault, or null for the first. */
  prev: string | null;
  at: string;
}

export interface ReputationEntry {
  verdict: AgreementVerdict;
  /** The giver's signature over the verdict hash. */
  signature: string;
  /** The agreement it judges: its hash and both parties' signatures over it, never its text. */
  agreement: { hash: string; parties: [string, string]; signatures: [string, string] };
  /** The verdict's sealed entry in the subject's own log, once its hour is sealed. */
  seal: SealedEntry | null;
}

export interface ReputationHead {
  seq: number;
  hash: string | null;
}

export interface ReputationFile {
  format: typeof REPUTATION_FORMAT;
  version: 1;
  /** The vault signing key the reputation is about. */
  subject: string;
  /** The name the subject shows it under. */
  name: string;
  /** The node that keeps the vault, where its head can be read. */
  node: string;
  head: ReputationHead;
  entries: ReputationEntry[];
  issuedAt: string;
  /** The subject's signature over the rest of the file. */
  signature: string;
}

export interface ReputationSummary {
  kept: number;
  broken: number;
  /** Distinct vaults that gave a verdict. */
  vaults: number;
}

const HASH = /^0x[0-9a-f]{64}$/;

export function verdictStep(hash: string): string {
  return `verdict-${hash}`;
}

export function cleanVerdict(value: Partial<AgreementVerdict>): AgreementVerdict {
  const agreement = String(value.agreement ?? "");
  const by = String(value.by ?? "");
  const about = String(value.about ?? "");
  if (!HASH.test(agreement)) throw new Error("A verdict names a signed agreement by its hash.");
  if (!isSigningKey(by) || !isSigningKey(about)) throw new Error("A verdict names both vaults by their signing keys.");
  if (by === about) throw new Error("A vault does not give a verdict on itself.");
  if (value.outcome !== "kept" && value.outcome !== "broken") throw new Error("A verdict is kept or broken.");
  const seq = Number(value.seq);
  if (!Number.isInteger(seq) || seq < 1 || seq > 1_000_000) throw new Error("A verdict's number is a whole number from 1.");
  const prev = value.prev ?? null;
  if (prev !== null && !HASH.test(prev)) throw new Error("The earlier verdict's hash is not valid.");
  if ((prev === null) !== (seq === 1)) throw new Error("Only the first verdict about a vault has no earlier one.");
  const at = typeof value.at === "string" && Number.isFinite(Date.parse(value.at)) ? new Date(value.at).toISOString() : new Date().toISOString();
  return { agreement, by, about, outcome: value.outcome, seq, prev, at };
}

export function verdictHash(v: AgreementVerdict): string {
  return hex32(sha256(utf8(`${VERDICT_FORMAT}-v1\n${canonicalJson(v)}`)));
}

const verdictMessage = (hash: string) => utf8(`${VERDICT_FORMAT}-sign-v1\n${hash}`);

export function signVerdict(key: SigningKey, hash: string): string {
  if (!HASH.test(hash)) throw new Error("That is not a verdict hash.");
  return toBase64Url(ed25519.sign(verdictMessage(hash), key.seed));
}

export function verifyVerdictSignature(signingKey: string, hash: string, signature: string): boolean {
  try {
    const sig = fromBase64Url(signature);
    return sig.length === 64 && isSigningKey(signingKey) && HASH.test(hash) && ed25519.verify(sig, verdictMessage(hash), fromBase64Url(signingKey));
  } catch {
    return false;
  }
}

/** The bytes the subject signs: the file without its signature. */
function fileMessage(file: Omit<ReputationFile, "signature">): Uint8Array {
  const { format, version, subject, name, node, head, entries, issuedAt } = file;
  return utf8(`${REPUTATION_FORMAT}-sign-v1\n${canonicalJson({ format, version, subject, name, node, head, entries, issuedAt })}`);
}

export function signReputation(key: SigningKey, file: Omit<ReputationFile, "signature">): ReputationFile {
  return { ...file, signature: toBase64Url(ed25519.sign(fileMessage(file), key.seed)) };
}

export function summarizeReputation(entries: Pick<ReputationEntry, "verdict">[]): ReputationSummary {
  const kept = entries.filter((e) => e.verdict.outcome === "kept").length;
  return { kept, broken: entries.length - kept, vaults: new Set(entries.map((e) => e.verdict.by)).size };
}

export function parseReputation(text: string): ReputationFile {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw new Error("This is not a reputation file: it is not valid JSON.");
  }
  const f = v as ReputationFile;
  if (!f || f.format !== REPUTATION_FORMAT || f.version !== 1 || !Array.isArray(f.entries) || !f.head) throw new Error("This is not a Sigil reputation file.");
  return f;
}

export interface ReputationResult {
  ok: boolean;
  checks: CertificateCheck[];
  summary: ReputationSummary;
}

export interface ReputationCheckOptions {
  published?: RootSource;
  onChain?: RootSource;
  periodSeconds?: number;
  /** The head the subject's node reports now. Without it the file cannot show nothing was left off the end. */
  liveHead?: () => Promise<ReputationHead | null>;
}

/** Checks a reputation file on this device: the subject's signature, the chain, every verdict and agreement signature, the seals and the live head. */
export async function verifyReputation(file: ReputationFile, opts: ReputationCheckOptions = {}): Promise<ReputationResult> {
  const checks: CertificateCheck[] = [];
  const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });
  // A file from anywhere may hold anything: an entry that is not an entry is read as an empty one, and fails its checks.
  const entries = (Array.isArray(file.entries) ? file.entries : []).map((e) => (e && typeof e === "object" ? e : ({} as ReputationEntry)));
  const summary = summarizeReputation(entries.filter((e) => e.verdict && typeof e.verdict === "object"));
  const subject = String(file.subject ?? "");

  // The subject presents the file: its own vault key signed all of it.
  let signed = false;
  try {
    const sig = fromBase64Url(String(file.signature ?? ""));
    signed = isSigningKey(subject) && sig.length === 64 && ed25519.verify(sig, fileMessage(file), fromBase64Url(subject));
  } catch {
    signed = false;
  }
  add("subject", signed, signed ? `Presented by the vault with key ${signingFingerprint(subject)}.` : "The file is not signed by the vault it is about, or it was changed after signing.");

  // The chain: verdicts 1 to N about this vault, each naming the one before.
  let chainOk = true;
  let chainDetail = entries.length > 1 ? `${entries.length} verdicts, numbered 1 to ${entries.length}, each linked to the one before.` : entries.length ? "1 verdict, the first about this vault." : "No verdicts yet.";
  let prevHash: string | null = null;
  const hashes: string[] = [];
  entries.forEach((e, i) => {
    if (!chainOk) return;
    let v: AgreementVerdict;
    try {
      v = cleanVerdict(e.verdict);
    } catch (err) {
      chainOk = false;
      chainDetail = `Verdict ${i + 1}: ${(err as Error).message}`;
      return;
    }
    const h = verdictHash(v);
    hashes.push(h);
    if (canonicalJson(v) !== canonicalJson(e.verdict)) {
      chainOk = false;
      chainDetail = `Verdict ${i + 1} is not in its signed form.`;
    } else if (v.about !== subject) {
      chainOk = false;
      chainDetail = `Verdict ${i + 1} is about another vault.`;
    } else if (v.seq !== i + 1 || v.prev !== prevHash) {
      chainOk = false;
      chainDetail = `Verdict ${i + 1} does not follow the one before it, so a verdict is missing or out of order.`;
    }
    prevHash = h;
  });
  const count = (n: number) => `${n} ${n === 1 ? "verdict" : "verdicts"}`;
  const head = file.head && typeof file.head === "object" ? file.head : { seq: -1, hash: null };
  if (chainOk && (head.seq !== entries.length || head.hash !== (hashes.at(-1) ?? null))) {
    chainOk = false;
    chainDetail = "The head the file names is not its last verdict.";
  }
  add("chain", chainOk, chainDetail);

  // Every verdict: signed by the other party of an agreement both signed, once per party and agreement.
  let verdictsOk = true;
  let verdictsDetail = entries.length ? "Each verdict is signed by the other party of an agreement both vaults signed." : "There are no verdicts to check.";
  const once = new Set<string>();
  entries.forEach((e, i) => {
    if (!verdictsOk) return;
    const v = e.verdict;
    const a = e.agreement;
    const hash = hashes[i];
    const fail = (why: string) => {
      verdictsOk = false;
      verdictsDetail = `Verdict ${i + 1}: ${why}`;
    };
    if (!hash || !v) return fail("it could not be read.");
    if (!verifyVerdictSignature(v.by, hash, e.signature)) return fail("its signature does not hold.");
    if (!a || a.hash !== v.agreement || !Array.isArray(a.parties) || !Array.isArray(a.signatures)) return fail("it does not carry the agreement it judges.");
    const parties = [...a.parties].sort().join();
    if (parties !== [v.by, v.about].sort().join()) return fail("the two parties of the agreement are not the giver and this vault.");
    if (!a.parties.every((p, k) => verifyAgreementSignature(p, a.hash, a.signatures[k] ?? ""))) return fail("the agreement is not signed by both parties.");
    const key = `${v.agreement}|${v.by}`;
    if (once.has(key)) return fail("the same party judged the same agreement twice.");
    once.add(key);
  });
  add("verdicts", verdictsOk, verdictsDetail);

  // Seals: each verdict sits in the subject's sealed log, under a root that can be compared.
  const unsealed = entries.filter((e) => !e.seal).length;
  let sealsOk = unsealed === 0;
  let sealsDetail = entries.length === 0 ? "No verdicts, so no seals to check." : unsealed ? `${unsealed} of ${count(entries.length)} ${unsealed === 1 ? "is" : "are"} not sealed yet. Download the file again after the hour.` : "Every verdict is in the vault's sealed log.";
  const roots = new Map<number, string>();
  entries.forEach((e, i) => {
    if (!sealsOk || !e.seal) return;
    const s = e.seal;
    let ok = typeof s === "object" && s.kind === "agreement" && s.memoryId === verdictStep(hashes[i] ?? "") && typeof s.root === "string" && Array.isArray(s.proof);
    if (ok && opts.periodSeconds) ok = Math.floor(Date.parse(s.at) / 1000 / opts.periodSeconds) === s.hour;
    try {
      ok = ok && verifyProof(fromHex32(s.root), fromHex32(entryLeaf(s)), s.proof.map(fromHex32));
    } catch {
      ok = false;
    }
    if (!ok) {
      sealsOk = false;
      sealsDetail = `The sealed entry of verdict ${i + 1} does not carry that verdict, or its proof does not hold.`;
    } else roots.set(s.hour, s.root.toLowerCase());
  });
  add("seals", sealsOk, sealsDetail);
  const compare = async (name: string, source: RootSource | undefined, what: string) => {
    if (!source || !sealsOk || roots.size === 0) return;
    try {
      const got = await source([...roots.keys()]);
      const missing = [...roots.keys()].filter((h) => !got.has(h)).length;
      const differ = [...roots].filter(([h, r]) => got.has(h) && got.get(h)!.toLowerCase() !== r).length;
      const ok = missing === 0 && differ === 0;
      add(name, ok, ok ? `Every root matches the ${what}.` : differ ? `${differ} roots differ from the ${what}.` : `${missing} hours are not in the ${what} yet.`);
    } catch (err) {
      add(name, false, `The ${what} could not be read: ${(err as Error).message}`);
    }
  };
  await compare("published", opts.published, "seals the node publishes");
  await compare("chain-seals", opts.onChain, "seals on chain");

  // The live head: the node says how many verdicts there are about this vault now.
  if (opts.liveHead) {
    try {
      const live = await opts.liveHead();
      const same = !!live && live.seq === head.seq && live.hash === head.hash;
      add(
        "live",
        same,
        same
          ? `The node that keeps the vault reports the same ${count(head.seq)}, so none is left out.`
          : live
            ? live.seq > head.seq
              ? `The node reports ${count(live.seq)} about this vault and the file shows ${head.seq}, so newer verdicts are left out.`
              : `The node reports ${count(live.seq)} about this vault and the file shows ${head.seq}, so the file is not this vault's chain on that node.`
            : "The node does not know this vault.",
      );
    } catch (err) {
      add("live", false, `The node could not be asked: ${(err as Error).message}`);
    }
  }

  return { ok: checks.every((c) => c.ok), checks, summary };
}
