"use client";

// A verified team's own tools: official links, team wallets and signed updates, opened with its claim key.
// The key stays in this tab (sessionStorage) and signs every update right here, in the browser.

import { useEffect, useId, useState } from "react";
import Link from "next/link";
import { KEPT_UPDATE_BODY_MAX, KEPT_UPDATE_TITLE_MAX, keptKeyFingerprint, keptSigningKey, signKeptUpdate, type KeptUpdateStatement } from "@sigil/core";
import { keptCall } from "../call";
import { postBond } from "../keptwallet";

const CHAIN_ID = 4663;

type LinkKind = "website" | "x" | "github" | "discord" | "docs" | "app" | "contract" | "wallet" | "other";
const KINDS: [LinkKind, string][] = [
  ["website", "Website"],
  ["app", "App"],
  ["docs", "Docs"],
  ["x", "X"],
  ["discord", "Discord"],
  ["github", "GitHub"],
  ["contract", "Contract"],
  ["wallet", "Wallet"],
  ["other", "Other link"],
];

interface Link_ {
  id: string;
  kind: LinkKind;
  value: string;
  url: string | null;
  label: string;
}
interface Wallet {
  id: string;
  wallet: string;
  label: string;
  source: "team" | "chain";
}
interface Update {
  id: string;
  statement: KeptUpdateStatement;
  createdAt: string;
}
interface Threat {
  id: string;
  kind: "token" | "site" | "x";
  value: string;
  source: string;
  reports: number;
  firstSeen: number;
}
interface Bond {
  id: number;
  promiseId: string | null;
  amountText: string;
  until: number;
  state: "active" | "released" | "burn_pending" | "burned";
  tx: string;
}
interface V3 {
  clean: { clean: boolean; reasons: string[]; checks: { insiders: boolean; sell: boolean; contract: boolean }; since: string | null } | null;
  lines: { sell: string | null; xray: string | null; insiders: string | null };
  bonds: Bond[];
  bond: { address: string | null; sigil: string; chainId: number };
  threats: Threat[];
  promises: { id: string; text: string; hash: `0x${string}` }[];
  followers: number;
}
interface Opened {
  token: { address: string; name: string; symbol: string };
  links: Link_[];
  wallets: Wallet[];
  updates: Update[];
  v3?: V3;
}

const STORE = "sigil-kept-team";
const short = (a: string) => `${a.slice(0, 6)}...${a.slice(-4)}`;
const when = (iso: string) => new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "UTC" }) + " UTC";

function readStore(): { address: string; key: string } | null {
  try {
    const v = sessionStorage.getItem(STORE);
    return v ? JSON.parse(v) : null;
  } catch {
    return null;
  }
}
function writeStore(v: { address: string; key: string } | null) {
  try {
    if (v) sessionStorage.setItem(STORE, JSON.stringify(v));
    else sessionStorage.removeItem(STORE);
  } catch {
    /* the key then lives only in this page */
  }
}

function Notice({ error, done }: { error: string; done: string }) {
  return (
    <>
      {error ? (
        <p className="notice notice-error" role="alert">
          <span>{error}</span>
        </p>
      ) : null}
      {done ? (
        <p className="notice notice-success" role="status">
          <span>{done}</span>
        </p>
      ) : null}
    </>
  );
}

export function TeamDesk({ address: start }: { address: string }) {
  const uid = useId();
  const [address, setAddress] = useState(start);
  const [key, setKey] = useState("");
  const [opened, setOpened] = useState<Opened | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function open(a: string, k: string) {
    setBusy(true);
    setError("");
    try {
      const o = await keptCall<Opened>("/api/kept/team/open", { body: { address: a.trim(), key: k.trim() } });
      setOpened(o);
      writeStore({ address: o.token.address, key: k.trim() });
    } catch (err) {
      setError((err as Error).message);
      writeStore(null);
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    // A key opened earlier in this tab opens the tools again after a reload.
    void Promise.resolve().then(() => {
      const s = readStore();
      if (s && (!start || s.address === start.toLowerCase())) {
        setAddress(s.address);
        setKey(s.key);
        void open(s.address, s.key);
      }
    });
    // Once, when the page opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!opened) {
    return (
      <form
        className="kept-form kept-team-open"
        onSubmit={(e) => {
          e.preventDefault();
          void open(address, key);
        }}
      >
        <div className="kept-form-grid">
          <div className="field kept-form-wide">
            <label className="field-label" htmlFor={`${uid}-address`}>
              Token contract address
            </label>
            <input id={`${uid}-address`} className="input mono" value={address} onChange={(e) => setAddress(e.target.value)} placeholder="0x" spellCheck={false} autoComplete="off" required />
          </div>
          <div className="field kept-form-wide">
            <label className="field-label" htmlFor={`${uid}-key`}>
              Claim key
            </label>
            <input id={`${uid}-key`} type="password" className="input mono" value={key} onChange={(e) => setKey(e.target.value)} spellCheck={false} autoComplete="off" required />
            <p className="field-hint">The key shown once when you claimed the token. It stays in this tab and signs your updates here, in the browser.</p>
          </div>
        </div>
        <Notice error={error} done="" />
        <div className="form-actions">
          <button type="submit" className="button button-primary" disabled={busy}>
            {busy ? "Opening" : "Open your tools"}
          </button>
        </div>
      </form>
    );
  }

  return <Tools opened={opened} claimKey={key.trim()} onChange={setOpened} onClose={() => (writeStore(null), setOpened(null), setKey(""))} />;
}

function Tools({ opened, claimKey, onChange, onClose }: { opened: Opened; claimKey: string; onChange: (o: Opened) => void; onClose: () => void }) {
  const t = opened.token;
  const fingerprint = keptKeyFingerprint(keptSigningKey(claimKey).publicKey);
  return (
    <div className="kept-team">
      <div className="kept-team-head">
        <div>
          <p className="kept-team-name">
            {t.name} <span className="kept-token-ticker">{t.symbol}</span>
          </p>
          <p className="small muted">
            Signing key <code>{fingerprint}</code>. Every change checks your site file again.
          </p>
        </div>
        <div className="kept-team-head-actions">
          <Link href={`/kept/${t.address}`} className="button button-ghost">
            Your page
          </Link>
          <button type="button" className="button button-ghost" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
      {opened.v3 ? <HealthPanel opened={opened} v3={opened.v3} /> : null}
      <UpdatePanel opened={opened} claimKey={claimKey} onChange={onChange} />
      {opened.v3 ? <BondPanel opened={opened} v3={opened.v3} /> : null}
      {opened.v3 ? <RadarPanel opened={opened} v3={opened.v3} claimKey={claimKey} onChange={onChange} /> : null}
      <LinksPanel opened={opened} claimKey={claimKey} onChange={onChange} />
      <WalletsPanel opened={opened} claimKey={claimKey} onChange={onChange} />
    </div>
  );
}

type PanelProps = { opened: Opened; claimKey: string; onChange: (o: Opened) => void };

function UpdatePanel({ opened, claimKey, onChange }: PanelProps) {
  const uid = useId();
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");

  async function post(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    setDone("");
    try {
      const statement: KeptUpdateStatement = {
        v: 1,
        type: "sigil-kept-update",
        chainId: CHAIN_ID,
        token: opened.token.address,
        title: title.trim(),
        body: body.trim(),
        at: new Date().toISOString(),
        signingKey: keptSigningKey(claimKey).publicKey,
      };
      const signature = signKeptUpdate(claimKey, statement);
      const r = await keptCall<{ update: Update }>("/api/kept/team/updates", { body: { address: opened.token.address, key: claimKey, statement, signature } });
      onChange({ ...opened, updates: [r.update, ...opened.updates] });
      setTitle("");
      setBody("");
      setDone("Posted and signed. It is on your page now, and everyone following your token hears of it.");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="kept-team-panel" aria-labelledby={`${uid}-title`}>
      <h2 id={`${uid}-title`} className="kept-subtitle">
        Post an update
      </h2>
      <p className="muted small">Signed here with your key and sealed with the hour, so it can never be changed after. Followers get a notification.</p>
      <form className="kept-form" onSubmit={post}>
        <div className="field">
          <label className="field-label" htmlFor={`${uid}-t`}>
            Title
          </label>
          <input id={`${uid}-t`} className="input" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={KEPT_UPDATE_TITLE_MAX} required minLength={3} />
        </div>
        <div className="field">
          <label className="field-label" htmlFor={`${uid}-b`}>
            Update
          </label>
          <textarea id={`${uid}-b`} className="textarea" rows={5} value={body} onChange={(e) => setBody(e.target.value)} maxLength={KEPT_UPDATE_BODY_MAX} required />
          <p className="field-hint">
            {body.length} of {KEPT_UPDATE_BODY_MAX.toLocaleString("en-US")} characters. Plain text.
          </p>
        </div>
        <Notice error={error} done={done} />
        <div className="form-actions">
          <button type="submit" className="button button-primary" disabled={busy}>
            {busy ? "Signing" : "Sign and post"}
          </button>
        </div>
      </form>
      {opened.updates.length ? (
        <ul className="kept-team-list">
          {opened.updates.slice(0, 5).map((u) => (
            <li key={u.id}>
              <span className="kept-team-list-main">{u.statement.title}</span>
              <span className="small faint">{when(u.createdAt)}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

function LinksPanel({ opened, claimKey, onChange }: PanelProps) {
  const uid = useId();
  const [kind, setKind] = useState<LinkKind>("website");
  const [value, setValue] = useState("");
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");
  const address = kind === "contract" || kind === "wallet";

  async function change(body: { add?: { kind: LinkKind; value: string; label: string }[]; remove?: string[] }) {
    setBusy(true);
    setError("");
    setDone("");
    try {
      const r = await keptCall<{ links: Link_[] }>("/api/kept/team/links", { body: { address: opened.token.address, key: claimKey, ...body } });
      onChange({ ...opened, links: r.links });
      if (body.add) {
        setValue("");
        setLabel("");
        setDone("Added to your official links.");
      } else setDone("Removed.");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="kept-team-panel" aria-labelledby={`${uid}-title`}>
      <h2 id={`${uid}-title`} className="kept-subtitle">
        Official links
      </h2>
      <p className="muted small">Your website, X and GitHub from the claim are official already. Add the rest: app, docs, Discord, other contracts. Anyone can check a link against this list.</p>
      {opened.links.length ? (
        <ul className="kept-team-list">
          {opened.links.map((l) => (
            <li key={l.id}>
              <span className="kept-team-list-kind">{KINDS.find(([k]) => k === l.kind)?.[1]}</span>
              <span className="kept-team-list-main">
                {l.label} <code>{l.url ? l.value : short(l.value)}</code>
              </span>
              <button type="button" className="text-button" disabled={busy} onClick={() => void change({ remove: [l.id] })}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <form
        className="kept-form kept-team-row"
        onSubmit={(e) => {
          e.preventDefault();
          void change({ add: [{ kind, value: value.trim(), label: label.trim() }] });
        }}
      >
        <div className="field">
          <label className="field-label" htmlFor={`${uid}-k`}>
            Kind
          </label>
          <select id={`${uid}-k`} className="select" value={kind} onChange={(e) => setKind(e.target.value as LinkKind)}>
            {KINDS.map(([k, name]) => (
              <option key={k} value={k}>
                {name}
              </option>
            ))}
          </select>
        </div>
        <div className="field kept-team-grow">
          <label className="field-label" htmlFor={`${uid}-v`}>
            {address ? "Address" : "Link"}
          </label>
          <input id={`${uid}-v`} className={`input${address ? " mono" : ""}`} value={value} onChange={(e) => setValue(e.target.value)} placeholder={address ? "0x" : "https://"} spellCheck={false} autoComplete="off" required />
        </div>
        <div className="field">
          <label className="field-label" htmlFor={`${uid}-l`}>
            Name <span className="faint">(optional)</span>
          </label>
          <input id={`${uid}-l`} className="input" value={label} onChange={(e) => setLabel(e.target.value)} maxLength={60} placeholder={address ? "Staking contract" : "Community"} />
        </div>
        <div className="form-actions">
          <button type="submit" className="button button-primary" disabled={busy}>
            Add
          </button>
        </div>
      </form>
      <Notice error={error} done={done} />
    </section>
  );
}

function WalletsPanel({ opened, claimKey, onChange }: PanelProps) {
  const uid = useId();
  const [wallet, setWallet] = useState("");
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");

  async function change(body: { add?: { wallet: string; label: string }[]; remove?: string[] }) {
    setBusy(true);
    setError("");
    setDone("");
    try {
      const r = await keptCall<{ wallets: Wallet[] }>("/api/kept/team/wallets", { body: { address: opened.token.address, key: claimKey, ...body } });
      onChange({ ...opened, wallets: r.wallets });
      if (body.add) {
        setWallet("");
        setLabel("");
        setDone("Named. Its moves from the last week show on your page within a few minutes.");
      } else setDone("Removed.");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="kept-team-panel" aria-labelledby={`${uid}-title`}>
      <h2 id={`${uid}-title`} className="kept-subtitle">
        Team wallets
      </h2>
      <p className="muted small">Name the wallets that hold your team&apos;s tokens. Every move of {opened.token.symbol} in or out is read from the chain and shown in public, and followers hear when one sends tokens out. Kept also finds wallets on the chain around your launch; those stay listed, and naming one gives it your name.</p>
      {opened.wallets.length ? (
        <ul className="kept-team-list">
          {opened.wallets.map((w) => (
            <li key={w.id}>
              <span className="kept-team-list-main">
                {w.label} <code>{short(w.wallet)}</code>
              </span>
              {w.source === "chain" ? (
                <span className="small faint">Found on chain</span>
              ) : (
                <button type="button" className="text-button" disabled={busy} onClick={() => void change({ remove: [w.id] })}>
                  Remove
                </button>
              )}
            </li>
          ))}
        </ul>
      ) : null}
      <form
        className="kept-form kept-team-row"
        onSubmit={(e) => {
          e.preventDefault();
          void change({ add: [{ wallet: wallet.trim(), label: label.trim() }] });
        }}
      >
        <div className="field kept-team-grow">
          <label className="field-label" htmlFor={`${uid}-w`}>
            Wallet
          </label>
          <input id={`${uid}-w`} className="input mono" value={wallet} onChange={(e) => setWallet(e.target.value)} placeholder="0x" spellCheck={false} autoComplete="off" required />
        </div>
        <div className="field">
          <label className="field-label" htmlFor={`${uid}-n`}>
            Name
          </label>
          <input id={`${uid}-n`} className="input" value={label} onChange={(e) => setLabel(e.target.value)} maxLength={40} placeholder="Team" required minLength={2} />
        </div>
        <div className="form-actions">
          <button type="submit" className="button button-primary" disabled={busy}>
            Add
          </button>
        </div>
      </form>
      <Notice error={error} done={done} />
    </section>
  );
}

// ---------------------------------------------------------------- Kept v3: health, bonds, the radar

function HealthPanel({ opened, v3 }: { opened: Opened; v3: V3 }) {
  const uid = useId();
  const c = v3.clean;
  return (
    <section className="kept-team-panel" aria-labelledby={`${uid}-title`}>
      <h2 id={`${uid}-title`} className="kept-subtitle">
        Your token&apos;s health
      </h2>
      <p className="small muted">What anyone sees before they buy {opened.token.symbol}, read again every day. {v3.followers ? `${v3.followers} ${v3.followers === 1 ? "browser follows" : "browsers follow"} your token.` : ""}</p>
      {c ? (
        <div className="kept-clean" data-clean={c.clean}>
          <p className="kept-clean-title">{c.clean ? "Clean supply" : "Not clean yet"}</p>
          <ul className="kept-clean-checks">
            <li data-ok={c.checks.insiders}>No hidden insider supply</li>
            <li data-ok={c.checks.sell}>Sellable, low tax</li>
            <li data-ok={c.checks.contract}>No owner traps</li>
          </ul>
          {!c.clean && c.reasons.length ? <p className="small muted">{c.reasons.join(" ")} Name your team wallets above so they count as disclosed.</p> : null}
        </div>
      ) : (
        <p className="small muted">The first checks run within the hour.</p>
      )}
      <ul className="kept-team-lines small">
        {v3.lines.sell ? <li>{v3.lines.sell}</li> : null}
        {v3.lines.xray ? <li>{v3.lines.xray}</li> : null}
        {v3.lines.insiders ? <li>{v3.lines.insiders}</li> : null}
      </ul>
    </section>
  );
}

function BondPanel({ opened, v3 }: { opened: Opened; v3: V3 }) {
  const uid = useId();
  const [promise, setPromise] = useState(v3.promises[0]?.id ?? "");
  const [amount, setAmount] = useState("1000000");
  const [days, setDays] = useState("90");
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState("");
  const [error, setError] = useState("");
  const [done, setDone] = useState("");
  const chosen = v3.promises.find((p) => p.id === promise);

  async function post(e: React.FormEvent) {
    e.preventDefault();
    if (!v3.bond.address || !chosen) return;
    setBusy(true);
    setError("");
    setDone("");
    try {
      const n = Number(days);
      if (!Number.isFinite(n) || n < 1 || n > 730) throw new Error("A bond runs from 1 to 730 days.");
      const tx = await postBond({ bond: v3.bond.address, sigil: v3.bond.sigil, token: opened.token.address, promiseHash: chosen.hash, amount, until: new Date(Date.now() + n * 86_400_000), onStep: setStep });
      setDone(`Bond posted (${short(tx)}). It shows on your page within two minutes.`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
      setStep("");
    }
  }

  return (
    <section className="kept-team-panel" aria-labelledby={`${uid}-title`}>
      <h2 id={`${uid}-title`} className="kept-subtitle">
        Kept Bond
      </h2>
      <p className="small muted">Lock SIGIL behind one of your promises, from your own wallet. Kept it to the end and it comes back; break it and it is burned after a public two-day wait.</p>
      {v3.bonds.length ? (
        <ul className="kept-bonds">
          {v3.bonds.map((b) => (
            <li key={b.id} className="kept-bond">
              <span className="kept-bond-amount">{b.amountText} SIGIL</span>
              <span className="small muted">
                {b.state === "active" ? "Locked" : b.state === "released" ? "Returned" : b.state === "burned" ? "Burned" : "Burn pending"} until {new Date(b.until).toLocaleDateString("en-GB")}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      {!v3.bond.address ? (
        <p className="small muted">Bonds open soon.</p>
      ) : !v3.promises.length ? (
        <p className="small muted">Add a promise first; a bond is always behind one.</p>
      ) : (
        <form className="kept-form kept-team-row" onSubmit={post}>
          <div className="field kept-team-grow">
            <label className="field-label">Promise</label>
            <select className="input" value={promise} onChange={(e) => setPromise(e.target.value)}>
              {v3.promises.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.text.slice(0, 90)}
                </option>
              ))}
            </select>
          </div>
          <div className="field kept-team-grow">
            <label className="field-label">SIGIL to lock</label>
            <input className="input mono" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ""))} />
          </div>
          <div className="field">
            <label className="field-label">For how many days</label>
            <input className="input mono" inputMode="numeric" value={days} onChange={(e) => setDays(e.target.value.replace(/[^0-9]/g, ""))} />
          </div>
          <div className="form-actions">
            <button type="submit" className="button button-primary" disabled={busy || !amount}>
              {busy ? step || "Waiting for your wallet" : "Bond SIGIL"}
            </button>
          </div>
          <Notice error={error} done={done} />
        </form>
      )}
    </section>
  );
}

const THREAT: Record<Threat["kind"], string> = { token: "Copy token", site: "Lookalike site", x: "Lookalike X account" };

function RadarPanel({ opened, v3, claimKey, onChange }: { opened: Opened; v3: V3; claimKey: string; onChange: (o: Opened) => void }) {
  const uid = useId();
  const [handle, setHandle] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");

  async function change(body: { handle?: string; dismiss?: string }) {
    setBusy(true);
    setError("");
    setDone("");
    try {
      const r = await keptCall<{ threats: Threat[] }>("/api/kept/team/threats", { body: { address: opened.token.address, key: claimKey, ...body } });
      onChange({ ...opened, v3: { ...v3, threats: r.threats } });
      setDone(body.handle ? "Reported. It shows on your page and the extension marks it for everyone." : "Dismissed.");
      setHandle("");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="kept-team-panel" aria-labelledby={`${uid}-title`}>
      <h2 id={`${uid}-title`} className="kept-subtitle">
        Threat radar
      </h2>
      <p className="small muted">Copy tokens, lookalike sites and fake X accounts pretending to be {opened.token.name}. Kept finds copies every hour; the Sigil extension flags fake accounts as people meet them.</p>
      {v3.threats.length ? (
        <ul className="kept-radar">
          {v3.threats.map((t) => (
            <li key={t.id} className="kept-radar-item">
              <span className="kept-radar-kind">{THREAT[t.kind]}</span>
              <span className="kept-radar-value">{t.kind === "x" ? `@${t.value}` : t.value}</span>
              {!t.id.startsWith("copy:") ? (
                <button type="button" className="text-button" disabled={busy} onClick={() => change({ dismiss: t.id })}>
                  Not a threat
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="small muted">Nothing on the radar.</p>
      )}
      <form
        className="kept-form kept-team-row"
        onSubmit={(e) => {
          e.preventDefault();
          if (handle.trim()) void change({ handle });
        }}
      >
        <div className="field kept-team-grow">
          <label className="field-label">Report a fake X account</label>
          <input className="input" placeholder="@fakehandle" value={handle} onChange={(e) => setHandle(e.target.value)} />
        </div>
        <div className="form-actions">
          <button type="submit" className="button button-primary" disabled={busy || !handle.trim()}>
            Report
          </button>
        </div>
        <Notice error={error} done={done} />
      </form>
    </section>
  );
}
