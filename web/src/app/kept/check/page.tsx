import type { Metadata } from "next";
import Link from "next/link";
import { PageHeader } from "@/components/PageHeader";
import { SearchIcon } from "@/components/icons";
import { getDb } from "@/server/db";
import { checkLink, LINK_KIND_LABEL, type CheckMatch } from "@/server/keptwatch";
import { day } from "../shared";
import { TokenLogo } from "../TokenLogo";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Check a link | Kept",
  description: "Paste a link or an address and see whether it is on a verified Robinhood Chain team's official list in Sigil Kept.",
};

type Search = Promise<Record<string, string | string[] | undefined>>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

function MatchRow({ m }: { m: CheckMatch }) {
  return (
    <li className="kept-check-row">
      <Link href={`/kept/${m.token.address}`} className="kept-check-token">
        <TokenLogo token={m.token} size={40} />
        <span>
          <span className="kept-check-name">
            {m.token.name} <span className="muted">{m.token.symbol}</span>
          </span>
          <span className="small muted">
            {m.kind === "token" ? "Token contract" : LINK_KIND_LABEL[m.kind]}: {m.label}
          </span>
        </span>
      </Link>
      <span className="small faint kept-check-source">
        {m.source}, since {day(m.since)}.
      </span>
    </li>
  );
}

export default async function CheckPage({ searchParams }: { searchParams: Search }) {
  const q = one((await searchParams).q).slice(0, 300);
  const r = q.trim() ? checkLink(getDb(), q) : null;
  const official = r ? r.matches.length > 0 : false;
  return (
    <div className="page kept">
      <div className="container">
        <nav className="kept-crumbs" aria-label="Breadcrumb">
          <Link href="/kept">Kept</Link>
          <span aria-hidden="true">/</span>
          <span>Check a link</span>
        </nav>
        <PageHeader
          eyebrow="Kept"
          title="Is this link official?"
          lead="Paste a link, an X account or a 0x address. Kept checks it against the official lists of every verified team on Robinhood Chain."
        />
        <form className="kept-search kept-check-form" action="/kept/check" method="get" role="search">
          <label className="visually-hidden" htmlFor="kept-check-q">
            Link or address
          </label>
          <SearchIcon />
          <input id="kept-check-q" name="q" className="input" defaultValue={q} placeholder="https://, @name or 0x" spellCheck={false} autoComplete="off" />
          <button type="submit" className="button button-primary">
            Check
          </button>
        </form>

        {r ? (
          <section className="page-section kept-check-result" aria-live="polite" aria-labelledby="result-title">
            {r.value === null ? (
              <>
                <h2 id="result-title" className="kept-check-verdict" data-state="unknown">
                  That is not a link or an address
                </h2>
                <p className="muted">Paste a whole link such as https://example.com/page, an X account such as @name, or a contract or wallet address.</p>
              </>
            ) : official ? (
              <>
                <h2 id="result-title" className="kept-check-verdict" data-state="official">
                  On a verified team&apos;s official list
                </h2>
                <p className="kept-check-value">
                  <code>{r.value}</code>
                </p>
                <ul className="kept-check-list">
                  {r.matches.map((m) => (
                    <MatchRow key={`${m.token.address}-${m.kind}-${m.label}`} m={m} />
                  ))}
                </ul>
              </>
            ) : (
              <>
                <h2 id="result-title" className="kept-check-verdict" data-state={r.lookalikes.length ? "warn" : "none"}>
                  {r.lookalikes.length ? "Not official, and close to a team's site" : r.sameSite.length ? "On a team's official website" : "Not on any verified team's list"}
                </h2>
                <p className="kept-check-value">
                  <code>{r.value}</code>
                </p>
                {r.sameSite.length ? (
                  <>
                    <p className="muted">This page is on the website a verified team proved it runs. The page itself is not on their list of links.</p>
                    <ul className="kept-check-list">
                      {r.sameSite.map((m) => (
                        <MatchRow key={`${m.token.address}-same`} m={m} />
                      ))}
                    </ul>
                  </>
                ) : null}
                {r.lookalikes.length ? (
                  <>
                    <p className="muted">Its address looks close to the official website of the team below, without being it. Copies of real sites often look like this.</p>
                    <ul className="kept-check-list">
                      {r.lookalikes.map((m) => (
                        <MatchRow key={`${m.token.address}-${m.label}-near`} m={m} />
                      ))}
                    </ul>
                  </>
                ) : null}
                {r.listed ? (
                  <p className="muted">
                    This is the contract of <Link href={`/kept/${r.listed.address}`}>{r.listed.name} ({r.listed.symbol})</Link>, listed in Kept. Its team has not claimed it yet.
                  </p>
                ) : null}
                {!r.sameSite.length && !r.lookalikes.length && !r.listed ? (
                  <p className="muted">No verified team lists it. That alone does not make it fake: the team may not be on Kept, or may not have listed it. Ask the team on its own site or X before you connect a wallet.</p>
                ) : null}
              </>
            )}
          </section>
        ) : null}

        <section className="page-section" aria-labelledby="what-title">
          <h2 id="what-title" className="section-title">
            Where the lists come from
          </h2>
          <div className="grid grid-3">
            <article className="card">
              <span className="card-number">01</span>
              <h3 className="card-title">Proven at the claim</h3>
              <p className="card-text">A team&apos;s website, X account and GitHub are proven when it claims its token, with a file on its own site.</p>
            </article>
            <article className="card">
              <span className="card-number">02</span>
              <h3 className="card-title">Listed by the team</h3>
              <p className="card-text">A verified team adds its app, docs, Discord, contracts and wallets with its claim key. Each one is a sealed record.</p>
            </article>
            <article className="card">
              <span className="card-number">03</span>
              <h3 className="card-title">Checked for lookalikes</h3>
              <p className="card-text">A link whose address is one or two letters off a team&apos;s site, or wraps its name in another, is called out.</p>
            </article>
          </div>
          <p className="small faint kept-fine">
            The check says whether a verified team listed a link, nothing more. It does not rate sites or tokens. Use every link at your own risk.
          </p>
        </section>
      </div>
    </div>
  );
}
