import type { Metadata } from "next";
import Link from "next/link";
import { PageHeader } from "@/components/PageHeader";
import { PageLinks } from "@/components/PageLinks";
import { CopyButton } from "@/components/CopyButton";
import { ArrowIcon, SearchIcon } from "@/components/icons";
import { getDb } from "@/server/db";
import { SIGIL_TOKEN } from "@/server/keptseed";
import { approvedClaim, listTokens, lookupToken, LIST_MIN_USD, type KeptToken, type ListQuery } from "@/server/kept";
import { promisesFor, tokenScore } from "@/server/keptchain";
import { isQhooksLaunch } from "@/server/keptqhooks";
import { day, shortAddr, StatusBadge, usd } from "./shared";
import { TokenLogo } from "./TokenLogo";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Kept",
  description: "Sigil Kept: every active token on Robinhood Chain in one list. Teams claim their token for free, and their promises are checked against the chain every hour.",
};

type Search = Promise<Record<string, string | string[] | undefined>>;

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

const how = [
  {
    label: "Automatic",
    title: "Every active token is listed",
    text: `The list is read from the market listings every hour, across every exchange on the chain. A token shows once its pools hold ${usd(LIST_MIN_USD)} or more. Nobody pays to be here.`,
  },
  {
    label: "Free",
    title: "A team claims its token",
    text: "It puts a file on its own website and names the contract on its homepage. Sigil checks both, and the claim is verified once they match the token's market listing.",
  },
  {
    label: "Every hour",
    title: "Promises are checked on the chain",
    text: "Burns, payouts, holdings, locked liquidity and releases are checked every hour, with a link to each transaction. Each result is sealed and cannot be changed later.",
  },
  {
    label: "Anyone",
    title: "Any link can be checked",
    text: "A verified team lists its official links, contracts and wallets. Paste a link or an address into the check and see whose list it is on, or that it only looks close.",
  },
  {
    label: "In public",
    title: "Updates are signed, wallets watched",
    text: "Teams post updates signed with their own key and sealed. Every move of their token in or out of the team wallets they name is read from the chain.",
  },
  {
    label: "No account",
    title: "Follow a token, post its card",
    text: "Follow a verified token and hear the moment its team posts, a team wallet sends tokens out, or a promise breaks. Each month every team gets a Kept card to post.",
  },
];

/** Page numbers to show: the first, the last, and two either side of the current one. */

function VerifiedCard({ token }: { token: KeptToken }) {
  const db = getDb();
  const claim = approvedClaim(db, token.address);
  const score = tokenScore(db, token.address);
  const promises = promisesFor(db, token.address);
  const checked = promises.filter((p) => p.kind !== "note").length;
  return (
    <Link href={`/kept/${token.address}`} className="kept-vcard">
      <div className="kept-vcard-head">
        <TokenLogo token={token} size={48} />
        <div className="kept-vcard-name">
          <span className="kept-vcard-title">{token.name}</span>
          <span className="kept-token-symbol">{token.symbol}</span>
        </div>
        <StatusBadge verified />
      </div>
      <dl className="kept-vcard-stats">
        <div>
          <dt>Liquidity</dt>
          <dd>{usd(token.liquidityUsd)}</dd>
        </div>
        <div>
          <dt>Volume 24h</dt>
          <dd>{usd(token.volumeUsd)}</dd>
        </div>
        <div>
          <dt>{score.decided ? "Promises kept" : "Promises"}</dt>
          <dd>{score.decided ? `${score.kept} of ${score.decided}` : checked ? `${checked} checked` : promises.length ? `${promises.length} said` : "None yet"}</dd>
        </div>
      </dl>
      <p className="kept-vcard-foot">
        <span>Verified {claim ? day(claim.decidedAt ?? claim.createdAt) : ""}</span>
        <ArrowIcon />
      </p>
    </Link>
  );
}

export default async function KeptPage({ searchParams }: { searchParams: Search }) {
  const sp = await searchParams;
  const query: ListQuery = {
    q: one(sp.q).slice(0, 80),
    show: one(sp.show) === "verified" ? "verified" : "all",
    sort: one(sp.sort) === "volume" ? "volume" : "liquidity",
    page: Number(one(sp.page)) || 1,
  };
  const db = getDb();
  let { tokens } = query.q ? listTokens(db, query) : { tokens: [] };
  // A contract address the list has not reached yet is read on the spot, so a team always finds its token.
  if (query.q && !tokens.length && /^0x[0-9a-fA-F]{40}$/.test(query.q.trim()) && (await lookupToken(db, query.q.trim()))) tokens = listTokens(db, { q: query.q.trim() }).tokens;
  const RESULTS = 20;
  const verified = listTokens(db, { show: "verified" }).tokens;
  // The section shows once a team other than Sigil itself has claimed its token, never as an empty or one-card shelf.
  const showVerified = verified.some((t) => t.address !== SIGIL_TOKEN);


  return (
    <div className="page kept">
      <div className="container">
        <PageHeader
          eyebrow="Kept"
          title="A public record for every active token on Robinhood Chain"
          lead="Every active token on Robinhood Chain has a page here. Before you buy, Kept tests whether you can sell, reads the contract for traps and maps the insiders. A team can claim its token for free, back its promises with SIGIL, and show it is clean."
        />
        <div className="kept-head-actions">
          <Link href="/kept/claim" className="button button-primary">
            Claim your token
          </Link>
          <Link href="/kept/prelaunch" className="button button-ghost">
            Launching soon? Pre-claim
          </Link>
          <a href="#how" className="button button-ghost">
            How it works
          </a>
        </div>

        {showVerified ? (
          <section className="page-section kept-verified-section" id="verified" aria-labelledby="verified-title">
          <div className="kept-section-head">
            <div>
              <h2 id="verified-title" className="section-title">
                Verified
              </h2>
              <p className="section-lead">Each team proved its token on its own website, and Sigil approved the claim. Every promise tied to a wallet is checked on the chain each hour.</p>
            </div>
          </div>
          <div className="kept-cards">
            {verified.map((t) => (
              <VerifiedCard key={t.address} token={t} />
            ))}
            {verified.length % 2 === 1 ? (
            <Link href="/kept/claim" className="kept-vcard kept-vcard-claim">
              <span className="kept-vcard-kicker">Free for every team</span>
              <span className="kept-vcard-title">Claim your token</span>
              <span className="kept-vcard-text">Prove it with one file on your own website. Once Sigil approves, your page shows Verified and your promises.</span>
              <span className="kept-vcard-foot">
                <span>Start a claim</span>
                <ArrowIcon />
              </span>
            </Link>
            ) : null}
          </div>
          </section>
        ) : null}

        <section className="page-section" id="check" aria-labelledby="check-title">
          <div className="kept-check-band">
            <div>
              <h2 id="check-title" className="section-title">
                Is this link official?
              </h2>
              <p className="muted">Paste a link, an X account or an address. Kept checks it against every verified team&apos;s official list.</p>
            </div>
            <form className="kept-search kept-check-form" action="/kept/check" method="get" role="search">
              <label className="visually-hidden" htmlFor="kept-check-home">
                Link or address
              </label>
              <SearchIcon />
              <input id="kept-check-home" name="q" className="input" placeholder="https://, @name or 0x" spellCheck={false} autoComplete="off" />
              <button type="submit" className="button button-primary">
                Check
              </button>
            </form>
          </div>
        </section>

        <section className="page-section kept-list" id="tokens" aria-labelledby="list-title">
          <div className="kept-section-head">
            <div>
              <h2 id="list-title" className="section-title">
                Find a token
              </h2>
              <p className="section-lead">Search by name, symbol or contract address. Every token whose pools hold {usd(LIST_MIN_USD)} or more has a page.</p>
            </div>
          </div>

          <form className="kept-toolbar" method="get" action="/kept#tokens" role="search">
            <label className="kept-search">
              <SearchIcon />
              <span className="visually-hidden">Search by name, symbol or address</span>
              <input className="input" type="search" name="q" defaultValue={query.q} placeholder="Search by name, symbol or address" autoComplete="off" spellCheck={false} />
            </label>
            <button type="submit" className="button">
              Search
            </button>
          </form>

          {query.q ? (
            tokens.length ? (
              <div className="table-wrap kept-table-wrap">
                <table className="table kept-table">
                  <thead>
                    <tr>
                      <th scope="col">Token</th>
                      <th scope="col">Contract</th>
                      <th scope="col" className="kept-num">
                        Liquidity
                      </th>
                      <th scope="col" className="kept-num">
                        Volume 24h
                      </th>
                      <th scope="col" className="kept-status-col">
                        Status
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {tokens.slice(0, RESULTS).map((t) => (
                      <tr key={t.address} data-verified={t.verified ? "true" : undefined}>
                        <td className="kept-token">
                          <Link href={`/kept/${t.address}`} className="kept-token-link">
                            <TokenLogo token={t} size={36} />
                            <span className="kept-token-text">
                              <span className="kept-token-name">{t.name}</span>
                              <span className="kept-token-sub">
                                <span className="kept-token-symbol">{t.symbol}</span>
                                {isQhooksLaunch(db, t.address) ? <span className="kept-token-same">QHooks</span> : null}
                                {t.sameCount > 0 ? (
                                  <span className="kept-token-same">
                                    Same name as {t.sameCount} {t.sameCount === 1 ? "other" : "others"}
                                  </span>
                                ) : null}
                              </span>
                            </span>
                          </Link>
                        </td>
                        <td className="kept-address">
                          <code>{shortAddr(t.address)}</code>
                          <CopyButton value={t.address} label="Copy contract address" />
                        </td>
                        <td className="kept-num" data-label="Liquidity">
                          {t.pools ? usd(t.liquidityUsd) : <span className="faint">Not listed</span>}
                        </td>
                        <td className="kept-num" data-label="Volume 24h">
                          {t.pools ? usd(t.volumeUsd) : <span className="faint">Not listed</span>}
                        </td>
                        <td className="kept-status">
                          <StatusBadge verified={t.verified} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="empty-state">
                <span className="empty-state-icon">
                  <SearchIcon />
                </span>
                <p className="empty-state-title">No active token matches</p>
                <p className="empty-state-text">Try another name or the contract address. A token shows once its pools hold {usd(LIST_MIN_USD)} or more.</p>
              </div>
            )
          ) : null}
        </section>

        <section className="page-section" id="how" aria-labelledby="how-title">
          <h2 id="how-title" className="section-title">
            How Kept works
          </h2>
          <div className="grid grid-3">
            {how.map((h) => (
              <article key={h.title} className="card">
                <span className="card-number">{h.label}</span>
                <h3 className="card-title">{h.title}</h3>
                <p className="card-text">{h.text}</p>
              </article>
            ))}
          </div>
          <p className="small faint kept-fine">
            Kept shows what teams say and what the chain shows. It does not rate tokens, and nothing here is advice. Verified means a team proved it runs the
            website named on the page; it says nothing about the token&apos;s price or future. Use every token at your own risk.
          </p>
        </section>

        <PageLinks hrefs={["/seals", "/verify", "/docs"]} />
      </div>
    </div>
  );
}
