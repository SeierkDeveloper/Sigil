import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { logoNow } from "@/server/keptlogo";
import { CopyButton } from "@/components/CopyButton";
import { CodeBlock } from "@/components/CodeBlock";
import { ArrowIcon, GitHubIcon, GlobeIcon, XIcon } from "@/components/icons";
import { site } from "@/lib/site";
import { getDb } from "@/server/db";
import { approvedClaim, claimRecord, getRecord, getToken, KEPT_EXPLORER, lookupToken, recordsFor, sameName, type TokenLink } from "@/server/kept";
import { launchesOf, qhooksCheckOf, ruleLines, type QhooksCheck, type QhooksLaunch } from "@/server/keptqhooks";
import { addressUrl, promisesFor, promiseView, tokenScore, txUrl, type PeriodView, type PromiseView } from "@/server/keptchain";
import { day, dayShort, dayTime, SealedLine, shortAddr, StatusBadge, usd } from "../shared";
import { TokenLogo } from "../TokenLogo";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ address: string }> };

async function load(address: string) {
  const token = /^0x[0-9a-fA-F]{40}$/.test(address) ? (getToken(getDb(), address) ?? (await lookupToken(getDb(), address))) : null;
  // A logo never tried yet (a token found on demand) is fetched now, briefly; the daily round covers the rest.
  if (token && !token.hidden) await logoNow(getDb(), token.address);
  return token && !token.hidden ? token : null;
}

export async function generateMetadata({ params }: Params): Promise<Metadata> {
  const { address } = await params;
  const token = await load(address);
  if (!token) return { title: "Kept" };
  return {
    title: `${token.name} (${token.symbol}) | Kept`,
    description: token.verified
      ? `${token.name} is verified in Sigil Kept. Its promises tied to a wallet are checked against the chain every hour.`
      : `${token.name} in Sigil Kept: contract, liquidity and links from the market listing. Its team has not claimed it yet.`,
  };
}

const LINK_ICON = { website: GlobeIcon, x: XIcon, github: GitHubIcon } as const;

function Links({ links, note }: { links: TokenLink[]; note: string }) {
  return (
    <ul className="kept-links">
      {links.map((l) => {
        const Icon = LINK_ICON[l.kind];
        return (
          <li key={`${l.kind}-${l.url}`}>
            <a href={l.url} target="_blank" rel="noopener noreferrer nofollow ugc">
              <Icon />
              <span>{l.label}</span>
            </a>
            <span className="kept-links-note">{note}</span>
          </li>
        );
      })}
    </ul>
  );
}

const KIND_LABEL: Record<string, string> = { burn: "Burn", send: "Payout", hold: "Holding", release: "Release", note: "Note" };

function periodName(v: PromiseView, p: PeriodView): string {
  if (v.unit === "week") return `Week of ${dayShort(p.startsAt)}`;
  if (v.unit === "day") return day(p.startsAt);
  return `${dayShort(p.startsAt)} to ${day(p.endsAt - 1)}`;
}

const RESULT = { kept: "Kept", broken: "Broken", pending: "Running" } as const;

function summary(v: PromiseView): string {
  const q = v.promise.params;
  if (q.kind === "burn" || q.kind === "send") {
    const unit = v.unit === "week" ? "weeks" : "days";
    if (v.decided === 0) return v.promise.startsAt && v.promise.startsAt > Date.now() ? `First ${v.unit} starts ${day(v.promise.startsAt)}` : `First ${v.unit} running`;
    return `Kept ${v.kept} of ${v.decided} ${v.decided === 1 ? v.unit : unit}`;
  }
  const state = v.periods[0]?.state ?? "pending";
  return state === "kept" ? "Kept" : state === "broken" ? "Broken" : "Running";
}

function PromiseCard({ v }: { v: PromiseView }) {
  const db = getDb();
  const record = db.prepare("SELECT id FROM kept_records WHERE kind = 'promise' AND ref = ? ORDER BY created_at DESC LIMIT 1").get(v.promise.id) as { id: string } | undefined;
  const q = v.promise.params;
  const every = q.kind === "burn" || q.kind === "send" ? `, every ${q.every}` : "";
  const shown = v.periods.slice(0, 8);
  return (
    <article className="kept-promise" data-kind={v.promise.kind}>
      <header className="kept-promise-head">
        <p className="kept-promise-kind">
          {KIND_LABEL[v.promise.kind]}
          {every}
        </p>
        {v.checked ? (
          <p className="kept-promise-score" data-state={v.periods[0]?.state ?? "pending"}>
            {summary(v)}
          </p>
        ) : (
          <p className="kept-promise-score" data-state="said">
            Said by the team, not checked
          </p>
        )}
      </header>
      <p className="kept-promise-text">{v.text}</p>
      {q.kind === "burn" || q.kind === "send" || q.kind === "hold" ? (
        <p className="kept-promise-terms">
          Wallet{" "}
          <a href={addressUrl(q.wallet)} target="_blank" rel="noopener noreferrer">
            <code>{shortAddr(q.wallet)}</code>
          </a>
          {q.kind === "send" ? (
            <>
              {" "}
              to{" "}
              <a href={addressUrl(q.to)} target="_blank" rel="noopener noreferrer">
                <code>{shortAddr(q.to)}</code>
              </a>
            </>
          ) : null}
          {v.promise.status.balance && q.kind === "hold" ? <span>. Balance at the last check: {Number(v.promise.status.balance).toLocaleString("en-US")}</span> : null}
        </p>
      ) : null}
      {q.kind === "release" && v.promise.status.release ? (
        <p className="kept-promise-terms">
          Release{" "}
          <a href={v.promise.status.release.url} target="_blank" rel="noopener noreferrer">
            {v.promise.status.release.tag || "on GitHub"}
          </a>{" "}
          published {day(v.promise.status.release.at)}.
        </p>
      ) : null}
      {shown.length && (q.kind === "burn" || q.kind === "send") ? (
        <ol className="kept-periods" aria-label="Periods, newest first">
          {shown.map((p) => {
            const rec = p.recordId ? getRecord(db, p.recordId) : null;
            return (
              <li key={p.idx} data-state={p.state}>
                <span className="kept-period-name">{periodName(v, p)}</span>
                <span className="kept-period-result">{RESULT[p.state]}</span>
                <span className="kept-period-txs">
                  {p.txs.length
                    ? p.txs.slice(0, 3).map((t) => (
                        <a key={t} href={txUrl(t)} target="_blank" rel="noopener noreferrer">
                          <code>{shortAddr(t)}</code>
                        </a>
                      ))
                    : <span className="faint">{p.state === "pending" ? "No transaction yet" : "No transaction"}</span>}
                  {p.txs.length > 3 ? <span className="faint">and {p.txs.length - 3} more</span> : null}
                </span>
                <span className="kept-period-proof">
                  {rec?.sealed ? (
                    <Link href={`/verify?hour=${rec.hour}&leaf=${rec.leaf}#tool-title`} prefetch={false}>
                      Proof
                    </Link>
                  ) : rec ? (
                    <span className="faint">Sealing</span>
                  ) : null}
                </span>
              </li>
            );
          })}
        </ol>
      ) : null}
      {v.periods.length > shown.length ? <p className="small faint">The {v.periods.length - shown.length} earlier periods are in the records of this token.</p> : null}
      {v.promise.status.error ? <p className="small faint">The last check could not finish ({v.promise.status.error}). It runs again within the hour.</p> : null}
      <SealedLine record={record ? getRecord(db, record.id) : null} prefix={`Approved ${day(v.promise.decidedAt ?? v.promise.createdAt)}.`} />
    </article>
  );
}

function LaunchRules({ launch, symbol, pools }: { launch: QhooksLaunch; symbol: string; pools: number }) {
  const read = launch.rulesState === "read" && launch.rulesConfig;
  const lines = read ? ruleLines(launch.rulesConfig!, symbol) : [];
  const state = launch.rulesState;
  return (
    <section className="kept-token-section" aria-labelledby="rules-title">
      <h2 id="rules-title" className="section-title">
        Rules on chain
      </h2>
      <p className="muted kept-rules-lead">
        {read
          ? "Set once in this token's rules contract at launch, with no way to change them after. Sigil reads them from the chain every hour and checks them against the contract's own fingerprint."
          : state === "none"
            ? "This launch has no extra rules contract. What its launch contract holds is below."
            : state === "unknown_code"
              ? "Its rules contract is not the reviewed QHooks code, so Sigil shows none of its rules."
              : state === "hash_mismatch" || state === "changed"
                ? "Its rules did not match the fingerprint they were set with, so Sigil shows none of them."
                : "Sigil is reading this launch's rules from the chain. They show here within the hour."}
      </p>
      <ul className="kept-rules">
        {lines.map((r) => (
          <li key={r.id} className="kept-rule">
            <p className="kept-rule-title">{r.title}</p>
            <p className="kept-rule-text">{r.text}</p>
            {r.address ? (
              <a href={addressUrl(r.address)} target="_blank" rel="noopener noreferrer" className="kept-rule-link">
                <code>{shortAddr(r.address)}</code>
              </a>
            ) : null}
          </li>
        ))}
        {read && launch.rulesConfig!.payees.length ? (
          <li className="kept-rule">
            <p className="kept-rule-title">Creator share</p>
            <p className="kept-rule-text">
              What is left of the charges for the creator goes to {launch.rulesConfig!.payees.length === 1 ? "one fixed wallet" : `${launch.rulesConfig!.payees.length} fixed wallets`}, set at launch.
            </p>
            <ul className="kept-rule-payees">
              {launch.rulesConfig!.payees.map((p) => (
                <li key={p.wallet}>
                  <a href={addressUrl(p.wallet)} target="_blank" rel="noopener noreferrer">
                    <code>{shortAddr(p.wallet)}</code>
                  </a>
                  <span>{(p.bps / 100).toLocaleString("en-US", { maximumFractionDigits: 2 })}%</span>
                </li>
              ))}
            </ul>
          </li>
        ) : null}
        <li className="kept-rule">
          <p className="kept-rule-title">Launch liquidity</p>
          <p className="kept-rule-text">The starting liquidity is a position the QHooks launch contract holds, and its code has no way to take it out. Trading fees from it can still be collected and go to the launch&apos;s payout address, which can change.</p>
          <a href={addressUrl(launch.factory)} target="_blank" rel="noopener noreferrer" className="kept-rule-link">
            <code>{shortAddr(launch.factory)}</code>
          </a>
        </li>
      </ul>
      <p className="small faint kept-rules-foot">
        {launch.rules ? (
          <>
            Rules contract{" "}
            <a href={addressUrl(launch.rules)} target="_blank" rel="noopener noreferrer">
              <code>{shortAddr(launch.rules)}</code>
            </a>
            {launch.rulesBlock && launch.rulesAt ? `, read at block ${launch.rulesBlock.toLocaleString("en-US")} on ${dayTime(launch.rulesAt)}.` : "."}
            {read && launch.rulesHash ? ` Fingerprint ${shortAddr(launch.rulesHash)} matches.` : null}{" "}
          </>
        ) : null}
        {pools > 1 ? `This token launched with ${pools} pools; the rules shown are those of the first. ` : null}
        Rules are what the contract enforces on every trade. They are not a promise about price.
      </p>
    </section>
  );
}

function LaunchBlock({ launch }: { launch: QhooksLaunch }) {
  const db = getDb();
  return (
    <section className="kept-aside-block" aria-labelledby="launch-title">
      <h2 id="launch-title" className="kept-aside-title">
        Launched on QHooks
      </h2>
      <dl className="kept-launch">
        <div>
          <dt>Launched</dt>
          <dd>{dayTime(launch.launchedAt)}</dd>
        </div>
        <div>
          <dt>Creator at launch</dt>
          <dd>
            <a href={addressUrl(launch.creator)} target="_blank" rel="noopener noreferrer">
              <code>{shortAddr(launch.creator)}</code>
            </a>
          </dd>
        </div>
        <div>
          <dt>Launch transaction</dt>
          <dd>
            <a href={txUrl(launch.tx)} target="_blank" rel="noopener noreferrer">
              <code>{shortAddr(launch.tx)}</code>
            </a>
          </dd>
        </div>
      </dl>
      <p className="small faint kept-launch-note">Read from the launch event on chain. The creator role can move to another wallet later.</p>
      <SealedLine record={launch.recordId ? getRecord(db, launch.recordId) : null} prefix={`Recorded ${day(launch.foundAt)}.`} />
    </section>
  );
}

function QhooksCheckBlock({ check }: { check: QhooksCheck | null }) {
  return (
    <section className="kept-aside-block" aria-labelledby="qcheck-title">
      <h2 id="qcheck-title" className="kept-aside-title">
        The QHooks check
      </h2>
      {check?.state === "ready" ? (
        <>
          {check.label ? (
            <p className="kept-qcheck-label">
              <span className="kept-launchmark">{check.label}</span>
              <span className="small faint">from QHooks</span>
            </p>
          ) : null}
          {check.reason ? <p className="small muted kept-qcheck-reason">{check.reason}</p> : null}
          <p className="small faint kept-qcheck-meta">
            {check.checkedAt ? `Checked by QHooks on ${dayTime(check.checkedAt)}${check.stale ? ", and older than their refresh window" : ""}. ` : null}
            {check.notRead ? `${check.notRead} ${check.notRead === 1 ? "check was" : "checks were"} not read and ${check.notRead === 1 ? "stays" : "stay"} unknown. ` : null}
            This is QHooks&apos; own check, shown as they publish it. Sigil does not rate tokens.
          </p>
          {check.report ? (
            <a href={check.report} target="_blank" rel="noopener noreferrer" className="arrow-link small">
              Read the full report <ArrowIcon />
            </a>
          ) : null}
        </>
      ) : (
        <p className="small muted">{check ? "QHooks has no stored check of this token yet." : "Sigil reads QHooks' stored check of this token within the hour."}</p>
      )}
    </section>
  );
}

export default async function KeptTokenPage({ params }: Params) {
  const { address } = await params;
  const token = await load(address);
  if (!token) notFound();
  const db = getDb();
  const claim = token.verified ? approvedClaim(db, token.address) : null;
  const verified = !!claim;
  const views = verified ? promisesFor(db, token.address).map((p) => promiseView(db, p)) : [];
  const checked = views.filter((v) => v.checked);
  const notes = views.filter((v) => !v.checked);
  const others = sameName(db, token);
  const score = tokenScore(db, token.address);
  const records = recordsFor(db, token.address);
  const launches = launchesOf(db, token.address);
  const launch = launches[0] ?? null;
  const pageUrl = `${site.url}/kept/${token.address}`;
  const badgeUrl = `${site.url}/kept/badge/${token.address}.svg`;
  const badgeAlt = score.decided ? `Sigil Kept, promises kept ${score.kept} of ${score.decided}` : "Sigil Kept, verified";
  const teamLinks: TokenLink[] = claim
    ? [
        { kind: "website", url: claim.website, label: new URL(claim.website).hostname },
        { kind: "x", url: `https://x.com/${claim.xHandle}`, label: `@${claim.xHandle}` },
        ...(claim.github ? [{ kind: "github" as const, url: `https://github.com/${claim.github}`, label: claim.github }] : []),
      ]
    : [];

  // Links the team proved are shown once, as proven.
  const proven = new Set(teamLinks.map((l) => `${l.kind}:${l.label.toLowerCase().replace(/^@/, "")}`));
  const marketLinks = token.links.filter((l) => !proven.has(`${l.kind}:${l.label.toLowerCase().replace(/^@/, "")}`));
  const header = (
    <header className="page-header kept-token-head">
      <div className="kept-token-ident">
        <TokenLogo token={token} size={88} />
        <div className="kept-token-names">
          <h1 className="page-title kept-token-title">
            {token.name} <span className="kept-token-ticker">{token.symbol}</span>
          </h1>
          <div className="kept-status-row">
            <StatusBadge verified={verified} />
            {launch ? <span className="kept-launchmark">Launched on QHooks</span> : null}
            {verified ? <span className="muted small">Since {day(claim.decidedAt ?? claim.createdAt)}</span> : null}
            {score.decided ? (
              <span className="muted small">
                Promises kept {score.kept} of {score.decided}
              </span>
            ) : null}
          </div>
        </div>
      </div>
      <div className="kept-token-contract">
        <span className="kept-token-contract-label">Contract</span>
        <code>{token.address}</code>
        <CopyButton value={token.address} label="Copy contract address" />
        <a href={`${KEPT_EXPLORER}/token/${token.address}`} target="_blank" rel="noopener noreferrer" className="arrow-link">
          Blockscout <ArrowIcon />
        </a>
      </div>
      {others.length ? (
        <p className="kept-token-note">
          {others.length} other listed {others.length === 1 ? "token uses" : "tokens use"} this name or symbol. This page is only the contract above.{" "}
          <a href="#same">See {others.length === 1 ? "it" : "them"}</a>.
        </p>
      ) : null}
      <p className="page-lead">
        {verified
          ? "Its team proved this token on its own website, and Sigil approved the claim. Every promise tied to a wallet is checked against the chain each hour."
          : launch
            ? "Launched on QHooks, proved by its launch transaction on chain. Its team has not claimed it in Sigil Kept yet."
            : "Listed automatically from the market listings. Its team has not claimed it in Sigil Kept yet."}
      </p>
    </header>
  );

  return (
    <div className="page kept">
      <div className="container">
        <nav className="kept-crumbs" aria-label="Breadcrumb">
          <Link href="/kept">Kept</Link>
          <span aria-hidden="true">/</span>
          <span>{token.symbol}</span>
        </nav>
        <div className="kept-token-layout">
          {header}
          <aside className="kept-token-aside" aria-label="About this token">
            <section className="kept-aside-block" aria-labelledby="market-title">
              <h2 id="market-title" className="kept-aside-title">
                Market
              </h2>
              {token.pools === 0 ? (
                <p className="small muted">Not in the market listings yet. Its numbers show once a listing carries its pool.</p>
              ) : (
              <dl className="kept-facts">
                <div>
                  <dt>Liquidity</dt>
                  <dd>{usd(token.liquidityUsd)}</dd>
                </div>
                <div>
                  <dt>Volume 24h</dt>
                  <dd>{usd(token.volumeUsd)}</dd>
                </div>
                <div>
                  <dt>Pools</dt>
                  <dd>{token.pools}</dd>
                </div>
                <div>
                  <dt>Updated</dt>
                  <dd>{dayTime(token.updatedAt)}</dd>
                </div>
              </dl>
              )}
            </section>
            {launch ? <LaunchBlock launch={launch} /> : null}
            {launch ? <QhooksCheckBlock check={qhooksCheckOf(db, token.address)} /> : null}
            {verified ? (
              <section className="kept-aside-block" aria-labelledby="team-title">
                <h2 id="team-title" className="kept-aside-title">
                  The team
                </h2>
                <Links links={teamLinks} note="Proven by the team" />
                <SealedLine record={claimRecord(db, claim.id)} prefix={`Verified ${day(claim.decidedAt ?? claim.createdAt)}.`} />
              </section>
            ) : null}
            {marketLinks.length ? (
              <section className="kept-aside-block" aria-labelledby="links-title">
                <h2 id="links-title" className="kept-aside-title">
                  Links
                </h2>
                <Links links={marketLinks} note="From the market listing" />
              </section>
            ) : null}
          </aside>
          <div className="kept-token-main">
            {launch ? <LaunchRules launch={launch} symbol={token.symbol} pools={launches.length} /> : null}
            {verified ? (
              <>
                <section className="kept-token-section" aria-labelledby="promises-title">
                  <h2 id="promises-title" className="section-title">
                    Promises
                  </h2>
                  {views.length ? (
                    <div className="kept-promises">
                      {[...checked, ...notes].map((v) => (
                        <PromiseCard key={v.promise.id} v={v} />
                      ))}
                    </div>
                  ) : (
                    <p className="muted">The team has not made a promise here yet. Promises show once Sigil approves them.</p>
                  )}
                </section>

                <section className="kept-token-section" aria-labelledby="badge-title">
                  <h2 id="badge-title" className="section-title">
                    Get your badge
                  </h2>
                  <div className="kept-badge-layout">
                    <div className="kept-badge-preview">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src={`/kept/badge/${token.address}.svg`} alt={badgeAlt} height={22} />
                      <p className="small muted">It updates by itself as promises are kept.</p>
                    </div>
                    <CodeBlock label="HTML" code={`<a href="${pageUrl}"><img src="${badgeUrl}" alt="${badgeAlt}" height="22"></a>`} />
                    <CodeBlock label="Markdown" code={`[![${badgeAlt}](${badgeUrl})](${pageUrl})`} />
                  </div>
                </section>
              </>
            ) : (
              <section className="kept-token-section" aria-labelledby="claim-title">
                <div className="kept-claim-band">
                  <div>
                    <h2 id="claim-title" className="section-title">
                      Is this your token?
                    </h2>
                    <p className="muted">
                      Claim it for free. Put one file on your website, name the contract on your homepage, and Sigil checks both. Once approved, this page shows
                      Verified and your promises.
                    </p>
                  </div>
                  <Link href={`/kept/claim?address=${token.address}`} className="button button-primary">
                    Claim this token
                  </Link>
                </div>
              </section>
            )}

            {others.length ? (
              <section className="kept-token-section" id="same" aria-labelledby="same-title">
                <h2 id="same-title" className="section-title">
                  Same name or symbol
                </h2>
                <ul className="kept-others">
                  {others.map((o) => (
                    <li key={o.address}>
                      <Link href={`/kept/${o.address}`}>
                        <TokenLogo token={o} size={32} />
                        <span className="kept-others-name">
                          {o.name} <span className="muted">{o.symbol}</span>
                        </span>
                        <code>{shortAddr(o.address)}</code>
                        <StatusBadge verified={o.verified} />
                      </Link>
                    </li>
                  ))}
                </ul>
                <p className="small faint">Several tokens can share a name. Check the contract address against the team&apos;s own site.</p>
              </section>
            ) : null}

            {records.length ? (
              <section className="kept-token-section" aria-labelledby="records-title">
                <h2 id="records-title" className="section-title">
                  Sealed records
                </h2>
                <p className="small muted">Every approval and every result is a public record. Its fingerprint joins the hourly seal, so it cannot be changed later.</p>
                <div className="table-wrap">
                  <table className="table kept-records">
                    <thead>
                      <tr>
                        <th scope="col">Record</th>
                        <th scope="col">Written</th>
                        <th scope="col">Seal</th>
                      </tr>
                    </thead>
                    <tbody>
                      {records.slice(0, 30).map((r) => (
                        <tr key={r.id}>
                          <td>
                            <a href={`/api/kept/records/${r.id}`} rel="nofollow">
                              {r.kind === "launch" ? "Launch on QHooks recorded" : r.kind === "claim" ? "Claim verified" : r.kind === "promise" ? "Promise approved" : r.kind === "revoked" ? "Verification withdrawn" : `Period ${String(r.record.result)}`}
                            </a>
                          </td>
                          <td>{dayTime(r.createdAt)}</td>
                          <td>
                            {r.sealed ? (
                              <Link href={`/verify?hour=${r.hour}&leaf=${r.leaf}#tool-title`} prefetch={false}>
                                Check the proof
                              </Link>
                            ) : (
                              <span className="faint">When this hour ends</span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            ) : null}
          </div>

        </div>

        <p className="small faint kept-fine">
          Kept shows what teams say and what the chain shows. It does not rate tokens, and nothing here is advice. Use every token at your own risk.
        </p>
      </div>
    </div>
  );
}
