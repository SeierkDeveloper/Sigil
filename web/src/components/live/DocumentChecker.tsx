"use client";

// Checks, in this browser, the signed documents a vault can hand out: a proof
// of a fact, a sealed agreement, a sealed reputation, an identity statement, a knowledge pack, a
// receipt of the AI self or an organisation's receipt for a data request. Each is recognised by its format line. Nothing about
// it is sent anywhere, except the hours whose published roots are looked up, a
// receipt's fingerprint when its proof is asked for, and its self key when the
// identity statement behind it is read. A zero-knowledge proof is checked by
// the proof worker, which loads only when one is opened; it receives the proof
// and its public values, which are on this page already. A shared privacy
// score also sends its statement's hash, to ask whether this site counts it.

import { useEffect, useState } from "react";
import {
  AGREEMENT_FORMAT,
  checkDataReceipt,
  checkReceipt,
  DATA_RECEIPT_FORMAT,
  dataFileHash,
  describeDataReceipt,
  DISCLOSURE_FORMAT,
  IDENTITY_FORMAT,
  PACK_FORMAT,
  parseDataReceipt,
  parseReceipt,
  RECEIPT_FORMAT,
  parseAgreement,
  parseReputation,
  REPUTATION_FORMAT,
  verifyReputation,
  parseDisclosure,
  parseIdentityStatement,
  parsePack,
  verifyAgreement,
  verifyDisclosure,
  verifyIdentityStatement,
  verifyPack,
  verifyProof,
  fromHex32,
  type CertificateCheck,
  type ProofRequestInfo,
} from "@sigil/core";
import { chainRoots, chainSealTimes, siteRoots, type ChainInfo } from "@/lib/roots";
import { stageShare, stageText, zkChecker, type ZkProgress } from "@/zk/client";

interface Outcome {
  ok: boolean;
  kind: string;
  /** The claim, the title or the name, in one line. */
  headline: string | null;
  attestedBy: string | null;
  checks: CertificateCheck[];
  /** Whether it rests on the site's seals. */
  seals: boolean;
  /** For a proof of a fact: whether it is a zero-knowledge proof, and what it shows and keeps hidden. */
  zeroKnowledge?: boolean;
  shown?: string[];
  hidden?: string[];
  /** For a proof that answers an app's request: the question, who asked and when. */
  request?: ProofRequestInfo | null;
  /** For a proof of sealed history: it shows the hours it rests on, not a value. */
  history?: boolean;
  /** For a data receipt: the folders it covers, those it does not, and the hash of the file that came with it. */
  coverage?: { searched: string[]; notSearched: string[]; file: string | null };
}

type State = { kind: "idle" } | { kind: "loading"; progress?: ZkProgress | null } | { kind: "error"; reason: string } | { kind: "done"; outcome: Outcome; chain: boolean };

async function sources() {
  let chain: ChainInfo | null = null;
  let period = 3600;
  try {
    const r = await fetch("/api/seals?limit=1", { cache: "no-store" });
    if (r.ok) {
      const body = (await r.json()) as { chain?: ChainInfo | null; periodSeconds?: number };
      chain = body.chain ?? null;
      period = body.periodSeconds ?? period;
    }
  } catch {
    chain = null;
  }
  return { chain, period };
}

const RECEIPT_KIND: Record<string, string> = {
  payment: "A payment",
  approval: "An approval within limits",
  agreement: "A meeting agreed",
  mail: "Mail handled within thresholds",
  calendar: "An invite answered within thresholds",
  negotiation: "A step of a negotiation within ranges",
};

/** A receipt of the AI self: its signature, its proof to a sealed root, that root against the site's seals (and the chain's), and the identity statement of its self key. */
async function checkReceiptDocument(text: string, chain: ChainInfo | null, period: number): Promise<State> {
  const shared = parseReceipt(text);
  const body = shared.receipt.body;
  const same = body.origin === window.location.origin;
  // A receipt shared before its hour was sealed: ask this site for the proof of its fingerprint.
  if (!shared.seal && same) {
    const first = checkReceipt(shared);
    const atHour = Math.floor(Date.parse(body.at) / 1000 / period);
    for (const hour of [atHour, atHour + 1]) {
      if (!first.leaf) break;
      const r = await fetch(`/api/seals/${hour}/proof?leaf=${first.leaf}`, { cache: "no-store" });
      if (r.ok) {
        const p = (await r.json()) as { hour: number; root: string; proof: string[] };
        shared.seal = { hour: p.hour, root: p.root, proof: p.proof, periodSeconds: period };
        break;
      }
    }
  }
  const r = checkReceipt(shared);
  const checks: CertificateCheck[] = r.checks.map((c) => ({ name: c.name, ok: c.ok, detail: c.detail }));
  if (!shared.seal) checks.push({ name: "seal", ok: false, detail: same ? "Its fingerprint is not in a seal yet. Seals are made once an hour is over: try again after the hour." : `This receipt was made on ${body.origin}. Check it on that site to find its seal.` });
  else if (same) {
    const roots = await siteRoots()([shared.seal.hour]);
    const published = roots.get(shared.seal.hour);
    const match = !!published && published.toLowerCase() === shared.seal.root.toLowerCase();
    checks.push({ name: "published", ok: match, detail: match ? `The root is the one this site published for the hour from ${new Date(shared.seal.hour * (shared.seal.periodSeconds ?? period) * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC.` : "The root is not the one this site published for that hour." });
    if (chain) {
      const onChain = (await chainRoots(chain)([shared.seal.hour])).get(shared.seal.hour);
      checks.push({ name: "chain", ok: !!onChain && onChain.toLowerCase() === shared.seal.root.toLowerCase(), detail: onChain ? "The root matches SigilSeal on chain." : "That hour is not on chain yet." });
    }
  } else checks.push({ name: "published", ok: false, detail: `This receipt was made on ${body.origin}. Check it on that site to compare its root with the seals it publishes.` });
  let attestedBy = `The self key ${body.selfKey}.`;
  if (same) {
    try {
      const st = await fetch(`/api/identity/at/${body.selfKey}`, { cache: "no-store" });
      if (st.ok) {
        const statement = parseIdentityStatement(await st.text());
        if (verifyIdentityStatement(statement).ok)
          attestedBy = body.via
            ? `The self key ${body.selfKey}, whose signed identity statement names it ${statement.body.name}, through the receipt key it gave a connected app.`
            : `The self key ${body.selfKey}, whose signed identity statement names it ${statement.body.name}.`;
      }
    } catch {
      // No statement: the self key alone stands behind it.
    }
  }
  return {
    kind: "done",
    chain: !!chain,
    outcome: { ok: checks.every((c) => c.ok), kind: `A receipt of the AI self: ${RECEIPT_KIND[body.kind] ?? "an action"}`, headline: `${body.what}. Under: ${body.limit || "no limit named"}.`, attestedBy, checks, seals: true },
  };
}

/**
 * An organisation's receipt for a request to see or delete a person's data: its
 * signature, its names, the line of the read log it rests on, and the proof
 * that this line is in a root the site published. The site is asked for the
 * proof by the line's fingerprint, which says nothing about whom it concerns.
 */
async function checkDataReceiptDocument(text: string, chain: ChainInfo | null, period: number): Promise<State> {
  const receipt = parseDataReceipt(text);
  const { body, line } = receipt;
  const r = checkDataReceipt(receipt);
  const checks: CertificateCheck[] = r.checks.map((c) => ({ ...c }));
  if (body.origin !== window.location.origin) {
    checks.push({ name: "published", ok: false, detail: `This receipt was made on ${body.origin}. Check it on that site to find its seal.` });
  } else {
    const res = await fetch(`/api/seals/${encodeURIComponent(String(line.hour))}/proof?leaf=${r.leaf}`, { cache: "no-store" });
    if (!res.ok) {
      checks.push({ name: "seal", ok: false, detail: "Its line is not in a seal of this site. Seals are made once an hour is over: if the receipt is new, try again after the hour." });
    } else {
      const p = (await res.json()) as { hour: number; root: string; proof: string[] };
      const inSeal = p.hour === line.hour && verifyProof(fromHex32(p.root), fromHex32(r.leaf), p.proof.map(fromHex32));
      const published = (await siteRoots()([line.hour])).get(line.hour);
      const match = inSeal && !!published && published.toLowerCase() === p.root.toLowerCase();
      const hour = new Date(line.hour * period * 1000).toISOString().slice(0, 16).replace("T", " ");
      checks.push({ name: "seal", ok: match, detail: match ? `The line is in the seal this site published for the hour from ${hour} UTC, counted again in your browser.` : "The line does not lead to the seal this site published for that hour." });
      if (chain && match) {
        const onChain = (await chainRoots(chain)([line.hour])).get(line.hour);
        checks.push({ name: "chain", ok: !!onChain && onChain.toLowerCase() === p.root.toLowerCase(), detail: onChain ? "The root matches SigilSeal on chain." : "That hour is not on chain yet." });
      }
    }
  }
  const said = describeDataReceipt(receipt);
  const see = body.kind === "see";
  return {
    kind: "done",
    chain: !!chain,
    outcome: {
      ok: checks.every((c) => c.ok),
      kind: see ? "A receipt for a request to see data" : "A receipt for a request to delete data",
      headline: `${said.headline}. Asked on ${when(body.openedAt)}, answered on ${when(line.at)}.`,
      attestedBy: `The vault of ${receipt.details.by || "the member who answered"}, who gave the organisation its name themselves, and the node of ${body.origin}, which carried it out and sealed the line.`,
      checks,
      seals: true,
      coverage: {
        searched: said.searched,
        notSearched: said.notSearched,
        file: body.file,
      },
    },
  };
}

/** This site's word on a shared privacy score, by its statement's hash. */
async function scoreStatus(hash: string) {
  const r = await fetch(`/api/scores/status/${hash.replace(/^0x/, "")}`, { cache: "no-store" });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`the site answered ${r.status}`);
  return ((await r.json()) as { status: { state: "counted" | "replaced" | "withdrawn" | "expired"; endedAt: string | null } }).status;
}

/** The site's record of a team space's tag, for a membership proof made on this site. */
async function spaceTag(space: string, epoch: number) {
  const r = await fetch(`/api/spaces/${encodeURIComponent(space)}/proof-tag/${epoch}`, { cache: "no-store" });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error("The space's record could not be read.");
  return ((await r.json()) as { tag: { tag: string; current: boolean; endedAt: string | null } }).tag;
}

export async function checkDocument(text: string, onProgress?: (p: ZkProgress) => void): Promise<State> {
  let format = "";
  try {
    const v = JSON.parse(text) as { format?: unknown; receipt?: { format?: unknown } };
    format = String(v.format ?? v.receipt?.format ?? "");
  } catch {
    return { kind: "error", reason: "This is not a signed document: it is not valid JSON." };
  }
  try {
    const { chain, period } = await sources();
    const onChain = chain ? chainRoots(chain) : undefined;
    if (format === DISCLOSURE_FORMAT) {
      const d = parseDisclosure(text);
      const same = d.statement.origin === window.location.origin;
      const zk = d.version === 2 ? zkChecker(onProgress) : undefined;
      const r = await verifyDisclosure(d, { published: same ? siteRoots() : undefined, onChain, onChainTimes: chain ? chainSealTimes(chain) : undefined, zk, spaceTag: same ? spaceTag : undefined, scoreStatus: same ? scoreStatus : undefined });
      if (!same) r.checks.push({ name: "published", ok: false, detail: `This proof was made on ${d.statement.origin}. Check it on that site to compare its roots with the seals it publishes.` });
      return {
        kind: "done",
        chain: !!chain,
        outcome: {
          ok: r.ok && same,
          kind: d.version === 4 ? "A shared privacy score" : d.version === 3 ? "A proof of sealed history" : r.zeroKnowledge ? "A zero-knowledge proof of a fact" : "A proof of a fact",
          headline: r.claim,
          attestedBy: r.attestedBy,
          checks: r.checks,
          seals: true,
          zeroKnowledge: r.zeroKnowledge,
          shown: r.shown,
          hidden: r.hidden,
          request: r.request,
          history: d.version === 3,
        },
      };
    }
    if (format === AGREEMENT_FORMAT) {
      const a = parseAgreement(text);
      const r = await verifyAgreement(a, { published: siteRoots(), onChain, periodSeconds: period });
      return { kind: "done", chain: !!chain, outcome: { ok: r.ok, kind: "A sealed agreement", headline: a.doc?.title ?? null, attestedBy: "Both parties' vault keys, and this site's seals for when it was signed.", checks: r.checks, seals: true } };
    }
    if (format === REPUTATION_FORMAT) {
      const f = parseReputation(text);
      // The node that keeps the vault publishes its seals and the head of its chain. This site answers for itself;
      // another node is asked through this site, which reads that node's two open routes.
      let node = "";
      try {
        const u = new URL(String(f.node));
        node = u.protocol === "https:" || u.protocol === "http:" ? u.origin : "";
      } catch {
        node = "";
      }
      const here = node === window.location.origin;
      const remote = async (hours: number[]) => {
        const res = await fetch("/api/reputation/remote", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ node, key: f.subject, hours }) });
        if (!res.ok) throw new Error(((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? `this site answered ${res.status}`);
        return (await res.json()) as { head: { seq: number; hash: string | null } | null; roots: Record<string, string> };
      };
      const r = await verifyReputation(f, {
        published: here ? siteRoots() : async (hours) => new Map(Object.entries((await remote(hours)).roots).map(([h, root]) => [Number(h), root])),
        onChain: here ? onChain : undefined,
        periodSeconds: here ? period : undefined,
        liveHead: async () => {
          if (!node) throw new Error("the file names no node to ask");
          if (!here) return (await remote([])).head;
          const res = await fetch(`/api/reputation/head/${encodeURIComponent(f.subject)}`, { cache: "no-store" });
          if (res.status === 404) return null;
          if (!res.ok) throw new Error(`the node answered ${res.status}`);
          return ((await res.json()) as { head: { seq: number; hash: string | null } }).head;
        },
      });
      const s = r.summary;
      const name = String(f.name ?? "").trim();
      const headline = `${name ? `${name}, ` : ""}${s.kept} kept, ${s.broken} broken, from ${s.vaults} ${s.vaults === 1 ? "vault" : "vaults"}`;
      const host = node ? new URL(node).host : "";
      return {
        kind: "done",
        chain: here && !!chain,
        outcome: { ok: r.ok, kind: "A sealed reputation", headline, attestedBy: `The vault it is about, every other party's vault key, and the seals of the node that keeps it${host ? `, ${host}` : ""}.`, checks: r.checks, seals: true },
      };
    }
    if (format === IDENTITY_FORMAT) {
      const s = parseIdentityStatement(text);
      const r = verifyIdentityStatement(s);
      return { kind: "done", chain: !!chain, outcome: { ok: r.ok, kind: "An identity statement", headline: `${s.body.name}, self key ${s.body.selfKey}`, attestedBy: "The owner's vault key and the self's own key, together.", checks: r.checks, seals: false } };
    }
    if (format === DATA_RECEIPT_FORMAT) return await checkDataReceiptDocument(text, chain, period);
    if (format === RECEIPT_FORMAT) return await checkReceiptDocument(text, chain, period);
    if (format === PACK_FORMAT) {
      const p = parsePack(text);
      const r = verifyPack(p);
      return { kind: "done", chain: !!chain, outcome: { ok: r.ok, kind: "A knowledge pack", headline: `${p.body.title}, version ${p.body.version}`, attestedBy: "The publisher's vault key.", checks: r.checks, seals: false } };
    }
    return { kind: "error", reason: "This is not a document this page knows. Life certificates have their own checker above." };
  } catch (err) {
    return { kind: "error", reason: (err as Error).message };
  }
}

function when(iso: string): string {
  return new Date(iso).toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

/** What a data receipt covers, and a check of the file that came with it: its hash, counted here. */
function Coverage({ coverage }: { coverage: NonNullable<Outcome["coverage"]> }) {
  const [match, setMatch] = useState<boolean | null>(null);
  return (
    <>
      <dl className="prove-parts document-parts" data-testid="document-coverage">
        <div>
          <dt>Folders searched</dt>
          {coverage.searched.map((x) => (
            <dd key={x}>{x}</dd>
          ))}
          {coverage.searched.length ? null : <dd>None</dd>}
        </div>
        <div>
          <dt>Not covered</dt>
          {coverage.notSearched.map((x) => (
            <dd key={x}>The folder {x}</dd>
          ))}
          <dd>Pictures, the vaults of members and agents themselves, and anything read or copied before</dd>
        </div>
      </dl>
      {coverage.file ? (
        <div className="field">
          <label className="field-label" htmlFor="doc-data-file">
            The file that came with it
          </label>
          <input
            id="doc-data-file"
            className="input"
            type="file"
            accept="text/html,.html"
            onChange={async (e) => {
              const f = e.target.files?.[0];
              if (f) setMatch(dataFileHash(new Uint8Array(await f.arrayBuffer())) === coverage.file);
            }}
          />
          {match === null ? null : (
            <p className="small" role="status" data-testid="document-file-check">
              {match ? "This is the file the receipt was made for, unchanged." : "This is not the file the receipt was made for, or it was changed."}
            </p>
          )}
        </div>
      ) : null}
    </>
  );
}

export function DocumentChecker() {
  const [text, setText] = useState("");
  const [state, setState] = useState<State>({ kind: "idle" });

  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get("proof");
    if (!id || !/^[A-Za-z0-9_-]{8,64}$/.test(id)) return;
    let alive = true;
    fetch(`/api/proofs/${id}`, { cache: "no-store" })
      .then(async (r) => {
        const body = await r.text();
        if (!r.ok) throw new Error((JSON.parse(body) as { error?: string }).error ?? "This proof could not be loaded.");
        if (!alive) return;
        setText(body);
        setState({ kind: "loading" });
        setState(await checkDocument(body, (p) => alive && setState({ kind: "loading", progress: p })));
      })
      .catch((err) => alive && setState({ kind: "error", reason: (err as Error).message }));
    return () => {
      alive = false;
    };
  }, []);

  const run = async (value = text) => {
    setState({ kind: "loading" });
    setState(await checkDocument(value, (p) => setState({ kind: "loading", progress: p })));
  };

  return (
    <div className="document-checker">
      <div className="field">
        <label className="field-label" htmlFor="doc-file">
          A signed file
        </label>
        <input
          id="doc-file"
          className="input"
          type="file"
          accept="application/json,.json"
          onChange={async (e) => {
            const f = e.target.files?.[0];
            if (!f) return;
            const v = await f.text();
            setText(v);
            void run(v);
          }}
        />
      </div>
      <div className="field">
        <label className="field-label" htmlFor="doc-text">
          Or its text
        </label>
        <textarea id="doc-text" className="textarea mono" rows={5} value={text} onChange={(e) => setText(e.target.value)} placeholder='{"format": "sigil-disclosure", ...}' spellCheck={false} />
      </div>
      <button type="button" className="button button-primary" disabled={!text.trim() || state.kind === "loading"} onClick={() => void run()}>
        {state.kind === "loading" ? "Checking" : "Check it"}
      </button>
      {state.kind === "loading" && state.progress ? (
        <div className="prove-progress" role="status" aria-live="polite">
          <div className="prove-progress-track" aria-hidden="true">
            <span style={{ width: `${Math.round(stageShare(state.progress) * 100)}%` }} />
          </div>
          <p className="small">{stageText(state.progress, "check")}</p>
        </div>
      ) : null}
      {state.kind === "error" ? (
        <div className="verifier-result" data-ok="false" role="status" data-testid="document-result">
          <p className="verifier-verdict">Not verified</p>
          <p className="small">{state.reason}</p>
        </div>
      ) : null}
      {state.kind === "done" ? (
        <div className="verifier-result certificate-result" data-ok={state.outcome.ok ? "true" : "false"} role="status" data-testid="document-result">
          <p className="verifier-verdict">{state.outcome.ok ? "Verified" : "Not verified"}</p>
          <p className="small muted">{state.outcome.kind}</p>
          {state.outcome.headline ? (
            <p className="document-headline" data-testid="document-headline">
              {state.outcome.headline}
            </p>
          ) : null}
          {state.outcome.request ? (
            <dl className="document-request" data-testid="document-request">
              <div>
                <dt>The question</dt>
                <dd>{state.outcome.request.question}</dd>
              </div>
              <div>
                <dt>Who asked</dt>
                <dd>{state.outcome.request.appName}</dd>
              </div>
              <div>
                <dt>Asked</dt>
                <dd>{when(state.outcome.request.askedAt)}</dd>
              </div>
              <div>
                <dt>Answer by</dt>
                <dd>{when(state.outcome.request.expiresAt)}</dd>
              </div>
              <div className="document-request-wide">
                <dt>Why it asked</dt>
                <dd>{state.outcome.request.purpose}</dd>
              </div>
              <div className="document-request-wide">
                <dt>The answer</dt>
                <dd>
                  {state.outcome.history
                    ? "A proof from sealed history. Only the hours listed were shown, never the first, and nothing in the vault."
                    : "A proof. The value was never shared, with the app or with this page."}
                </dd>
              </div>
            </dl>
          ) : null}
          {state.outcome.shown?.length || state.outcome.hidden?.length ? (
            <dl className="prove-parts document-parts" data-testid="document-parts">
              <div>
                <dt>Seen by anyone checking</dt>
                {state.outcome.shown?.map((x) => (
                  <dd key={x}>{x}</dd>
                ))}
              </div>
              <div>
                <dt>What stayed hidden</dt>
                {state.outcome.hidden?.map((x) => (
                  <dd key={x}>{x}</dd>
                ))}
              </div>
            </dl>
          ) : null}
          {state.outcome.coverage ? <Coverage coverage={state.outcome.coverage} /> : null}
          <ul className="proof-steps certificate-checks">
            {state.outcome.checks.map((c, i) => (
              <li key={`${c.name}-${i}`} data-ok={c.ok ? "true" : "false"}>
                {c.detail}
              </li>
            ))}
            {!state.chain && state.outcome.seals ? <li data-ok="none">The seals of this site are not anchored on chain, so only the roots it publishes were compared.</li> : null}
          </ul>
          {state.outcome.attestedBy ? <p className="small faint">Who stands behind it: {state.outcome.attestedBy}</p> : null}
        </div>
      ) : null}
    </div>
  );
}
