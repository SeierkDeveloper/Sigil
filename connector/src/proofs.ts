// Apps ask, the owner answers with a proof, from the connector. The app asks
// one question one of Sigil's circuits can answer; the request is sealed on
// this machine under a key only this app and the owner's vault hold, and waits
// under Proof in the vault. The owner answers with a proof made on their own
// device, or says no. The answer comes back under the same key, and is checked
// here: that it answers exactly this request (its id, this app, its nonce and
// its question), that it was made before the request expired, its signature,
// and, once its hour is sealed, its seal against the roots the site publishes.
// The zero-knowledge proof itself is checked here when Barretenberg
// (@aztec/bb.js) is installed next to the connector; otherwise the answer says
// so, and the proof can be checked on the site's verify page. An answer about
// sealed history (since 0.9) is checked here in full: each hour it shows, its
// signed presence and its proof up to the hour's seal.

import { initVerifierSrs, verifyCircuit, type AnswerDisclosure, type BbApi, type ProofAnswerResult, type ProofRequest, type ProofRequestStatus, type ZkChecker } from "@sigil/core";
import type { VaultReader } from "./reader";

export interface AskInput {
  question: unknown;
  purpose: string;
  expiresInSeconds?: number;
}

/** What the MCP server needs. ProofAsker implements it; tests pass a stub. */
export interface ProofTools {
  ask(input: AskInput): Promise<ProofRequest>;
  status(id: string): Promise<ProofRequestStatus>;
  check(proof: AnswerDisclosure, request: ProofRequest): Promise<ProofAnswerResult & { zkChecked: boolean }>;
  /** The site the vault is on, for its verify page. */
  readonly site: string;
}

type BbModule = { Barretenberg: { new: (o: { backend: unknown; threads: number; skipSrsInit: boolean }) => Promise<BbApi> }; BackendType: { Wasm: unknown } };

let checker: Promise<ZkChecker | null> | null = null;

// A name in a variable, so the bundle leaves it out: it is loaded only if it is there.
const BB_MODULE = "@aztec/bb.js";

/** A checker from Barretenberg, as the loader gives it, or null when it cannot be loaded. */
export async function bbChecker(load: () => Promise<unknown>): Promise<ZkChecker | null> {
  try {
    const mod = (await load()) as BbModule;
    const api = await mod.Barretenberg.new({ backend: mod.BackendType.Wasm, threads: 1, skipSrsInit: true });
    await initVerifierSrs(api);
    return { verify: (circuit, proof, inputs) => verifyCircuit(api, circuit, proof, inputs) } satisfies ZkChecker;
  } catch {
    return null;
  }
}

/** Barretenberg, when it is installed: the same checker the verify page runs, with the circuits' own verification keys. Loaded once. */
export function localChecker(): Promise<ZkChecker | null> {
  checker ??= bbChecker(() => import(BB_MODULE));
  return checker;
}

export class ProofAsker implements ProofTools {
  constructor(
    private readonly reader: VaultReader,
    private readonly zk: () => Promise<ZkChecker | null> = localChecker,
  ) {}

  get site(): string {
    return this.reader.baseUrl;
  }

  ask(input: AskInput): Promise<ProofRequest> {
    return this.reader.proofs.ask(input);
  }

  status(id: string): Promise<ProofRequestStatus> {
    return this.reader.proofs.status(id);
  }

  async check(proof: AnswerDisclosure, request: ProofRequest): Promise<ProofAnswerResult & { zkChecked: boolean }> {
    // An answer about sealed history (version 3) has no zero-knowledge part to check.
    const zk = proof.version === 2 ? await this.zk() : null;
    const r = await this.reader.proofs.check(proof, request, { zk: zk ?? undefined });
    return { ...r, zkChecked: !!zk };
  }
}
