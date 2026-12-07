"use client";

// Kept v3 on a token page: the sell test, the contract X-ray and the insider map, for any listed token.
// The quick checks run when the page opens (each answer is kept six hours); insider tracing reads minutes of
// chain, so it runs in Kept's queue and this view fills in when it is done.

import { useEffect, useMemo, useState } from "react";
import { keptCall } from "../call";

interface SellTest {
  outcome: "sold" | "buy_failed" | "nothing_bought" | "transfer_failed" | "sell_failed" | "no_pool";
  venue: { kind: number; pair: string; quote: string; liquidityUsd: number } | null;
  buyTax: number | null;
  transferTax: number | null;
  sellTax: number | null;
  roundTripLoss: number | null;
  reason: string | null;
  at: number;
}
interface Xray {
  isContract: boolean;
  code: "fixed" | "clone" | "upgradeable" | "none";
  owner: string | null;
  ownerGone: boolean;
  powers: { key: string; label: string; live: boolean }[];
  sameCode: { count: number; examples: { address: string; name: string; symbol: string }[] };
  at: number;
}
interface InsiderWallet {
  address: string;
  role: "creator" | "funder" | "early" | "receiver";
  boughtShare: number;
  holdsShare: number;
  disclosed: boolean;
}
interface InsiderCluster {
  wallets: InsiderWallet[];
  links: { a: string; b: string; kind: string; tx: string }[];
  boughtShare: number;
  holdsShare: number;
  disclosed: boolean;
}
interface InsiderMap {
  creator: string | null;
  earlyBuyers: number;
  clusters: InsiderCluster[];
  hiddenHoldsShare: number;
  sameBlock: { block: number; wallets: number }[];
  note: string | null;
  at: number;
}
interface Clean {
  clean: boolean;
  reasons: string[];
  checks: { insiders: boolean; sell: boolean; contract: boolean };
  since: string | null;
  at: number;
}
interface Checks {
  sell: SellTest | null;
  xray: Xray | null;
  insiders: InsiderMap | null;
  tracing: number;
  clean: Clean | null;
  lines: { sell: string | null; xray: string | null; insiders: string | null };
}

const EXPLORER = "https://robinhoodchain.blockscout.com";
const pct = (v: number | null | undefined) => (v == null ? "n/a" : `${(v * 100).toLocaleString("en-US", { maximumFractionDigits: v < 0.1 ? 1 : 0 })}%`);
const short = (a: string) => `${a.slice(0, 6)}...${a.slice(-4)}`;
const ago = (ms: number) => {
  const m = Math.round((Date.now() - ms) / 60_000);
  return m < 2 ? "just now" : m < 120 ? `${m} minutes ago` : `${Math.round(m / 60)} hours ago`;
};
const ROLE: Record<InsiderWallet["role"], string> = { creator: "Creator", funder: "Funder", early: "Early buyer", receiver: "Got tokens" };
const LINK: Record<string, string> = {
  funded: "funded by the same wallet",
  creator_funded: "funded by the creator",
  creator_sent: "got tokens from the creator",
  bundle: "bought in one transaction",
  passed: "passed tokens between them",
};

function SellCard({ t, line }: { t: SellTest | null; line: string | null }) {
  const ok = t?.outcome === "sold";
  return (
    <article className="kept-v3-check" data-state={t ? (ok ? "ok" : t.outcome === "no_pool" ? "none" : "bad") : "wait"}>
      <header className="kept-v3-check-head">
        <p className="kept-promise-kind">Sell test</p>
        <p className="kept-promise-score" data-state={ok ? "kept" : t && t.outcome !== "no_pool" ? "broken" : "pending"}>
          {!t ? "Testing" : ok ? "Can sell" : t.outcome === "no_pool" ? "No pool yet" : "Failed"}
        </p>
      </header>
      <p className="kept-v3-check-line">{line ?? "A test buy and sell is being simulated on the token's own pool."}</p>
      {t && t.outcome !== "no_pool" ? (
        <dl className="kept-v3-check-facts">
          <div>
            <dt>Buy tax</dt>
            <dd>{pct(t.buyTax)}</dd>
          </div>
          <div>
            <dt>Transfer tax</dt>
            <dd>{pct(t.transferTax)}</dd>
          </div>
          <div>
            <dt>Sell tax</dt>
            <dd>{pct(t.sellTax)}</dd>
          </div>
          <div>
            <dt>Round trip</dt>
            <dd>{t.roundTripLoss == null ? "n/a" : `-${pct(t.roundTripLoss)}`}</dd>
          </div>
        </dl>
      ) : null}
      {t?.reason ? <p className="small muted">{t.reason}</p> : null}
      <p className="small faint kept-v3-check-foot">
        Simulated on chain with nothing sent{t?.venue ? `, on its Uniswap v${t.venue.kind} pool against ${t.venue.quote}` : ""}. {t ? `Tested ${ago(t.at)}.` : null}
      </p>
    </article>
  );
}

function XrayCard({ x, line }: { x: Xray | null; line: string | null }) {
  const live = x?.powers.filter((p) => p.live) ?? [];
  const bad = !!x && (x.code === "upgradeable" || live.length > 0);
  return (
    <article className="kept-v3-check" data-state={x ? (bad ? "bad" : "ok") : "wait"}>
      <header className="kept-v3-check-head">
        <p className="kept-promise-kind">Contract X-ray</p>
        <p className="kept-promise-score" data-state={x ? (bad ? "broken" : "kept") : "pending"}>
          {!x ? "Reading" : bad ? "Owner powers" : "No traps"}
        </p>
      </header>
      <p className="kept-v3-check-line">{line ?? "The token's code is being read from the chain."}</p>
      {x ? (
        <ul className="kept-xray">
          <li data-on={x.code === "upgradeable"}>
            <span>Code</span>
            <span>{x.code === "upgradeable" ? "Can be replaced" : x.code === "clone" ? "Fixed copy" : "Fixed"}</span>
          </li>
          <li data-on={!x.ownerGone}>
            <span>Owner</span>
            <span>{x.ownerGone ? "None, or given up" : <a href={`${EXPLORER}/address/${x.owner}`} target="_blank" rel="noopener noreferrer">{short(x.owner ?? "")}</a>}</span>
          </li>
          {["mint", "tax", "block", "pause", "limits"].map((k) => {
            const p = x.powers.find((q) => q.key === k);
            const label = { mint: "Make new tokens", tax: "Change taxes", block: "Block wallets", pause: "Pause trading", limits: "Cap buys" }[k];
            return (
              <li key={k} data-on={!!p?.live}>
                <span>{label}</span>
                <span>{!p ? "Not in the code" : p.live ? "Owner can" : "In the code, owner gave it up"}</span>
              </li>
            );
          })}
        </ul>
      ) : null}
      {x && x.sameCode.count > 0 ? (
        <p className="small muted">
          The same code runs {x.sameCode.count} other {x.sameCode.count === 1 ? "token" : "tokens"} in Kept
          {x.sameCode.examples.length ? (
            <>
              , such as{" "}
              {x.sameCode.examples.slice(0, 3).map((e, i) => (
                <span key={e.address}>
                  {i ? ", " : ""}
                  <a href={`/kept/${e.address}`}>{e.symbol}</a>
                </span>
              ))}
            </>
          ) : null}
          .
        </p>
      ) : null}
    </article>
  );
}

/** One cluster drawn as a ring: the biggest holder in the middle, the wallets linked to it around it. */
function ClusterGraph({ c }: { c: InsiderCluster }) {
  const size = 260;
  const mid = size / 2;
  const hub = [...c.wallets].sort((a, b) => (a.role === "creator" ? -1 : b.role === "creator" ? 1 : a.role === "funder" ? -1 : b.role === "funder" ? 1 : b.holdsShare - a.holdsShare))[0];
  const rest = c.wallets.filter((w) => w !== hub);
  const pos = new Map<string, { x: number; y: number }>([[hub.address, { x: mid, y: mid }]]);
  rest.forEach((w, i) => {
    const a = (i / Math.max(1, rest.length)) * Math.PI * 2 - Math.PI / 2;
    pos.set(w.address, { x: mid + Math.cos(a) * (mid - 34), y: mid + Math.sin(a) * (mid - 34) });
  });
  const r = (w: InsiderWallet) => 6 + Math.min(16, Math.sqrt(w.holdsShare * 100) * 5);
  return (
    <svg viewBox={`0 0 ${size} ${size}`} className="kept-insider-graph" role="img" aria-label={`${c.wallets.length} linked wallets`}>
      {c.links.map((l, i) => {
        const a = pos.get(l.a);
        const b = pos.get(l.b);
        return a && b ? <line key={i} x1={a.x} y1={a.y} x2={b.x} y2={b.y} className="kept-insider-edge" data-kind={l.kind} /> : null;
      })}
      {c.wallets.map((w) => {
        const p = pos.get(w.address)!;
        return (
          <g key={w.address}>
            <circle cx={p.x} cy={p.y} r={r(w)} className="kept-insider-node" data-role={w.role} data-held={w.holdsShare > 0} />
            <title>{`${ROLE[w.role]} ${w.address}: holds ${pct(w.holdsShare)}`}</title>
          </g>
        );
      })}
    </svg>
  );
}

function InsiderBlock({ m, tracing, line }: { m: InsiderMap | null; tracing: number; line: string | null }) {
  if (!m) {
    return (
      <p className="kept-v3-check-line">
        {tracing ? `Tracing the launch: who funded the early buyers and which wallets are linked. ${tracing > 1 ? `${tracing - 1} ahead in the queue. ` : ""}This takes a few minutes.` : "Not traced yet."}
      </p>
    );
  }
  const kinds = (c: InsiderCluster) => [...new Set(c.links.map((l) => LINK[l.kind] ?? l.kind))];
  return (
    <>
      <p className="kept-v3-check-line">{line}</p>
      {m.clusters.length ? (
        <div className="kept-insiders">
          {m.clusters.slice(0, 6).map((c, i) => (
            <article key={i} className="kept-insider" data-disclosed={c.disclosed}>
              <ClusterGraph c={c} />
              <div className="kept-insider-text">
                <p className="kept-promise-kind">
                  Group {i + 1}: {c.wallets.length} wallets
                </p>
                <p className="kept-insider-share">
                  Hold <strong>{pct(c.holdsShare)}</strong> now
                  <span className="muted"> · bought {pct(c.boughtShare)} at launch</span>
                </p>
                <p className="small muted">Linked because they {kinds(c).join(", ")}.</p>
                <ul className="kept-insider-wallets">
                  {c.wallets.slice(0, 8).map((w) => (
                    <li key={w.address}>
                      <a href={`${EXPLORER}/address/${w.address}`} target="_blank" rel="noopener noreferrer">
                        {short(w.address)}
                      </a>
                      <span>{ROLE[w.role]}</span>
                      <span>{pct(w.holdsShare)}</span>
                      {w.disclosed ? <span className="kept-wallet-source">Named by the team</span> : null}
                    </li>
                  ))}
                </ul>
              </div>
            </article>
          ))}
        </div>
      ) : null}
      {m.sameBlock.length ? <p className="small muted">{m.sameBlock.map((s) => `${s.wallets} wallets`).join(", ")} bought in the very same block in the first seconds. Snipers often land together, so this alone links no one.</p> : null}
      <p className="small faint kept-v3-check-foot">
        Read from the launch: the creator, the {m.earlyBuyers} wallets that bought in the first minutes, who sent them ETH just before, and where their tokens went. Updated {ago(m.at)}.
      </p>
    </>
  );
}

export function KeptChecks({ address, symbol, verified }: { address: string; symbol: string; verified: boolean }) {
  const [data, setData] = useState<Checks | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      try {
        const d = await keptCall<Checks>(`/api/kept/checks/${address}`);
        if (stop) return;
        setData(d);
        if (d.tracing) timer = setTimeout(poll, 20_000);
      } catch {
        /* the last answer stays */
      }
    };
    keptCall<Checks>("/api/kept/checks", { body: { address } })
      .then((d) => {
        if (stop) return;
        setData(d);
        if (d.tracing) timer = setTimeout(poll, 20_000);
      })
      .catch((e: Error) => {
        setError(e.message);
        void poll();
      });
    return () => {
      stop = true;
      if (timer) clearTimeout(timer);
    };
  }, [address]);

  const clean = data?.clean;
  const verdict = useMemo(() => {
    if (!verified || !clean) return null;
    return clean;
  }, [verified, clean]);

  return (
    <>
      <section className="kept-token-section" id="checks" aria-labelledby="checks-title">
        <h2 id="checks-title" className="section-title">
          Before you buy
        </h2>
        <p className="small muted kept-section-note">Kept tests {symbol} itself: whether you can sell it, and what its code lets its owner do. Anyone can run these on any listed token.</p>
        {verdict ? (
          <div className="kept-clean" data-clean={verdict.clean}>
            <p className="kept-clean-title">{verdict.clean ? "Clean supply" : "Not clean yet"}</p>
            <ul className="kept-clean-checks">
              <li data-ok={verdict.checks.insiders}>No hidden insider supply</li>
              <li data-ok={verdict.checks.sell}>Sellable, low tax</li>
              <li data-ok={verdict.checks.contract}>No owner traps</li>
            </ul>
            {verdict.clean && verdict.since ? <p className="small muted">Clean since {new Date(verdict.since).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" })}, sealed on chain. Checked again every day.</p> : null}
            {!verdict.clean && verdict.reasons.length ? <p className="small muted">{verdict.reasons.join(" ")}</p> : null}
          </div>
        ) : null}
        {error && !data ? <p className="small muted">{error}</p> : null}
        <div className="kept-v3-checks">
          <SellCard t={data?.sell ?? null} line={data?.lines.sell ?? null} />
          <XrayCard x={data?.xray ?? null} line={data?.lines.xray ?? null} />
        </div>
      </section>
      <section className="kept-token-section" id="insiders" aria-labelledby="insiders-title">
        <h2 id="insiders-title" className="section-title">
          Insider map
        </h2>
        <InsiderBlock m={data?.insiders ?? null} tracing={data?.tracing ?? 0} line={data?.lines.insiders ?? null} />
      </section>
    </>
  );
}
