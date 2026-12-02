"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import {
  describeDisclosure,
  describeHistoryParams,
  describeProofQuestion,
  historyParamsProblem,
  historyParts,
  HISTORY_UNITS,
  type HistoryParams,
  type HistoryUnit,
  disclosureParts,
  draftZkClaim,
  describeZkClaim,
  proofQuestionParts,
  proofRequestExpired,
  zkRequestFor,
  type ProofQuestion,
  fieldDate,
  fieldNumber,
  memoryFields,
  ONE_OF_SIZE,
  signingFingerprint,
  verifyCertificate,
  zkClaimParts,
  type CertificateResult,
  type LifeCertificate,
  type ZkRequest,
} from "@sigil/core";
import { stageShare, stageText, type ZkProgress } from "@/zk/client";
import { CertificateIcon, ImportIcon, SealIcon, ShareIcon } from "@/components/icons";
import { formatDate, formatDateTime, plural } from "@/lib/format";
import { siteRoots } from "@/lib/roots";
import * as life from "../lifeOps";
import * as disclose from "../discloseOps";
import * as shared from "../scoreOps";
import { errorText, useVault } from "../context";
import { CopyButton, download, Empty, Fingerprint, Notice, PlateHead, Quiet } from "../ui";

export function ProofTab() {
  const { api, vault, data, update } = useVault();
  const [cert, setCert] = useState<LifeCertificate | null>(null);
  const [check, setCheck] = useState<CertificateResult | null>(null);
  const [link, setLink] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const origin = typeof window !== "undefined" ? window.location.origin : "";

  const act = async (name: string, fn: () => Promise<void>) => {
    setBusy(name);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  const s = cert?.body.summary;
  const asking = data.proofRequests.filter((r) => r.state === "waiting" && r.request && !proofRequestExpired(r.request)).length;

  return (
    <div className="proof">
      <div className="panel-header">
        <h2 className="panel-title">Proof of a real life</h2>
        <p className="small muted">A certificate that this vault has a long, continuous sealed history, without a word of what is in it.</p>
      </div>
      {error ? <Notice kind="error">{error}</Notice> : null}
      {asking ? (
        <Notice>
          {asking === 1 ? "An app asks you a question" : `${asking} apps ask you a question`}, to be answered with a proof. <a href="#requests">See the request</a>.
        </Notice>
      ) : null}

      <div className="proof-facts">
        <div className="proof-fact">
          <span className="proof-fact-number">{data.presence.total}</span>
          <span className="proof-fact-label">{data.presence.total === 1 ? "hour" : "hours"} with your vault open</span>
        </div>
        <div className="proof-fact">
          <span className="proof-fact-number">{data.presence.sealed}</span>
          <span className="proof-fact-label">sealed so far</span>
        </div>
        <div className="proof-fact">
          <span className="proof-fact-number">{data.certificates.length}</span>
          <span className="proof-fact-label">{data.certificates.length === 1 ? "certificate" : "certificates"} shared by link</span>
        </div>
      </div>

      <p className="small muted">
        While this vault is open, your browser signs one short statement each hour with a key made from your vault key: this vault was open in this hour. Sigil checks the
        signature and puts it in that hour&apos;s seal. A certificate gathers those hours with their proofs and is signed by the same key.
      </p>
      {data.signKey ? (
        <p className="small faint">
          Signing key fingerprint <Fingerprint value={signingFingerprint(data.signKey)} />
        </p>
      ) : null}

      <div className="row">
        <button
          type="button"
          className="button button-primary"
          disabled={!!busy || data.presence.total === 0}
          onClick={() =>
            void act("make", async () => {
              setLink(null);
              const c = await life.makeCertificate(api, vault);
              setCert(c);
              setCheck(await verifyCertificate(c, { published: siteRoots() }));
            })
          }
        >
          <CertificateIcon /> {busy === "make" ? "Building" : "Make a certificate"}
        </button>
      </div>
      {data.presence.total === 0 ? (
        <Empty icon={<SealIcon />} title="Nothing sealed yet">
          Each hour your vault is open is sealed once that hour is over. Come back after an hour to make the first certificate; the longer you keep using the vault, the more
          it shows.
        </Empty>
      ) : null}

      {cert && s ? (
        <section className="certificate subpanel" aria-label="Certificate" data-ok={check?.ok ? "true" : "false"} data-testid="certificate">
          <div className="certificate-head">
            <span className="certificate-mark" aria-hidden="true">
              <CertificateIcon />
            </span>
            <div>
              <p className="eyebrow">Life certificate</p>
              <p className="certificate-title">
                {s.continuousMonths > 0 ? `${plural(s.continuousMonths, "month")} of continuous sealed history` : `${plural(s.continuousDays, "day")} of continuous sealed history`}
              </p>
            </div>
          </div>
          <dl className="certificate-facts">
            <div>
              <dt>First seal</dt>
              <dd>{formatDateTime(s.from)}</dd>
            </div>
            <div>
              <dt>Last seal</dt>
              <dd>{formatDateTime(s.to)}</dd>
            </div>
            <div>
              <dt>Hours with activity</dt>
              <dd>{s.activeHours}</dd>
            </div>
            <div>
              <dt>Days with activity</dt>
              <dd>{s.activeDays}</dd>
            </div>
            <div>
              <dt>Longest gap</dt>
              <dd>{s.longestGapHours < 48 ? plural(s.longestGapHours, "hour") : plural(Math.floor(s.longestGapHours / 24), "day")}</dd>
            </div>
            <div>
              <dt>Issued</dt>
              <dd>{formatDate(cert.body.issuedAt)}</dd>
            </div>
          </dl>
          {check ? (
            <ul className="proof-steps certificate-checks">
              {check.checks.map((c) => (
                <li key={c.name} data-ok={c.ok ? "true" : "false"}>
                  {c.detail}
                </li>
              ))}
            </ul>
          ) : null}
          <div className="row">
            <button type="button" className="button button-small" onClick={() => download(`sigil-life-certificate-${cert.body.issuedAt.slice(0, 10)}.json`, JSON.stringify(cert, null, 2))}>
              <ImportIcon /> Download
            </button>
            <button
              type="button"
              className="button button-small"
              disabled={!!busy}
              onClick={() =>
                void act("share", async () => {
                  const id = await life.publishCertificate(api, cert);
                  setLink(life.certificateLink(origin, id));
                  update((d) => ({
                    ...d,
                    certificates: [{ id, size: JSON.stringify(cert).length, summary: { from: s.from, to: s.to, activeHours: s.activeHours, activeDays: s.activeDays, continuousMonths: s.continuousMonths }, createdAt: new Date().toISOString() }, ...d.certificates],
                  }));
                })
              }
            >
              <ShareIcon /> {busy === "share" ? "Publishing" : "Make a share link"}
            </button>
          </div>
          {link ? (
            <div className="certificate-link">
              <code className="mono small" data-testid="certificate-link">
                {link}
              </code>
              <CopyButton text={link} />
            </div>
          ) : null}
          <p className="small faint">
            What it proves: whoever could open this vault signed in each listed hour, and the site sealed it then. It does not say who that is. More on the{" "}
            <Link href="/verify#certificate">verify page</Link>.
          </p>
        </section>
      ) : null}

      {data.certificates.length ? (
        <>
          <h3 className="settings-heading">Shared by link</h3>
          <ul className="list">
            {data.certificates.map((c) => (
              <li key={c.id} className="list-row">
                <div className="list-row-main">
                  <p className="list-row-title">
                    <CertificateIcon /> {formatDate(c.summary.from)} to {formatDate(c.summary.to)}
                  </p>
                  <p className="list-row-meta">
                    {plural(c.summary.activeDays, "day")} with activity, {plural(c.summary.continuousMonths, "month")} continuous. Published {formatDateTime(c.createdAt)}.
                  </p>
                </div>
                <div className="list-row-actions">
                  <CopyButton text={life.certificateLink(origin, c.id)} label="Copy link" />
                  <button
                    type="button"
                    className="button button-small button-ghost"
                    disabled={!!busy}
                    onClick={() =>
                      void act("down-" + c.id, async () => {
                        await life.unpublishCertificate(api, c.id);
                        update((d) => ({ ...d, certificates: d.certificates.filter((x) => x.id !== c.id) }));
                      })
                    }
                  >
                    Take down
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </>
      ) : null}

      <ProveSection />
      <RequestsSection />
      <SharedScoresSection />
    </div>
  );
}

// ---------------------------------------------------------------- proving one fact

type Mode = "date" | "number" | "oneOf" | "space" | "field" | "length" | "continuity";
type DateRule = "age" | "before" | "after";
type NumberRule = "atLeast" | "atMost" | "between";

const HIDDEN_MODES: { id: Mode; label: string; lead: string }[] = [
  { id: "date", label: "A date or an age", lead: "That a date in a memory, such as a birth date, is before or after a day, or more than a number of years ago. The date itself stays hidden." },
  { id: "number", label: "A number", lead: "That a number in a memory, such as an income or a score, is at least, at most or between numbers you choose. The number stays hidden." },
  { id: "oneOf", label: "One of a list", lead: "That a line of a memory, such as a country, is one of a list you write, without showing which one." },
  { id: "space", label: "A team space", lead: "That this vault is a member of a team space now, without showing which member it is or since when." },
];

const SHOWN_MODES: { id: Mode; label: string; lead: string }[] = [
  { id: "field", label: "One field", lead: "One line of one memory, such as Nationality: ..., shown with nothing else from the memory." },
];

const HISTORY_MODES: { id: Mode; label: string; lead: string }[] = [
  {
    id: "length",
    label: "History length",
    lead: "That this vault has sealed history going back at least as long as you choose. One sealed hour from before that day is shown: the latest one, never your first.",
  },
  {
    id: "continuity",
    label: "A continuous life",
    lead: "That you kept this vault through the months you choose, active in enough of them, with no long gap. A short chain of sealed hours is shown, never more than the gap apart, and never your first.",
  },
];

const UNIT_WORDS: Record<HistoryUnit, string> = { days: "Days", months: "Months", years: "Years" };

const today = () => new Date().toISOString().slice(0, 10);

function seconds(ms: number): string {
  const s = ms / 1000;
  return s < 10 ? `${s.toFixed(1)} seconds` : `${Math.round(s)} seconds`;
}

/** Proves one fact, signed by this vault and sealed with the hour, without showing anything else. */
function ProveSection() {
  const { api, vault, data, update } = useVault();
  const [mode, setMode] = useState<Mode>("field");
  const [memoryId, setMemoryId] = useState("");
  const [field, setField] = useState(0);
  const [years, setYears] = useState(18);
  const [dateRule, setDateRule] = useState<DateRule>("age");
  const [day, setDay] = useState("2000-01-01");
  const [numberRule, setNumberRule] = useState<NumberRule>("atLeast");
  const [low, setLow] = useState("");
  const [high, setHigh] = useState("");
  const [list, setList] = useState("");
  const [spaceId, setSpaceId] = useState("");
  const [amount, setAmount] = useState(2);
  const [unit, setUnit] = useState<HistoryUnit>("years");
  const [kept, setKept] = useState(24);
  const [active, setActive] = useState(20);
  const [gap, setGap] = useState(45);
  const [busy, setBusy] = useState<string | null>(null);
  const [progress, setProgress] = useState<ZkProgress | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const [made, setMade] = useState<{ id: string; ms: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [links, setLinks] = useState<Record<string, string>>({});
  const origin = typeof window !== "undefined" ? window.location.origin : "";

  const memories = useMemo(() => data.memories.filter((m) => m.source.kind !== "brief" && m.source.kind !== "profile" && m.source.kind !== "style").slice(0, 300), [data.memories]);
  const memory = memories.find((m) => m.id === memoryId) ?? null;
  const all = memory ? memoryFields(memory).map((f, i) => ({ f, i })) : [];
  const usable = (m: Mode, fs: typeof all) =>
    m === "date"
      ? fs.filter((x) => x.f.name !== "Written" && fieldDate(x.f.value))
      : m === "number"
        ? fs.filter((x) => x.f.name !== "Written" && x.f.name !== "Title" && fieldNumber(x.f.value))
        : m === "oneOf"
          ? fs.filter((x) => x.f.name !== "Written")
          : fs;
  const fields = usable(mode, all);
  const chosen = all.find((x) => x.i === field)?.f ?? null;
  const spaces = data.spaces.filter((s) => s.me.acceptedAt && s.folder);
  const waiting = data.disclosures.some((d) => d.proof && !d.proof.anchor);
  const options = list
    .split(/\n|,/)
    .map((o) => o.trim())
    .filter(Boolean);
  const hidden = mode === "date" || mode === "number" || mode === "oneOf" || mode === "space";
  const lead = [...HIDDEN_MODES, ...SHOWN_MODES, ...HISTORY_MODES].find((m) => m.id === mode)!.lead;
  const historyClaim: HistoryParams | null =
    mode === "length" ? { kind: "history", amount, unit } : mode === "continuity" ? { kind: "continuity", months: kept, activeMonths: active, maxGapDays: gap } : null;
  const historyProblem = historyClaim ? historyParamsProblem(historyClaim) : null;

  // A proof is complete once its hour is sealed: look again now and then while one waits.
  useEffect(() => {
    if (!waiting) return;
    let alive = true;
    const t = window.setInterval(async () => {
      for (const d of data.disclosures.filter((x) => x.proof && !x.proof.anchor)) {
        try {
          const next = await disclose.complete(api, vault, d);
          if (alive && next.proof?.anchor) update((x) => ({ ...x, disclosures: x.disclosures.map((y) => (y.id === next.id ? next : y)) }));
        } catch {
          // The next look tries again.
        }
      }
    }, 3000);
    return () => {
      alive = false;
      window.clearInterval(t);
    };
  }, [api, vault, data.disclosures, waiting, update]);

  // The seconds shown while a proof is being made.
  useEffect(() => {
    if (busy !== "make" || !hidden) return;
    const t = window.setInterval(() => setElapsed((e) => e + 250), 250);
    return () => window.clearInterval(t);
  }, [busy, hidden]);

  /** The request for a hidden value, from the form. Throws a plain sentence when something is missing. */
  const request = (): ZkRequest => {
    if (!memory || !chosen) throw new Error("Choose a memory and a line of it.");
    if (mode === "date") return dateRule === "age" ? { kind: "date", field: chosen.name, value: chosen.value, years, on: today() } : { kind: "date", field: chosen.name, value: chosen.value, [dateRule]: day };
    if (mode === "number") {
      if (numberRule === "between" && (!low.trim() || !high.trim())) throw new Error("Write both numbers.");
      return { kind: "number", field: chosen.name, value: chosen.value, min: numberRule === "atMost" ? null : low, max: numberRule === "atLeast" ? null : numberRule === "atMost" ? low : high };
    }
    if (options.length === 0) throw new Error("Write the list, one entry per line.");
    if (options.length > ONE_OF_SIZE) throw new Error(`A list has at most ${ONE_OF_SIZE} entries.`);
    return { kind: "oneOf", field: chosen.name, value: chosen.value, options };
  };

  // The claim in words before it is made, and what it keeps back.
  let preview: { text: string; shown: string[]; hidden: string[] } | null = null;
  if (mode === "date" || mode === "number" || mode === "oneOf") {
    try {
      const c = draftZkClaim(request());
      preview = { text: describeZkClaim(c), ...zkClaimParts(c) };
    } catch {
      preview = null;
    }
  } else if (mode === "space") {
    const sp = spaces.find((x) => x.id === spaceId);
    if (sp) preview = { text: `Member of the team space ${sp.name}`, ...zkClaimParts({ kind: "spaceMember", space: sp.id, label: sp.name, epoch: sp.epoch, tag: "" }) };
  } else if (historyClaim && !historyProblem) preview = { text: describeHistoryParams(historyClaim), ...historyParts(historyClaim) };

  const make = async () => {
    setBusy("make");
    setError(null);
    setMade(null);
    setProgress(null);
    setElapsed(0);
    try {
      let view: disclose.DisclosureView;
      if (historyClaim) view = await disclose.proveSealedHistory(api, vault, historyClaim);
      else if (mode === "space") {
        const s = spaces.find((x) => x.id === spaceId);
        if (!s?.folder) throw new Error("Choose a team space.");
        view = await disclose.proveSpaceMember(api, vault, { id: s.id, name: s.name, epoch: s.epoch, raw: s.folder.raw }, setProgress);
      } else if (mode === "field") {
        if (!memory) throw new Error("Choose a memory.");
        view = await disclose.proveField(api, vault, memory, field, { kind: "field" });
      } else view = await disclose.proveHidden(api, vault, request(), setProgress);
      update((d) => ({ ...d, disclosures: [view, ...d.disclosures] }));
      if (view.ms !== undefined) setMade({ id: view.id, ms: view.ms });
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
      setProgress(null);
    }
  };

  const act = async (name: string, fn: () => Promise<void>) => {
    setBusy(name);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  const pick = (m: Mode) => {
    setMode(m);
    setMade(null);
    setField(usable(m, all)[0]?.i ?? 0);
  };

  const kinds = (group: typeof HIDDEN_MODES, label: string) => (
    <div className="segmented" role="group" aria-label={label}>
      {group.map((m) => (
        <button key={m.id} type="button" aria-pressed={mode === m.id} onClick={() => pick(m.id)}>
          {m.label}
        </button>
      ))}
    </div>
  );

  const ready =
    !busy &&
    ((!!historyClaim && !historyProblem) ||
      (mode === "space" && !!spaceId) ||
      (mode === "field" && !!memory) ||
      ((mode === "date" || mode === "number" || mode === "oneOf") && !!memory && fields.length > 0 && !!preview));

  return (
    <section className="subpanel plate prove" aria-labelledby="prove-title" id="prove">
      <PlateHead number="02" id="prove-title" title="Prove a fact" lead="One claim, signed by this vault and sealed with the hour, that shows nothing else. Anyone can check it on the verify page." />
      {error ? <Notice kind="error">{error}</Notice> : null}
      <p className="prove-group">
        <strong>The value stays hidden</strong> <span className="faint">A zero-knowledge proof, made on this device</span>
      </p>
      {kinds(HIDDEN_MODES, "Prove with the value hidden")}
      <p className="prove-group">
        <strong>Shown as written</strong> <span className="faint">Signed and sealed</span>
      </p>
      {kinds(SHOWN_MODES, "Prove by showing it")}
      <p className="prove-group">
        <strong>From your sealed history</strong> <span className="faint">A few sealed hours are shown, never the first</span>
      </p>
      {kinds(HISTORY_MODES, "Prove from your sealed history")}
      <p className="small muted prove-lead">{lead}</p>

      {mode === "field" || mode === "date" || mode === "number" || mode === "oneOf" ? (
        <div className="grid grid-2 prove-form">
          <div className="field">
            <label className="field-label" htmlFor="prove-memory">
              Memory
            </label>
            <select
              id="prove-memory"
              className="select"
              value={memoryId}
              onChange={(e) => {
                setMemoryId(e.target.value);
                const m = memories.find((x) => x.id === e.target.value);
                setField(usable(mode, m ? memoryFields(m).map((f, i) => ({ f, i })) : [])[0]?.i ?? 0);
              }}
            >
              <option value="">Choose a memory</option>
              {memories.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.title}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label className="field-label" htmlFor="prove-field">
              {mode === "date" ? "Date" : "Field"}
            </label>
            <select id="prove-field" className="select" value={field} onChange={(e) => setField(Number(e.target.value))} disabled={!memory}>
              {fields.map(({ f, i }) => (
                <option key={i} value={i}>
                  {mode === "date" ? f.name : mode === "field" ? `${f.name}: ${f.value.slice(0, 40)}` : f.name}
                </option>
              ))}
            </select>
            {memory && fields.length === 0 ? (
              <span className="field-hint">
                {mode === "date"
                  ? "This memory has no line with a date, like Born: 1990-04-02."
                  : mode === "number"
                    ? "This memory has no line with a number, like Income: 85,000."
                    : "This memory has no line to prove."}
              </span>
            ) : null}
          </div>

          {mode === "date" ? (
            <>
              <div className="field">
                <span className="field-label" id="prove-rule-label">
                  The claim
                </span>
                <div className="segmented prove-rule" role="group" aria-labelledby="prove-rule-label">
                  {(
                    [
                      ["age", "Age in years"],
                      ["before", "Before a day"],
                      ["after", "After a day"],
                    ] as const
                  ).map(([id, label]) => (
                    <button key={id} type="button" aria-pressed={dateRule === id} onClick={() => setDateRule(id)}>
                      {label}
                    </button>
                  ))}
                </div>
              </div>
              {dateRule === "age" ? (
                <div className="field">
                  <label className="field-label" htmlFor="prove-years">
                    At least this many years
                  </label>
                  <input id="prove-years" className="input" type="number" min={1} max={120} value={years} onChange={(e) => setYears(Math.min(120, Math.max(1, Number(e.target.value) || 1)))} />
                </div>
              ) : (
                <div className="field">
                  <label className="field-label" htmlFor="prove-day">
                    Day
                  </label>
                  <input id="prove-day" className="input" type="date" value={day} onChange={(e) => setDay(e.target.value)} />
                </div>
              )}
            </>
          ) : null}

          {mode === "number" ? (
            <>
              <div className="field">
                <span className="field-label" id="prove-nrule-label">
                  The claim
                </span>
                <div className="segmented prove-rule" role="group" aria-labelledby="prove-nrule-label">
                  {(
                    [
                      ["atLeast", "At least"],
                      ["atMost", "At most"],
                      ["between", "Between"],
                    ] as const
                  ).map(([id, label]) => (
                    <button key={id} type="button" aria-pressed={numberRule === id} onClick={() => setNumberRule(id)}>
                      {label}
                    </button>
                  ))}
                </div>
              </div>
              <div className={numberRule === "between" ? "prove-pair" : "field"}>
                <div className="field">
                  <label className="field-label" htmlFor="prove-low">
                    {numberRule === "between" ? "From" : "Number"}
                  </label>
                  <input id="prove-low" className="input" inputMode="decimal" value={low} onChange={(e) => setLow(e.target.value)} placeholder={numberRule === "atMost" ? "100000" : "50000"} />
                </div>
                {numberRule === "between" ? (
                  <div className="field">
                    <label className="field-label" htmlFor="prove-high">
                      To
                    </label>
                    <input id="prove-high" className="input" inputMode="decimal" value={high} onChange={(e) => setHigh(e.target.value)} placeholder="100000" />
                  </div>
                ) : null}
              </div>
            </>
          ) : null}

          {mode === "oneOf" ? (
            <div className="field prove-wide">
              <label className="field-label" htmlFor="prove-list">
                The list
              </label>
              <textarea id="prove-list" className="textarea" rows={4} value={list} onChange={(e) => setList(e.target.value)} placeholder={"Sweden\nNorway\nDenmark"} />
              <span className="field-hint">One per line, up to {ONE_OF_SIZE}. Capitals and spaces do not count. A list of one proves the line is exactly that.</span>
            </div>
          ) : null}
        </div>
      ) : null}

      {mode === "length" ? (
        <div className="grid grid-2 prove-form">
          <div className="field">
            <label className="field-label" htmlFor="prove-amount">
              At least
            </label>
            <input id="prove-amount" className="input" type="number" min={1} value={amount} onChange={(e) => setAmount(Math.max(1, Math.floor(Number(e.target.value) || 1)))} />
          </div>
          <div className="field">
            <label className="field-label" htmlFor="prove-unit">
              Counted in
            </label>
            <select id="prove-unit" className="select" value={unit} onChange={(e) => setUnit(e.target.value as HistoryUnit)}>
              {HISTORY_UNITS.map((u) => (
                <option key={u} value={u}>
                  {UNIT_WORDS[u]}
                </option>
              ))}
            </select>
          </div>
          {historyProblem ? <span className="field-hint prove-wide">{historyProblem}</span> : null}
        </div>
      ) : null}

      {mode === "continuity" ? (
        <div className="grid grid-2 prove-form">
          <div className="field">
            <label className="field-label" htmlFor="prove-kept">
              Kept for at least, in months
            </label>
            <input id="prove-kept" className="input" type="number" min={1} value={kept} onChange={(e) => setKept(Math.max(1, Math.floor(Number(e.target.value) || 1)))} />
          </div>
          <div className="field">
            <label className="field-label" htmlFor="prove-active">
              Months with activity, at least
            </label>
            <input id="prove-active" className="input" type="number" min={1} value={active} onChange={(e) => setActive(Math.max(1, Math.floor(Number(e.target.value) || 1)))} />
          </div>
          <div className="field">
            <label className="field-label" htmlFor="prove-gap">
              Longest gap, in days
            </label>
            <input id="prove-gap" className="input" type="number" min={1} value={gap} onChange={(e) => setGap(Math.max(1, Math.floor(Number(e.target.value) || 1)))} />
          </div>
          <div className="field">
            <span className="field-label">Sealed so far</span>
            <p className="small prove-sealed">{plural(data.presence.sealed, "hour")} with your vault open</p>
          </div>
          {historyProblem ? <span className="field-hint prove-wide">{historyProblem}</span> : null}
        </div>
      ) : null}

      {mode === "space" ? (
        spaces.length ? (
          <div className="field prove-form">
            <label className="field-label" htmlFor="prove-space">
              Team space
            </label>
            <select id="prove-space" className="select" value={spaceId} onChange={(e) => setSpaceId(e.target.value)}>
              <option value="">Choose a space</option>
              {spaces.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </div>
        ) : (
          <Quiet>This vault is in no team space yet.</Quiet>
        )
      ) : null}

      {preview ? (
        <div className="prove-preview" data-testid="prove-preview">
          <p className="eyebrow">The proof will say</p>
          <p className="prove-preview-claim">{preview.text}</p>
          <dl className="prove-parts">
            <div>
              <dt>Seen by anyone checking</dt>
              {preview.shown.map((x) => (
                <dd key={x}>{x}</dd>
              ))}
            </div>
            <div>
              <dt>Stays hidden</dt>
              {preview.hidden.map((x) => (
                <dd key={x}>{x}</dd>
              ))}
            </div>
          </dl>
        </div>
      ) : null}

      <div className="form-actions">
        <button type="button" className="button button-primary" disabled={!ready} onClick={() => void make()}>
          <SealIcon /> {busy === "make" ? (hidden ? "Proving" : "Signing") : "Make the proof"}
        </button>
      </div>

      {busy === "make" && hidden ? (
        <div className="prove-progress" role="status" aria-live="polite" data-testid="prove-progress">
          <div className="prove-progress-track" aria-hidden="true">
            <span style={{ width: `${Math.round(stageShare(progress) * 100)}%` }} />
          </div>
          <p className="small">
            {stageText(progress)} <span className="faint">{seconds(elapsed)}</span>
          </p>
        </div>
      ) : null}
      {made ? (
        <Notice kind="success">
          Proved on this device in {seconds(made.ms)}. The value never left it. The proof is complete once this hour is sealed.
        </Notice>
      ) : null}

      <p className="small faint">
        Who stands behind each claim: for a date, a number or a list, the comparison is computed in a zero-knowledge proof on this device and checked by anyone who opens it,
        but the value is what your memory says, committed and signed by your vault: nobody else has checked that it is true. A team space rests on this site&apos;s
        record of the space&apos;s key, and one field is shown as you wrote it. Sealed history rests on the site&apos;s seals, and on SigilSeal on chain where they are
        anchored: it is not a zero-knowledge proof, so the few hours it rests on are in the proof, each saying only that your vault was open then.
      </p>

      {data.disclosures.length ? (
        <ul className="list">
          {data.disclosures.map((d) => {
            const sealed = !!d.proof?.anchor;
            const zk = d.proof?.version === 2;
            const fromHistory = d.proof?.version === 3;
            const parts = d.proof && (zk || fromHistory) ? disclosureParts(d.proof) : null;
            const link = links[d.id] ?? (d.published ? disclose.proofLink(origin, d.id) : null);
            return (
              <li key={d.id} className="list-row" data-testid="proof-row" data-sealed={sealed ? "true" : "false"} data-zk={zk ? "true" : "false"} data-history={fromHistory ? "true" : "false"}>
                <div className="list-row-main">
                  <p className="list-row-title">
                    <SealIcon /> {d.proof ? describeDisclosure(d.proof) : "A proof that could not be opened"}
                  </p>
                  <p className="list-row-meta">
                    {zk ? "Zero-knowledge proof. " : ""}
                    {sealed ? "Sealed" : "Waiting for the seal of this hour"}. Made {formatDateTime(d.createdAt)}.
                  </p>
                  {parts && fromHistory ? <p className="list-row-meta prove-hidden-line">Shown: {parts.shown.join(". ")}.</p> : null}
                  {parts ? <p className="list-row-meta prove-hidden-line">Hidden: {parts.hidden.join(". ")}.</p> : null}
                  {link ? (
                    <code className="mono small" data-testid="proof-link">
                      {link}
                    </code>
                  ) : null}
                </div>
                <div className="list-row-actions">
                  {sealed && d.proof ? (
                    <>
                      <button type="button" className="button button-small" onClick={() => download(`sigil-proof-${d.id.slice(0, 8)}.json`, JSON.stringify(d.proof, null, 2))}>
                        <ImportIcon /> Download
                      </button>
                      {link ? (
                        <>
                          <CopyButton text={link} label="Copy link" />
                          <button
                            type="button"
                            className="button button-small button-ghost"
                            disabled={!!busy}
                            onClick={() =>
                              void act(d.id, async () => {
                                await disclose.unpublish(api, d.id);
                                setLinks((l) => {
                                  const { [d.id]: _gone, ...rest } = l;
                                  return rest;
                                });
                                update((x) => ({ ...x, disclosures: x.disclosures.map((y) => (y.id === d.id ? { ...y, published: false } : y)) }));
                              })
                            }
                          >
                            Take down
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="button button-small"
                          disabled={!!busy}
                          onClick={() =>
                            void act(d.id, async () => {
                              await disclose.publish(api, d);
                              setLinks((l) => ({ ...l, [d.id]: disclose.proofLink(origin, d.id) }));
                              update((x) => ({ ...x, disclosures: x.disclosures.map((y) => (y.id === d.id ? { ...y, published: true } : y)) }));
                            })
                          }
                        >
                          <ShareIcon /> Make a share link
                        </button>
                      )}
                    </>
                  ) : null}
                  <button
                    type="button"
                    className="button button-small button-ghost"
                    disabled={!!busy}
                    onClick={() =>
                      void act(d.id, async () => {
                        await disclose.remove(api, d.id);
                        update((x) => ({ ...x, disclosures: x.disclosures.filter((y) => y.id !== d.id) }));
                      })
                    }
                  >
                    Delete
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}

// ---------------------------------------------------------------- privacy scores shared with other owners

const LEVEL_WORDS: Record<string, string> = { light: "light reader", regular: "regular reader", heavy: "heavy reader" };

/** The privacy scores this vault shared: where each stands, its proof, and a way to withdraw it. */
function SharedScoresSection() {
  const { api, data, update } = useVault();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const origin = typeof window !== "undefined" ? window.location.origin : "";
  const list = data.sharedScores.filter((x) => x.state !== "replaced");

  // Where each stands changes on the site by itself (its hour is sealed, or 90 days pass): read it again when this opens.
  useEffect(() => {
    let alive = true;
    shared
      .myScores(api)
      .then((next) => alive && update((d) => ({ ...d, sharedScores: next })))
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [api, update]);

  return (
    <section className="subpanel plate prove prove-scores" aria-labelledby="scores-title" id="shared-scores">
      <PlateHead
        number="04"
        id="scores-title"
        title="Shared privacy scores"
        lead="An app's score from your own read log, shared as a proof so other owners learn how the app behaves. Only the score and its parts are shown, never your log."
      />
      {error ? <Notice kind="error">{error}</Notice> : null}
      {list.length === 0 ? (
        <Quiet>
          You have not shared a score. Open an app&apos;s privacy score under Apps or Agents and choose Share this score. Scores other owners shared are on{" "}
          <Link href="/scores">App scores</Link>.
        </Quiet>
      ) : (
        <ul className="list">
          {list.map((x) => {
            const links = shared.scoreLinks(origin, x);
            const where =
              x.state === "withdrawn"
                ? `Withdrawn ${x.endedAt ? formatDateTime(x.endedAt) : ""}. It no longer counts`
                : shared.counts(x)
                  ? "Counts on App scores"
                  : x.sealed
                    ? "No longer counts: it is more than 90 days old"
                    : "Waiting for the seal of this hour";
            return (
              <li key={x.id} className="list-row" data-testid="shared-score-row" data-state={x.state}>
                <div className="list-row-main">
                  <p className="list-row-title">
                    <SealIcon /> {x.app.name}: {x.score} of 100, {LEVEL_WORDS[x.level] ?? x.level}
                  </p>
                  <p className="list-row-meta">
                    Shared {formatDateTime(x.madeAt)}. {where}.
                  </p>
                </div>
                {x.state === "counted" ? (
                  <div className="list-row-actions">
                    <a className="button button-small" href={links.proof}>
                      Check the proof
                    </a>
                    <CopyButton text={links.proof} label="Copy link" />
                    <button
                      type="button"
                      className="button button-small button-ghost"
                      disabled={!!busy}
                      onClick={async () => {
                        setBusy(x.id);
                        setError(null);
                        try {
                          const next = await shared.withdrawScore(api, x.id);
                          update((d) => ({ ...d, sharedScores: next }));
                        } catch (err) {
                          setError(errorText(err));
                        } finally {
                          setBusy(null);
                        }
                      }}
                    >
                      Withdraw
                    </button>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

// ---------------------------------------------------------------- apps ask, the owner answers with a proof

const STATE_WORDS: Record<string, string> = {
  answered: "Answered with a proof",
  denied: "You said no",
  expired: "Expired before you answered",
};

/** Questions apps asked through the connector or the SDK, answered with a proof made here, or refused. */
function RequestsSection() {
  const { api, data, update } = useVault();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const expired = (r: disclose.ProofRequestView) => r.state === "expired" || (r.state === "waiting" && !!r.request && proofRequestExpired(r.request));
  const open = data.proofRequests.filter((r) => r.state === "waiting" && !expired(r));
  const done = data.proofRequests.filter((r) => r.state !== "waiting" || expired(r));

  return (
    <section className="subpanel plate prove prove-requests" aria-labelledby="requests-title" id="requests">
      <PlateHead
        number="03"
        id="requests-title"
        title="Proof requests"
        lead="Apps ask a question, and you answer with a proof made on this device, never the value. Or you say no. Every question and every answer is in your read log."
      />
      {error ? <Notice kind="error">{error}</Notice> : null}
      {open.length === 0 ? (
        <Quiet>No app is waiting for an answer. An app you connected asks with the request_proof tool of the connector, or with the Sigil SDK in a web page.</Quiet>
      ) : (
        <ul className="proof-requests">
          {open.map((r) => (
            <RequestCard key={r.id} view={r} />
          ))}
        </ul>
      )}
      {done.length ? (
        <>
          <h3 className="settings-heading">Answered, refused and expired</h3>
          <ul className="list">
            {done.map((r) => {
              const state = expired(r) ? "expired" : r.state;
              return (
                <li key={r.id} className="list-row" data-testid="proof-request-done" data-state={state}>
                  <div className="list-row-main">
                    <p className="list-row-title">{r.request ? describeProofQuestion(r.request.question) : "A request that could not be opened"}</p>
                    <p className="list-row-meta">
                      {r.appName ?? "An app no longer connected"}. {STATE_WORDS[state] ?? ""}
                      {r.decidedAt ? ` on ${formatDateTime(r.decidedAt)}` : state === "expired" ? ` on ${formatDateTime(r.expiresAt)}` : ""}.
                      {state === "answered" ? " The proof is kept in your list of proofs above." : ""}
                    </p>
                  </div>
                  <div className="list-row-actions">
                    <button
                      type="button"
                      className="button button-small button-ghost"
                      disabled={!!busy}
                      onClick={async () => {
                        setBusy(r.id);
                        setError(null);
                        try {
                          await disclose.removeRequest(api, r.id);
                          update((d) => ({ ...d, proofRequests: d.proofRequests.filter((x) => x.id !== r.id) }));
                        } catch (err) {
                          setError(errorText(err));
                        } finally {
                          setBusy(null);
                        }
                      }}
                    >
                      Remove
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        </>
      ) : null}
    </section>
  );
}

/** The lines of memories that could answer a question: dates for a date or an age, numbers for a number, any line for a list. */
function answeringLines(q: ProofQuestion, fields: { f: { name: string; value: string }; i: number }[]) {
  if (q.kind === "age" || q.kind === "date") return fields.filter((x) => x.f.name !== "Written" && fieldDate(x.f.value));
  if (q.kind === "number") return fields.filter((x) => x.f.name !== "Written" && x.f.name !== "Title" && fieldNumber(x.f.value));
  return fields.filter((x) => x.f.name !== "Written");
}

function RequestCard({ view }: { view: disclose.ProofRequestView }) {
  const { api, vault, data, update } = useVault();
  const q = view.request?.question ?? null;
  const memories = useMemo(() => data.memories.filter((m) => m.source.kind !== "brief" && m.source.kind !== "profile" && m.source.kind !== "style").slice(0, 300), [data.memories]);
  // A memory with a line of the name the app suggests is picked first.
  const fromHistory = q?.kind === "history" || q?.kind === "continuity";
  const hinted = useMemo(() => {
    if (!q || q.kind === "member" || q.kind === "history" || q.kind === "continuity" || !q.field) return "";
    const want = q.field.toLowerCase();
    return memories.find((m) => answeringLines(q, memoryFields(m).map((f, i) => ({ f, i }))).some((x) => x.f.name.toLowerCase() === want))?.id ?? "";
  }, [q, memories]);
  const [memoryId, setMemoryId] = useState(hinted);
  const memory = memories.find((m) => m.id === memoryId) ?? null;
  const lines = memory && q && q.kind !== "member" && !fromHistory ? answeringLines(q, memoryFields(memory).map((f, i) => ({ f, i }))) : [];
  const [line, setLine] = useState<number | null>(null);
  const hint = q && "field" in q ? q.field : null;
  const chosen = lines.find((x) => x.i === line) ?? (hint ? lines.find((x) => x.f.name.toLowerCase() === hint.toLowerCase()) : undefined) ?? lines[0] ?? null;
  const space = q?.kind === "member" ? data.spaces.find((s) => s.id === q.space && s.me.acceptedAt && s.folder) : undefined;
  const [busy, setBusy] = useState<string | null>(null);
  const [progress, setProgress] = useState<ZkProgress | null>(null);
  const [error, setError] = useState<string | null>(null);

  let preview: string | null = null;
  if (q && (q.kind === "history" || q.kind === "continuity")) preview = describeHistoryParams(q);
  else if (q && q.kind !== "member" && chosen) {
    try {
      preview = describeZkClaim(draftZkClaim(zkRequestFor(q, { field: chosen.f.name, value: chosen.f.value }, today())));
    } catch {
      preview = null;
    }
  } else if (q?.kind === "member" && space) preview = `Member of the team space ${space.name}`;
  const parts = q ? proofQuestionParts(q) : null;

  const run = async (name: string, fn: () => Promise<void>) => {
    setBusy(name);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
      setProgress(null);
    }
  };

  const answer = () =>
    run("answer", async () => {
      if (!q) throw new Error("This request could not be opened.");
      let input: disclose.RequestAnswer;
      if (q.kind === "history" || q.kind === "continuity") input = { history: true };
      else if (q.kind === "member") {
        if (!space?.folder) throw new Error("This vault is not in the team space the app asks about.");
        input = { space: { id: space.id, name: space.name, epoch: space.epoch, raw: space.folder.raw } };
      } else {
        if (!chosen) throw new Error("Choose a memory and the line that answers the question.");
        input = { field: chosen.f.name, value: chosen.f.value };
      }
      const out = await disclose.answerRequest(api, vault, data.apps, view, input, setProgress);
      update((d) => ({ ...d, proofRequests: d.proofRequests.map((x) => (x.id === view.id ? out.request : x)), disclosures: [out.disclosure, ...d.disclosures] }));
    });

  const deny = () =>
    run("deny", async () => {
      const next = await disclose.denyRequest(api, view);
      update((d) => ({ ...d, proofRequests: d.proofRequests.map((x) => (x.id === view.id ? next : x)) }));
    });

  const id = view.id.slice(0, 12);
  return (
    <li className="proof-request" data-testid="proof-request" data-state={view.state}>
      <p className="eyebrow">{view.appName ?? "An app no longer connected"} asks</p>
      <p className="prove-preview-claim" data-testid="request-question">
        {q ? describeProofQuestion(q) : "A request that could not be opened"}
      </p>
      {view.request ? (
        <p className="small" data-testid="request-purpose">
          <span className="faint">Why it asks</span> {view.request.purpose}
        </p>
      ) : (
        <p className="small muted">{view.problem}</p>
      )}
      <p className="small faint">
        Asked {formatDateTime(view.createdAt)}. It can be answered until {formatDateTime(view.expiresAt)}.
      </p>

      {fromHistory ? (
        <p className="small" data-testid="request-history">
          Answered from your sealed history: {plural(data.presence.sealed, "hour")} sealed so far. Only the hours the proof needs are shown, never your first.
        </p>
      ) : q && q.kind !== "member" ? (
        <div className="grid grid-2 prove-form">
          <div className="field">
            <label className="field-label" htmlFor={`req-memory-${id}`}>
              Memory
            </label>
            <select
              id={`req-memory-${id}`}
              className="select"
              value={memoryId}
              onChange={(e) => {
                setMemoryId(e.target.value);
                setLine(null);
              }}
            >
              <option value="">Choose a memory</option>
              {memories.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.title}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label className="field-label" htmlFor={`req-line-${id}`}>
              Line
            </label>
            <select id={`req-line-${id}`} className="select" value={chosen?.i ?? ""} onChange={(e) => setLine(Number(e.target.value))} disabled={!memory}>
              {lines.map(({ f, i }) => (
                <option key={i} value={i}>
                  {f.name}
                </option>
              ))}
            </select>
            {memory && lines.length === 0 ? (
              <span className="field-hint">{q.kind === "number" ? "This memory has no line with a number." : q.kind === "oneOf" ? "This memory has no line to prove." : "This memory has no line with a date."}</span>
            ) : null}
          </div>
        </div>
      ) : q?.kind === "member" ? (
        space ? (
          <p className="small">
            The team space it asks about is <strong>{space.name}</strong>.
          </p>
        ) : (
          <Quiet>This vault is not in the team space the app asks about, so it cannot be answered here.</Quiet>
        )
      ) : null}

      {parts ? (
        <div className="prove-preview" data-testid="request-preview">
          <p className="eyebrow">{preview ? "The proof will say" : "What the app gets"}</p>
          {preview ? <p className="prove-preview-claim">{preview}</p> : null}
          <dl className="prove-parts">
            <div>
              <dt>The app sees</dt>
              {parts.shown.map((x) => (
                <dd key={x}>{x}</dd>
              ))}
            </div>
            <div>
              <dt>Stays with you</dt>
              {parts.hidden.map((x) => (
                <dd key={x}>{x}</dd>
              ))}
            </div>
          </dl>
        </div>
      ) : null}

      {error ? <Notice kind="error">{error}</Notice> : null}
      <div className="form-actions">
        <button
          type="button"
          className="button button-primary"
          disabled={!!busy || !q || !view.appActive || (fromHistory ? data.presence.sealed === 0 : q.kind === "member" ? !space : !chosen)}
          onClick={() => void answer()}
        >
          <SealIcon /> {busy === "answer" ? (fromHistory ? "Signing" : "Proving") : "Answer with a proof"}
        </button>
        <button type="button" className="button button-ghost" disabled={!!busy} onClick={() => void deny()}>
          {busy === "deny" ? "Saying no" : "Say no"}
        </button>
      </div>
      {!view.appActive ? <p className="small muted">The app that asked was disconnected, so it can only be refused.</p> : null}
      {busy === "answer" && !fromHistory ? (
        <div className="prove-progress" role="status" aria-live="polite">
          <div className="prove-progress-track" aria-hidden="true">
            <span style={{ width: `${Math.round(stageShare(progress) * 100)}%` }} />
          </div>
          <p className="small">{stageText(progress)}</p>
        </div>
      ) : null}
    </li>
  );
}
