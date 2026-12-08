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
import { recordTitle } from "@/lib/keptRecords";
import { amountText, cardStats, decimalsOf, eventsOf, followerCount, isEarlyBuyer, LINK_KIND_LABEL, linksOf, movesOf, updatesOf, usdText, walletsOf, type KeptEvent, type KeptLink, type KeptWallet } from "@/server/keptwatch";
import { withdrawnOf } from "@/server/keptflow";
import { FollowButton } from "./FollowButton";
import { KeptCard } from "./KeptCard";
import { SignatureCheck } from "./SignatureCheck";
import { KeptChecks } from "./KeptChecks";
import { cleanOf, registryConfig } from "@/server/keptclean";
import { bondsOf, type KeptBondRow } from "@/server/keptbond";
import { threatsOf, type KeptThreat } from "@/server/keptradar";
import { preclaimOf } from "@/server/keptprelaunch";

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
        const Icon = LINK_ICON[l.kind] ?? GlobeIcon;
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

const KIND_LABEL: Record<string, string> = { burn: "Burn", send: "Payout", hold: "Holding", release: "Release", lock: "Locked LP", note: "Note" };

function periodName(v: PromiseView, p: PeriodView): string {
  if (v.unit === "week") return `Week of ${dayShort(p.startsAt)}`;
  if (v.unit === "day") return day(p.startsAt);
  return `${dayShort(p.startsAt)} to ${day(p.endsAt - 1)}`;
}

const RESULT = { kept: "Kept", broken: "Broken", pending: "Running" } as const;

function summary(v: PromiseView): string {
  const q = v.promise.params;
  if (q.kind === "burn" || q.kind === "send" || q.kind === "lock") {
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
    <article className="kept-promise" id={`promise-${v.promise.id}`} data-kind={v.promise.kind}>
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
      {q.kind === "lock" ? (
        <p className="kept-promise-terms">
          {q.position ? (
            <>
              Uniswap position #{q.position}
              {v.promise.status.holder ? (
                <>
                  , held by{" "}
                  <a href={addressUrl(v.promise.status.holder)} target="_blank" rel="noopener noreferrer">
                    <code>{shortAddr(v.promise.status.holder)}</code>
                  </a>
                </>
              ) : null}
            </>
          ) : (
            <>
              {q.lockId ? `Lock #${q.lockId} in ` : "Locker "}
              <a href={addressUrl(q.locker!)} target="_blank" rel="noopener noreferrer">
                <code>{shortAddr(q.locker!)}</code>
              </a>
              {q.lockId && q.unlocksAt === null ? <span>, permanent</span> : null}
              {q.lockId && typeof q.unlocksAt === "number" ? <span>, {v.promise.status.unlocked ? "unlocked" : "unlocks"} {day(q.unlocksAt)}</span> : null}
            </>
          )}
          {v.promise.status.holds ? (
            <span>
              . At the last check it held about {Number(v.promise.status.holds.token).toLocaleString("en-US", { maximumFractionDigits: 0 })} {getToken(db, v.promise.address)?.symbol ?? "tokens"} and{" "}
              {Number(v.promise.status.holds.pair).toLocaleString("en-US", { maximumFractionDigits: 4 })} {v.promise.status.holds.pairSymbol}, read from the pool
            </span>
          ) : null}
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

/** The team's own list: what it proved at the claim, then what it added. Addresses link to the explorer. */
function OfficialLinks({ proven, listed }: { proven: TokenLink[]; listed: KeptLink[] }) {
  return (
    <ul className="kept-links kept-official">
      {proven.map((l) => {
        const Icon = LINK_ICON[l.kind] ?? GlobeIcon;
        return (
          <li key={`p-${l.kind}-${l.url}`}>
            <a href={l.url} target="_blank" rel="noopener noreferrer nofollow ugc">
              <Icon />
              <span>{l.label}</span>
            </a>
            <span className="kept-links-note">Proven at the claim</span>
          </li>
        );
      })}
      {listed.map((l) => {
        const Icon = l.kind === "x" ? XIcon : l.kind === "github" ? GitHubIcon : GlobeIcon;
        const href = l.url ?? addressUrl(l.value);
        return (
          <li key={l.id}>
            <a href={href} target="_blank" rel="noopener noreferrer nofollow ugc">
              <Icon />
              <span>{l.url ? l.label : `${l.label} ${shortAddr(l.value)}`}</span>
            </a>
            <span className="kept-links-note">
              {LINK_KIND_LABEL[l.kind]}, listed {dayShort(l.createdAt)}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

const EVENT_LABEL: Record<KeptEvent["kind"], string> = { update: "Update", move: "Team wallet", broken: "Promise", liquidity: "Liquidity", copycat: "Copy" };

const BOND_STATE: Record<KeptBondRow["state"], string> = { active: "Locked", released: "Returned", burn_pending: "Burn pending", burned: "Burned" };

function Bonds({ bonds, symbol, address }: { bonds: KeptBondRow[]; symbol: string; address: string }) {
  return (
    <section className="kept-token-section" id="bonds" aria-labelledby="bonds-title">
      <h2 id="bonds-title" className="section-title">
        Kept Bond
      </h2>
      <p className="small muted kept-section-note">
        SIGIL the team locked behind its promises. If a promise breaks, its bond is burned after a public two-day wait and SIGIL&apos;s supply drops; a promise kept to the end gets its bond back.
      </p>
      {bonds.length ? (
        <ul className="kept-bonds">
          {bonds.map((b) => (
            <li key={b.id} className="kept-bond" data-state={b.state}>
              <span className="kept-bond-amount">{b.amountText} SIGIL</span>
              <span className="kept-promise-score" data-state={b.state === "burned" ? "broken" : b.state === "released" ? "kept" : "pending"}>
                {BOND_STATE[b.state]}
              </span>
              <span className="small muted">
                {b.promiseId ? <a href={`#promise-${b.promiseId}`}>Behind a promise</a> : "Behind a promise"} until {day(new Date(b.until).toISOString())}
              </span>
              <a href={txUrl(b.tx)} target="_blank" rel="noopener noreferrer" className="small">
                Bond #{b.id}
              </a>
            </li>
          ))}
        </ul>
      ) : (
        <p className="small muted">
          No bond yet. The team can bond SIGIL behind any of {symbol}&apos;s promises from its <Link href={`/kept/team?address=${address}`}>team tools</Link>.
        </p>
      )}
    </section>
  );
}

const THREAT_KIND: Record<KeptThreat["kind"], string> = { token: "Copy token", site: "Lookalike site", x: "Lookalike X account" };

function Radar({ threats, name }: { threats: KeptThreat[]; name: string }) {
  return (
    <section className="kept-token-section" id="radar" aria-labelledby="radar-title">
      <h2 id="radar-title" className="section-title">
        Threat radar
      </h2>
      <p className="small muted kept-section-note">Everything pretending to be {name}: copy tokens on the market, sites that look like its own, and X accounts that imitate it. None of these is the team.</p>
      {threats.length ? (
        <ul className="kept-radar">
          {threats.slice(0, 20).map((t) => (
            <li key={t.id} className="kept-radar-item" data-kind={t.kind}>
              <span className="kept-radar-kind">{THREAT_KIND[t.kind]}</span>
              <span className="kept-radar-value">
                {t.kind === "token" ? <Link href={`/kept/${t.value}`}>{shortAddr(t.value)}</Link> : t.kind === "x" ? `@${t.value}` : t.value}
              </span>
              <span className="small faint">
                {dayShort(new Date(t.firstSeen).toISOString())}
                {t.reports > 1 ? ` · seen ${t.reports} times` : ""}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="small muted">Nothing on the radar. Kept looks for copies every hour and flags lookalike accounts as people meet them.</p>
      )}
    </section>
  );
}

function WatchList({ events }: { events: KeptEvent[] }) {
  return (
    <ol className="kept-watch">
      {events.map((e) => (
        <li key={e.id} data-kind={e.kind}>
          <span className="kept-watch-kind">{EVENT_LABEL[e.kind]}</span>
          <span className="kept-watch-text">
            <a href={e.url}>{e.title.replace(/^[^,]+, /, "")}</a>
            <span className="small muted">{e.body}</span>
          </span>
          <span className="small faint kept-watch-at">{dayTime(e.at)}</span>
        </li>
      ))}
    </ol>
  );
}

const daysSince = (ms: number) => Math.floor((Date.now() - ms) / 86_400_000);

function WalletCard({ w, symbol, decimals }: { w: KeptWallet; symbol: string; decimals: number | null }) {
  const moves = movesOf(getDb(), w.id, 8);
  const days = daysSince(w.lastOutAt ?? w.watchFrom);
  return (
    <article className="kept-wallet" id={`wallet-${w.id}`}>
      <header className="kept-wallet-head">
        <div>
          <p className="kept-promise-kind">
            {w.label} <span className="kept-wallet-source" data-source={w.source}>{w.source === "chain" ? "Found on chain" : "Named by the team"}</span>
          </p>
          {w.reason ? <p className="small muted kept-wallet-reason">{w.reason}.</p> : null}
          <a href={addressUrl(w.wallet)} target="_blank" rel="noopener noreferrer" className="kept-wallet-address">
            <code>{w.wallet}</code>
          </a>
        </div>
        {w.scanTime != null ? (
          <p className="kept-promise-score" data-state={w.lastOutAt ? "pending" : "kept"}>
            {w.lastOutAt ? `Last sent out ${dayShort(w.lastOutAt)}` : `No ${symbol} sent out in ${days} ${days === 1 ? "day" : "days"}`}
          </p>
        ) : (
          <p className="kept-promise-score" data-state="said">
            Reading the chain
          </p>
        )}
      </header>
      {w.balance != null ? (
        <p className="kept-promise-terms">
          Holds {amountText(w.balance, decimals)} {symbol}, read {w.balanceAt ? dayTime(w.balanceAt) : "now"}.
          {w.lastOutAt ? ` ${days} ${days === 1 ? "day" : "days"} since its last move out.` : null}
        </p>
      ) : null}
      {moves.length ? (
        <ol className="kept-periods kept-moves" aria-label="Moves, newest first">
          {moves.map((m) => (
            <li key={`${m.tx}-${m.logIndex}`} data-state={m.dir}>
              <span className="kept-period-name">{dayTime(m.at)}</span>
              <span className="kept-period-result">{m.kind === "sell" ? "Sold" : m.kind === "buy" ? "Bought" : m.dir === "out" ? "Out" : "In"}</span>
              <span className="kept-period-txs">
                {amountText(m.amount, decimals)} {symbol}
                {m.kind ? (
                  <>{m.usd ? `, about ${usdText(m.usd)}` : null}</>
                ) : (
                  <>
                    {" "}
                    {m.dir === "out" ? "to" : "from"}{" "}
                    <a href={addressUrl(m.other)} target="_blank" rel="noopener noreferrer">
                      <code>{shortAddr(m.other)}</code>
                    </a>
                  </>
                )}
              </span>
              <span className="kept-period-proof">
                <a href={txUrl(m.tx)} target="_blank" rel="noopener noreferrer">
                  Tx
                </a>
              </span>
            </li>
          ))}
        </ol>
      ) : w.scanTime != null ? (
        <p className="small faint">No moves of {symbol} since {day(w.watchFrom)}.</p>
      ) : null}
      {w.error ? <p className="small faint">The last read could not finish ({w.error}). It runs again within minutes.</p> : null}
    </article>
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
  const withdrawn = verified ? withdrawnOf(db, token.address) : [];
  const checked = views.filter((v) => v.checked);
  const notes = views.filter((v) => !v.checked);
  const others = sameName(db, token);
  const score = tokenScore(db, token.address);
  const records = recordsFor(db, token.address);
  const launches = launchesOf(db, token.address);
  const launch = launches[0] ?? null;
  const officialLinks = verified ? linksOf(db, token.address) : [];
  const updates = verified ? updatesOf(db, token.address, 10) : [];
  const allWallets = verified ? walletsOf(db, token.address) : [];
  // Early buyers are watched, but they are not the team: they get a section of their own.
  const wallets = allWallets.filter((w) => !isEarlyBuyer(w));
  const earlyBuyers = allWallets.filter((w) => isEarlyBuyer(w));
  const decimals = decimalsOf(db, token.address);
  const card = verified ? cardStats(db, token.address) : null;
  const followers = verified ? followerCount(db, token.address) : 0;
  const clean = verified ? cleanOf(db, token.address) : null;
  const preclaim = verified ? preclaimOf(db, token.address) : null;
  const bonds = verified ? bondsOf(db, token.address) : [];
  const threats = verified ? threatsOf(db, token.address) : [];
  const events = verified ? eventsOf(db, token.address, 12) : [];
  const verifiedAt = claim ? Date.parse(claim.decidedAt ?? claim.createdAt) : null;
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
            {verified && clean?.clean ? <span className="kept-cleanmark">Clean supply</span> : null}
            {preclaim ? <span className="kept-launchmark">Verified from block one</span> : null}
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
                  Official links
                </h2>
                <OfficialLinks proven={teamLinks} listed={officialLinks} />
                <SealedLine record={claimRecord(db, claim.id)} prefix={`Verified ${day(claim.decidedAt ?? claim.createdAt)}.`} />
                {preclaim ? <p className="small muted">Claimed by its launch wallet before the token existed, on {day(preclaim.createdAt)}.</p> : null}
                {registryConfig.address ? (
                  <p className="small muted">
                    On chain in the{" "}
                    <a href={addressUrl(registryConfig.address)} target="_blank" rel="noopener noreferrer">
                      Kept registry
                    </a>
                    , readable by any app.
                  </p>
                ) : null}
                <p className="small kept-aside-links">
                  <Link href="/kept/check">Check any link</Link>
                  <span aria-hidden="true"> · </span>
                  <Link href={`/kept/team?address=${token.address}`}>Team tools</Link>
                </p>
              </section>
            ) : null}
            {verified ? (
              <section className="kept-aside-block" aria-labelledby="follow-title">
                <h2 id="follow-title" className="kept-aside-title">
                  Follow
                </h2>
                <p className="small muted kept-follow-lead">Hear the moment the team posts an update, a team or insider wallet sells {token.symbol}, read block by block, or a promise breaks. No account.</p>
                <FollowButton address={token.address} symbol={token.symbol} />
                <p className="small faint kept-follow-foot">
                  {followers ? `${followers} ${followers === 1 ? "browser follows" : "browsers follow"} ${token.symbol}. ` : null}
                  Or use the <a href={`/kept/${token.address}/feed.xml`}>feed</a>.
                </p>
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
            <KeptChecks address={token.address} symbol={token.symbol} verified={verified} />
            {launch ? <LaunchRules launch={launch} symbol={token.symbol} pools={launches.length} /> : null}
            {verified ? (
              <>
                {updates.length ? (
                  <section className="kept-token-section" aria-labelledby="updates-title">
                    <h2 id="updates-title" className="section-title">
                      Team updates
                    </h2>
                    <div className="kept-updates">
                      {updates.map((u) => {
                        const rec = u.recordId ? getRecord(db, u.recordId) : null;
                        return (
                          <article key={u.id} className="kept-update" id={`update-${u.id}`}>
                            <header className="kept-update-head">
                              <h3 className="kept-update-title">{u.statement.title}</h3>
                              <span className="small faint">{dayTime(u.statement.at)}</span>
                            </header>
                            <p className="kept-update-body">{u.statement.body}</p>
                            <footer className="kept-update-foot">
                              <span className="kept-signed">Signed by the team</span>
                              <SignatureCheck statement={u.statement} signature={u.signature} />
                              {rec?.sealed ? (
                                <Link href={`/verify?hour=${rec.hour}&leaf=${rec.leaf}#tool-title`} prefetch={false} className="small">
                                  Sealed, check the proof
                                </Link>
                              ) : rec ? (
                                <span className="small faint">Sealed when this hour ends</span>
                              ) : null}
                            </footer>
                          </article>
                        );
                      })}
                    </div>
                  </section>
                ) : null}

                {wallets.length ? (
                  <section className="kept-token-section" aria-labelledby="wallets-title">
                    <h2 id="wallets-title" className="section-title">
                      Team wallets
                    </h2>
                    <p className="small muted kept-section-note">
                      Named by the team, or found by Kept on the chain at the launch: the wallet that created the token and wallets that got a share of it when it was made.
                      Every move of {token.symbol} in or out is read from the chain every few minutes, and a move into its trading pool shows as a sale.
                    </p>
                    <div className="kept-wallets">
                      {wallets.map((w) => (
                        <WalletCard key={w.id} w={w} symbol={token.symbol} decimals={decimals} />
                      ))}
                    </div>
                  </section>
                ) : null}

                {earlyBuyers.length ? (
                  <section className="kept-token-section" aria-labelledby="early-title">
                    <h2 id="early-title" className="section-title">
                      Early buyers, watched
                    </h2>
                    <p className="small muted kept-section-note">
                      Wallets that got a large share of {token.symbol} in the first minute of trading, found by Kept on the chain. They are not team wallets and the team did not
                      name them. Kept watches them so holders can see early selling.
                    </p>
                    <div className="kept-wallets">
                      {earlyBuyers.map((w) => (
                        <WalletCard key={w.id} w={w} symbol={token.symbol} decimals={decimals} />
                      ))}
                    </div>
                  </section>
                ) : null}

                <section className="kept-token-section" aria-labelledby="watch-title">
                  <h2 id="watch-title" className="section-title">
                    What Kept saw
                  </h2>
                  <p className="small muted kept-section-note">Team updates, team wallets sending {token.symbol} out, liquidity falling 30% or more within an hour, new copies of the token and broken promises. Followers hear of each one as it happens.</p>
                  {events.length ? <WatchList events={events} /> : <p className="muted">Nothing yet. Kept checks the chain and the market every few minutes.</p>}
                </section>
                <Radar threats={threats} name={token.name} />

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
                  {withdrawn.map((w) => (
                    <p key={w.promise} className="small muted kept-section-note">
                      A promise was withdrawn by Sigil on {day(w.at)}: {w.reason} Its periods no longer count in the score, and its records stay sealed.
                    </p>
                  ))}
                </section>
                <Bonds bonds={bonds} symbol={token.symbol} address={token.address} />

                {card ? (
                  <section className="kept-token-section" aria-labelledby="card-title">
                    <h2 id="card-title" className="section-title">
                      Kept card, {card.month}
                    </h2>
                    <KeptCard
                      data={{
                        token: card.token,
                        month: card.month,
                        daysVerified: card.daysVerified,
                        promises: card.promises,
                        updatesThisMonth: card.updatesThisMonth,
                        wallets: card.wallets.map((w) => ({ label: w.label, heldDays: w.heldDays })),
                        host: new URL(site.url).host,
                      }}
                    />
                  </section>
                ) : null}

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
                        {verifiedAt && !o.verified && Date.parse(o.firstSeenAt) > verifiedAt ? <span className="kept-copy-new">New since verified</span> : null}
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
                              {recordTitle(r.kind, r.record)}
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
