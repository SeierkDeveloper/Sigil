"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ageOpensAt,
  MAX_CAPSULE_AGE,
  MAX_CAPSULE_CONFIRMERS,
  MAX_CAPSULE_EVENT,
  MAX_CAPSULE_MEMORIES,
  MAX_CAPSULE_MESSAGE,
  MAX_CAPSULE_PEOPLE,
  MAX_CAPSULE_TITLE,
  MAX_CAPSULE_YEARS,
  parseVaultCode,
  vaultFingerprint,
  type CapsuleKept,
  type CapsuleNote,
  type CapsuleTrigger,
} from "@sigil/core";
import { CalendarIcon, CheckIcon, HourglassIcon, KeyIcon, LockIcon, MailIcon, PersonIcon, PlusIcon, TeamIcon } from "@/components/icons";
import { formatDate, formatDateTime, plural } from "@/lib/format";
import * as capsules from "../capsuleOps";
import { errorText, useVault } from "../context";
import { Empty, Fingerprint, Notice } from "../ui";

type Way = "date" | "age" | "event";
type EventKind = "people" | "legacy";

interface DraftPerson {
  label: string;
  publicKey: string;
}

function list(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** "in 3 years and 2 months", from the node's clock to the date. */
export function untilWords(opensAt: string, now: number): string {
  const ms = Date.parse(opensAt) - now;
  if (!Number.isFinite(ms)) return "";
  if (ms <= 0) return "any moment now";
  const minutes = Math.round(ms / 60_000);
  if (minutes < 2) return "in a moment";
  if (minutes < 90) return `in ${minutes} minutes`;
  const hours = Math.round(minutes / 60);
  if (hours < 36) return `in ${hours} hours`;
  const days = Math.round(hours / 24);
  if (days < 60) return `in ${days} days`;
  const months = Math.round(days / 30.44);
  if (months < 24) return `in ${months} months`;
  const years = Math.floor(days / 365.25);
  const rest = Math.round((days - years * 365.25) / 30.44);
  return rest > 0 && rest < 12 ? `in ${plural(years, "year")} and ${plural(rest, "month")}` : `in ${plural(rest === 12 ? years + 1 : years, "year")}`;
}

function insideWords(message: boolean, memories: number): string {
  const parts = [message ? "a message" : "", memories ? plural(memories, "memory", "memories") : ""].filter(Boolean);
  return parts.join(" and ") || "nothing";
}

/** The node's clock as this tab last heard it, ticking on with the device's own. */
function useNodeNow(nodeNow: string): number {
  const [offset] = useState(() => (nodeNow ? Date.parse(nodeNow) - Date.now() : 0));
  const [now, setNow] = useState(() => Date.now() + offset);
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now() + offset), 30_000);
    return () => window.clearInterval(t);
  }, [offset]);
  return now;
}

export function CapsulesTab() {
  const { api, vault, data, update } = useVault();
  const state = data.capsules;
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [writing, setWriting] = useState(false);
  const top = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    try {
      const next = await capsules.loadCapsules(api, vault, data.box);
      update((d) => ({ ...d, capsules: next }));
      setError(null);
    } catch (err) {
      setError(errorText(err));
    }
  }, [api, vault, data.box, update]);

  // Fresh from the node whenever the tab opens: a date may have come since the vault was unlocked.
  useEffect(() => {
    let alive = true;
    capsules
      .loadCapsules(api, vault, data.box)
      .then((next) => alive && update((d) => ({ ...d, capsules: next })))
      .catch((err) => alive && setError(errorText(err)));
    return () => {
      alive = false;
    };
  }, [api, vault, data.box, update]);

  // When the next date this vault waits for comes, ask the node again.
  const next = useMemo(() => {
    const times = [...state.mine.map((c) => (c.server.unlockedAt ? null : c.server.opensAt)), ...state.forMe.map((c) => (c.server.state === "locked" ? c.server.opensAt : null))]
      .filter((t): t is string => !!t)
      .map((t) => Date.parse(t));
    return times.length ? Math.min(...times) : null;
  }, [state]);
  useEffect(() => {
    if (next == null || !state.now) return;
    const wait = next - Date.parse(state.now);
    if (wait > 6 * 3_600_000) return;
    const t = window.setTimeout(() => void load(), Math.max(1000, wait + 1500));
    return () => window.clearTimeout(t);
  }, [next, state.now, load]);

  const empty = state.mine.length === 0;
  // What others sealed for this vault, or asked of it, comes first: it is why they opened the tab.
  const incoming = state.forMe.length > 0 || state.toConfirm.length > 0;

  return (
    <div className="legacy capsules" ref={top}>
      <div className="panel-header">
        <h2 className="panel-title">Time capsules</h2>
        <p className="small muted">Memories and messages that open on a date, at an age or on an event you define. For yourself or for people you choose.</p>
      </div>
      {error ? <Notice kind="error">{error}</Notice> : null}
      {message ? <Notice kind="success">{message}</Notice> : null}

      {state.toConfirm.length ? (
        <section className="capsule-section" aria-labelledby="capsules-confirm-title">
          <h3 id="capsules-confirm-title" className="settings-heading">
            Events you were asked to confirm <span className="small faint">{state.toConfirm.length}</span>
          </h3>
          <ul className="capsule-list">
            {state.toConfirm.map((t) => (
              <ConfirmCard key={t.capsuleId} t={t} onChanged={load} />
            ))}
          </ul>
        </section>
      ) : null}

      {state.forMe.length ? (
        <section className="capsule-section" aria-labelledby="capsules-forme-title">
          <h3 id="capsules-forme-title" className="settings-heading">
            Capsules for you <span className="small faint">{state.forMe.length}</span>
          </h3>
          <ul className="capsule-list">
            {state.forMe.map((c) => (
              <CapsuleForMe key={c.capsuleId} c={c} now={state.now} onChanged={load} />
            ))}
          </ul>
        </section>
      ) : null}

      {writing || (empty && !incoming) ? (
        <Editor
          first={empty && !incoming}
          onCancel={empty && !incoming ? undefined : () => setWriting(false)}
          onSealed={(next, text) => {
            update((d) => ({ ...d, capsules: next }));
            setWriting(false);
            setMessage(text);
            // The form is gone; what was sealed is at the top of the tab.
            if (top.current && top.current.getBoundingClientRect().top < 0) top.current.scrollIntoView({ block: "start" });
          }}
        />
      ) : (
        <div className="row capsule-new">
          <button
            type="button"
            className="button button-primary"
            onClick={() => {
              setMessage(null);
              setWriting(true);
            }}
          >
            <PlusIcon /> Seal a new capsule
          </button>
        </div>
      )}

      {state.mine.length ? (
        <section className="capsule-section" aria-labelledby="capsules-mine-title">
          <h3 id="capsules-mine-title" className="settings-heading">
            Capsules you sealed <span className="small faint">{state.mine.length}</span>
          </h3>
          <ul className="capsule-list">
            {state.mine.map((c) => (
              <OwnCapsule key={c.id} c={c} now={state.now} onChanged={load} />
            ))}
          </ul>
        </section>
      ) : null}

      {!incoming ? (
        <section className="capsule-section" aria-labelledby="capsules-forme-title">
          <h3 id="capsules-forme-title" className="settings-heading">
            Capsules for you
          </h3>
          <Empty icon={<LockIcon />} title="No capsule is waiting for you">
            When someone seals a capsule for this vault, or you seal one for yourself, it shows up here: who it is from, what is written on the outside and when it opens.
          </Empty>
        </section>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------- sealing a capsule

/** People this vault already named by vault code: in earlier capsules and in the legacy plan. */
function useKnownPeople(): DraftPerson[] {
  const { data } = useVault();
  return useMemo(() => {
    const seen = new Map<string, string>();
    for (const c of data.capsules.mine) {
      for (const p of c.record?.recipients ?? []) if (!p.self && !seen.has(p.publicKey)) seen.set(p.publicKey, p.label);
      for (const p of c.record?.confirmers ?? []) if (!seen.has(p.publicKey)) seen.set(p.publicKey, p.label);
    }
    for (const p of data.legacy.record?.people ?? []) if (p.publicKey && !seen.has(p.publicKey)) seen.set(p.publicKey, p.label);
    seen.delete(data.boxPublic ?? "");
    return [...seen].map(([publicKey, label]) => ({ label, publicKey }));
  }, [data.capsules.mine, data.legacy.record, data.boxPublic]);
}

function AddPerson({ what, existing, taken = [], onAdd }: { what: "for" | "confirm"; existing: DraftPerson[]; taken?: DraftPerson[]; onAdd(p: DraftPerson): void }) {
  const { data } = useVault();
  const known = useKnownPeople().filter((k) => !existing.some((p) => p.publicKey === k.publicKey) && !taken.some((p) => p.publicKey === k.publicKey));
  const [label, setLabel] = useState("");
  const [code, setCode] = useState("");
  let key: string | null = null;
  let codeError: string | null = null;
  if (code.trim()) {
    try {
      key = parseVaultCode(code);
      if (key === data.boxPublic) codeError = what === "for" ? "That is the code of this vault. To seal it for yourself, tick Myself." : "That is the code of this vault. You cannot confirm your own event.";
      else if (existing.some((p) => p.publicKey === key)) codeError = "That vault is already in the list.";
    } catch (err) {
      codeError = errorText(err);
    }
  }
  const ready = !!label.trim() && !!key && !codeError;
  const id = `capsule-add-${what}`;
  return (
    <div className="subpanel legacy-add capsule-add" role="group" aria-label={what === "for" ? "Add a person it is for" : "Add a person to confirm"}>
      {known.length ? (
        <div className="capsule-known" data-testid={`capsule-known-${what}`}>
          <span className="small muted">People you named before</span>
          {known.slice(0, 8).map((k) => (
            <button key={k.publicKey} type="button" className="button button-small" onClick={() => onAdd(k)} title={`Vault ${vaultFingerprint(k.publicKey)}`}>
              <PersonIcon /> {k.label}
            </button>
          ))}
        </div>
      ) : null}
      <div className="capsule-add-grid">
        <div className="field">
          <label className="field-label" htmlFor={`${id}-label`}>
            What you call them
          </label>
          <input id={`${id}-label`} className="input" value={label} maxLength={80} onChange={(e) => setLabel(e.target.value)} placeholder={what === "for" ? "For example Mia" : "For example Ana"} />
        </div>
        <div className="field">
          <label className="field-label" htmlFor={`${id}-code`}>
            Their vault code
          </label>
          <input id={`${id}-code`} className="input mono" value={code} onChange={(e) => setCode(e.target.value)} placeholder="sigil_vault." autoComplete="off" spellCheck={false} />
          {codeError ? <span className="field-error">{codeError}</span> : null}
          {key && !codeError ? (
            <span className="field-hint">
              Fingerprint <Fingerprint value={vaultFingerprint(key)} />
            </span>
          ) : (
            <span className="field-hint">They find it under Folders, Your vault code. Compare the fingerprint with them.</span>
          )}
        </div>
      </div>
      <button
        type="button"
        className="button button-small"
        disabled={!ready}
        onClick={() => {
          if (!ready) return;
          onAdd({ label: label.trim(), publicKey: key! });
          setLabel("");
          setCode("");
        }}
      >
        <PlusIcon /> {label.trim() ? `Add ${label.trim()}` : "Add to the list"}
      </button>
    </div>
  );
}

function PeopleList({ people, onRemove, testid }: { people: DraftPerson[]; onRemove(key: string): void; testid: string }) {
  if (people.length === 0) return null;
  return (
    <ul className="capsule-people">
      {people.map((p) => (
        <li key={p.publicKey} data-testid={testid}>
          <span className="capsule-person-mark" aria-hidden="true">
            <PersonIcon />
          </span>
          <span className="capsule-person-name">{p.label}</span>
          <Fingerprint value={vaultFingerprint(p.publicKey)} className="small" />
          <button type="button" className="button button-small button-ghost" onClick={() => onRemove(p.publicKey)} aria-label={`Remove ${p.label}`}>
            Remove
          </button>
        </li>
      ))}
    </ul>
  );
}

function localDay(d: Date): string {
  const two = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

function Editor({ first, onCancel, onSealed }: { first: boolean; onCancel?: () => void; onSealed(next: capsules.CapsuleState, message: string): void }) {
  const { api, vault, data, needBodies } = useVault();
  const [owner, setOwner] = useState(data.legacy.record?.owner ?? data.capsules.mine.find((c) => c.record)?.record?.owner ?? "");
  const [title, setTitle] = useState("");
  const [message, setMessage] = useState("");
  const [memoryIds, setMemoryIds] = useState<string[]>([]);
  const [find, setFind] = useState("");
  const [self, setSelf] = useState(false);
  const [people, setPeople] = useState<DraftPerson[]>([]);
  const [way, setWay] = useState<Way>("date");
  const [day, setDay] = useState("");
  const [time, setTime] = useState("09:00");
  const [whose, setWhose] = useState("me");
  const [otherName, setOtherName] = useState("");
  const [born, setBorn] = useState("");
  const [age, setAge] = useState("18");
  const [eventKind, setEventKind] = useState<EventKind>("people");
  const [event, setEvent] = useState("");
  const [confirmers, setConfirmers] = useState<DraftPerson[]>([]);
  const [needed, setNeeded] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // From today to a hundred years on, as the form opened.
  const [dayRange] = useState(() => ({ min: localDay(new Date()), max: localDay(new Date(Date.now() + MAX_CAPSULE_YEARS * 365 * 86_400_000)) }));

  const hasPlan = !!data.legacy.plan;
  const threshold = Math.max(1, Math.min(needed ?? Math.min(2, Math.max(1, confirmers.length)), Math.max(1, confirmers.length)));
  const folderName = useMemo(() => new Map(data.folders.map((f) => [f.id, f.name])), [data.folders]);
  const shown = useMemo(() => {
    const q = find.trim().toLowerCase();
    const all = q ? data.memories.filter((m) => m.title.toLowerCase().includes(q) || (folderName.get(m.folderId) ?? "").toLowerCase().includes(q)) : data.memories;
    return all.slice(0, 40);
  }, [data.memories, find, folderName]);

  const whoName = whose === "me" ? owner.trim() || "you" : whose === "other" ? otherName.trim() : (people.find((p) => p.publicKey === whose)?.label ?? "");

  // What the chosen way comes to, or why it cannot be sealed yet.
  let trigger: CapsuleTrigger | null = null;
  let opensLine: string | null = null;
  try {
    if (way === "date") {
      if (day) {
        const at = new Date(`${day}T${time || "09:00"}`);
        if (!Number.isNaN(at.getTime())) {
          trigger = { kind: "date", opensAt: at.toISOString() };
          opensLine = `Opens on ${formatDateTime(at.toISOString())}.`;
        }
      }
    } else if (way === "age") {
      if (born && whoName && Number(age) >= 1) {
        const opensAt = ageOpensAt(born, Number(age));
        trigger = { kind: "age", who: whose === "me" ? owner.trim() || "Me" : whoName, born, age: Number(age), opensAt };
        opensLine = `Opens on ${formatDate(opensAt)}, the day ${whose === "me" ? "you turn" : `${whoName} turns`} ${age}.`;
      }
    } else if (eventKind === "legacy") {
      if (hasPlan) {
        trigger = { kind: "legacy" };
        opensLine = "Opens when your legacy plan is released.";
      }
    } else if (event.trim() && confirmers.length) {
      trigger = { kind: "people", event: event.trim(), threshold };
      opensLine = `Opens when ${threshold === confirmers.length ? (threshold === 1 ? confirmers[0].label : `all ${threshold}`) : `any ${threshold} of ${confirmers.length}`} confirm${threshold === 1 && confirmers.length === 1 ? "s" : ""} it.`;
    }
  } catch (err) {
    opensLine = errorText(err);
  }

  const hasInside = !!message.trim() || memoryIds.length > 0;
  const hasPeople = self || people.length > 0;
  const ready = !!owner.trim() && !!title.trim() && hasInside && hasPeople && !!trigger;
  const missing = !title.trim() ? "Write something on the outside" : !hasInside ? "Write a message or choose a memory" : !hasPeople ? "Choose who it is for" : !trigger ? "Choose when it opens" : !owner.trim() ? "Say your name" : null;

  const seal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!trigger) return;
    setBusy(true);
    setError(null);
    try {
      const made = await capsules.createCapsule(api, vault, data, { owner, title, message, memoryIds, self, people, trigger, confirmers: trigger.kind === "people" ? confirmers : [] });
      const names = [...(self ? ["yourself"] : []), ...people.map((p) => p.label)];
      onSealed(made, `Sealed for ${list(names)}. The key was made in this browser and is kept nowhere readable, so nobody can read the capsule before it opens, you included.`);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="legacy-editor capsule-editor" onSubmit={seal} aria-label="New time capsule">
      {first ? (
        <div className="legacy-intro">
          <span className="legacy-intro-mark" aria-hidden="true">
            <HourglassIcon />
          </span>
          <div>
            <p className="legacy-intro-title">Seal something for later</p>
            <p className="small muted">
              Write a message, put memories in, choose who it is for and when it opens. Your browser makes a key for this one capsule, encrypts everything with it and
              forgets it. Sigil keeps sealed boxes it cannot open, and hands them out only when the date comes or the event happens.
            </p>
          </div>
        </div>
      ) : null}

      <div className="capsule-editor-grid">
        <div className="field">
          <label className="field-label" htmlFor="capsule-title">
            Written on the outside
          </label>
          <input id="capsule-title" className="input" value={title} maxLength={MAX_CAPSULE_TITLE} onChange={(e) => setTitle(e.target.value)} placeholder="For example For your eighteenth birthday" required />
          <span className="field-hint">The people it is for can read this at once. Everything else stays closed.</span>
        </div>
        <div className="field">
          <label className="field-label" htmlFor="capsule-owner">
            Your name, as they will see it
          </label>
          <input id="capsule-owner" className="input" value={owner} maxLength={80} onChange={(e) => setOwner(e.target.value)} placeholder="For example Sam" required />
        </div>
      </div>

      <div className="field">
        <label className="field-label" htmlFor="capsule-message">
          Your message
        </label>
        <textarea id="capsule-message" className="textarea capsule-message" rows={6} value={message} maxLength={MAX_CAPSULE_MESSAGE} onChange={(e) => setMessage(e.target.value)} placeholder="Write it the way you would say it." />
        <span className="field-hint">
          {message.length.toLocaleString()} of {MAX_CAPSULE_MESSAGE.toLocaleString()} characters. Encrypted in this browser.
        </span>
      </div>

      <details className="capsule-memories" data-testid="capsule-memories">
        <summary>
          Put memories in <span className="small faint">{memoryIds.length ? `${memoryIds.length} chosen` : "none chosen"}</span>
        </summary>
        <p className="small muted">A copy of each memory goes into the capsule as it is now. Changing or deleting the memory later does not change the capsule. Up to {MAX_CAPSULE_MEMORIES}.</p>
        {data.memories.length > 8 ? (
          <div className="field">
            <label className="field-label" htmlFor="capsule-find">
              Find a memory
            </label>
            <input id="capsule-find" className="input" value={find} onChange={(e) => setFind(e.target.value)} placeholder="A title or a folder" />
          </div>
        ) : null}
        {data.memories.length === 0 ? <p className="small faint">Your vault has no memories yet.</p> : null}
        <div className="capsule-memory-list">
          {shown.map((m) => (
            <label key={m.id} className="checkbox">
              <input
                type="checkbox"
                checked={memoryIds.includes(m.id)}
                disabled={!memoryIds.includes(m.id) && memoryIds.length >= MAX_CAPSULE_MEMORIES}
                onChange={(e) => {
                  if (e.target.checked) needBodies([m.id]);
                  setMemoryIds((ids) => (e.target.checked ? [...ids, m.id] : ids.filter((x) => x !== m.id)));
                }}
              />
              <span>
                {m.title || "Untitled"} <span className="small faint">{folderName.get(m.folderId)}</span>
              </span>
            </label>
          ))}
        </div>
      </details>

      <h3 className="settings-heading">Who it is for</h3>
      <label className="checkbox suggest-toggle">
        <input type="checkbox" checked={self} onChange={(e) => setSelf(e.target.checked)} />
        <span>
          Myself
          <span className="field-hint">Sealed to this vault. Once sealed you cannot read it either, until it opens.</span>
        </span>
      </label>
      <PeopleList people={people} onRemove={(key) => setPeople((ps) => ps.filter((p) => p.publicKey !== key))} testid="capsule-draft-person" />
      {people.length < MAX_CAPSULE_PEOPLE - 1 ? <AddPerson what="for" existing={people} onAdd={(p) => setPeople((ps) => [...ps, p])} /> : null}

      <h3 className="settings-heading">When it opens</h3>
      <div className="segmented capsule-ways" role="group" aria-label="When it opens">
        <button type="button" aria-pressed={way === "date"} onClick={() => setWay("date")}>
          <CalendarIcon /> On a date
        </button>
        <button type="button" aria-pressed={way === "age"} onClick={() => setWay("age")}>
          <PersonIcon /> At an age
        </button>
        <button type="button" aria-pressed={way === "event"} onClick={() => setWay("event")}>
          <TeamIcon /> On an event
        </button>
      </div>

      {way === "date" ? (
        <div className="capsule-way" data-way="date">
          <div className="capsule-editor-grid">
            <div className="field">
              <label className="field-label" htmlFor="capsule-day">
                The date
              </label>
              <input id="capsule-day" className="input" type="date" value={day} min={dayRange.min} max={dayRange.max} onChange={(e) => setDay(e.target.value)} />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="capsule-time">
                The time
              </label>
              <input id="capsule-time" className="input" type="time" value={time} onChange={(e) => setTime(e.target.value)} />
            </div>
          </div>
          <p className="small faint capsule-relies">
            What keeps it locked: the node holds the capsule key in a box sealed to each person, and hands the box out only when its own clock passes the date. The node cannot
            open the box. The lock is as good as the node&apos;s clock and its word.
          </p>
        </div>
      ) : null}

      {way === "age" ? (
        <div className="capsule-way" data-way="age">
          <div className="capsule-editor-grid capsule-age-grid">
            <div className="field">
              <label className="field-label" htmlFor="capsule-whose">
                Whose age
              </label>
              <select id="capsule-whose" className="select" value={whose} onChange={(e) => setWhose(e.target.value)}>
                <option value="me">Mine</option>
                {people.map((p) => (
                  <option key={p.publicKey} value={p.publicKey}>
                    {p.label}
                  </option>
                ))}
                <option value="other">Someone else</option>
              </select>
            </div>
            {whose === "other" ? (
              <div className="field">
                <label className="field-label" htmlFor="capsule-other">
                  Their name
                </label>
                <input id="capsule-other" className="input" value={otherName} maxLength={80} onChange={(e) => setOtherName(e.target.value)} />
              </div>
            ) : null}
            <div className="field">
              <label className="field-label" htmlFor="capsule-born">
                Born on
              </label>
              <input id="capsule-born" className="input" type="date" value={born} max={localDay(new Date())} onChange={(e) => setBorn(e.target.value)} />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="capsule-age">
                Opens at the age of
              </label>
              <input id="capsule-age" className="input" type="number" min={1} max={MAX_CAPSULE_AGE} step={1} value={age} onChange={(e) => setAge(e.target.value)} />
            </div>
          </div>
          <p className="small faint capsule-relies">
            What keeps it locked: your browser works out the day of that birthday from the date of birth you give, and the node keeps the key back until that day, as for a
            date. The date of birth stays in your vault; the node sees only the day it comes to. Sigil does not check anyone&apos;s age.
          </p>
        </div>
      ) : null}

      {way === "event" ? (
        <div className="capsule-way" data-way="event">
          <div className="field">
            <span className="field-label" id="capsule-event-kind">
              Which event
            </span>
            <div className="segmented capsule-event-kinds" role="group" aria-labelledby="capsule-event-kind">
              <button type="button" aria-pressed={eventKind === "people"} onClick={() => setEventKind("people")}>
                People I trust confirm it
              </button>
              <button type="button" aria-pressed={eventKind === "legacy"} onClick={() => setEventKind("legacy")} disabled={!hasPlan}>
                My legacy plan is released
              </button>
            </div>
            <span className="field-hint">
              {eventKind === "people"
                ? "You say what the event is. The capsule opens when enough of the people you ask say it happened."
                : "After the whole period without a sign of you, when your trusted people open the plan."}
              {!hasPlan ? " The legacy plan can be chosen once you have made one under Legacy." : ""}
            </span>
          </div>

          {eventKind === "people" ? (
            <>
              <div className="field">
                <label className="field-label" htmlFor="capsule-event-text">
                  What has to happen
                </label>
                <input id="capsule-event-text" className="input" value={event} maxLength={MAX_CAPSULE_EVENT} onChange={(e) => setEvent(e.target.value)} placeholder="For example Mia has finished school" />
                <span className="field-hint">The people you ask read this, and who the capsule is for. They cannot read what is inside.</span>
              </div>
              <PeopleList people={confirmers} onRemove={(key) => setConfirmers((ps) => ps.filter((p) => p.publicKey !== key))} testid="capsule-draft-confirmer" />
              {confirmers.length < MAX_CAPSULE_CONFIRMERS ? <AddPerson what="confirm" existing={confirmers} onAdd={(p) => setConfirmers((ps) => [...ps, p])} /> : null}
              {confirmers.length > 1 ? (
                <div className="field capsule-needed">
                  <label className="field-label" htmlFor="capsule-needed">
                    How many of them have to confirm
                  </label>
                  <select id="capsule-needed" className="select" value={threshold} onChange={(e) => setNeeded(Number(e.target.value))}>
                    {confirmers.map((_, i) => (
                      <option key={i + 1} value={i + 1}>
                        {i + 1} of {confirmers.length}
                      </option>
                    ))}
                  </select>
                </div>
              ) : null}
              <p className="small faint capsule-relies">
                What keeps it locked: the capsule key is split between the people you ask, and no box of the whole key exists. Each one who confirms sends their piece on,
                sealed to the people the capsule is for. With fewer than you set, nobody can open it, the node included. It relies on those people telling the truth.
              </p>
            </>
          ) : (
            <p className="small faint capsule-relies">
              What keeps it locked: the node keeps the key back until your legacy plan is released. That takes the whole period you set without a sign of you, and then enough
              of your trusted people combining their shares. It relies on the same things your legacy plan does.
            </p>
          )}
        </div>
      ) : null}

      {opensLine ? (
        <p className="capsule-opens" data-testid="capsule-opens">
          {opensLine}
        </p>
      ) : null}
      {error ? <Notice kind="error">{error}</Notice> : null}
      <div className="form-actions">
        <button type="submit" className="button button-primary" disabled={busy || !ready}>
          <LockIcon /> {busy ? "Sealing" : (missing ?? "Seal the capsule")}
        </button>
        {onCancel ? (
          <button type="button" className="button button-ghost" onClick={onCancel}>
            Not now
          </button>
        ) : null}
      </div>
      <p className="small faint">A sealed capsule cannot be changed or read, only thrown away. Sealing, every confirmation and every opening are written to your read log.</p>
    </form>
  );
}

// ---------------------------------------------------------------- the capsules this vault sealed

function whenWords(opens: CapsuleNote["opens"] | CapsuleTrigger, mine: boolean): string {
  if (opens.kind === "date") return `Opens on ${formatDateTime(opens.opensAt)}`;
  if (opens.kind === "age") return `Opens on ${formatDate(opens.opensAt)}, the day ${opens.who} turns ${opens.age}`;
  if (opens.kind === "legacy") return mine ? "Opens when your legacy plan is released" : "Opens when their legacy plan is released";
  return `Opens when ${opens.threshold === 1 ? "one of the people asked confirms" : `${opens.threshold} of the people asked confirm`}: ${opens.event}`;
}

function OwnCapsule({ c, now, onChanged }: { c: capsules.OwnCapsule; now: string; onChanged(): Promise<void> }) {
  const { api } = useVault();
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const clock = useNodeNow(now);
  const r = c.record;
  if (!r) {
    return (
      <li className="capsule-card subpanel" data-state="unreadable">
        A capsule you sealed could not be opened with your vault key.
      </li>
    );
  }
  const status = capsules.ownStatus(c);
  const confirmed = c.server.confirmers.filter((x) => x.confirmedAt).length;
  const names = r.recipients.map((p) => (p.self ? "yourself" : p.label));
  const missingVault = r.recipients.filter((p) => !p.self && !c.server.recipients.find((s) => s.id === p.id)?.hasVault).map((p) => p.label);
  return (
    <li className="capsule-card subpanel" data-state={status} data-testid="capsule">
      <div className="capsule-head">
        <span className="capsule-mark" aria-hidden="true">
          {status === "locked" ? <LockIcon /> : status === "opened" ? <MailIcon /> : <KeyIcon />}
        </span>
        <div className="capsule-head-main">
          <p className="capsule-title">{r.title}</p>
          <p className="small muted">
            For {list(names)}. Holds {insideWords(r.message, r.memories)}. Sealed {formatDate(r.sealedAt)}.
          </p>
        </div>
        <span className={`badge${status === "locked" ? "" : " badge-strong"}`} data-testid="capsule-status">
          {status === "locked" ? "Locked" : status === "opened" ? "Opened" : "Unlocked"}
        </span>
      </div>
      <p className="capsule-when" data-testid="capsule-when">
        {whenWords(r.trigger, true)}
        {status === "locked" && c.server.opensAt ? <span className="faint">, {untilWords(c.server.opensAt, clock)}</span> : null}
        {r.trigger.kind === "people" ? (
          <span className="faint">
            . Asked: {list(r.confirmers.map((x) => x.label))}. {confirmed} of {r.trigger.threshold} confirmed so far
          </span>
        ) : null}
        .
      </p>
      {r.trigger.kind === "people" ? (
        <ul className="capsule-steps" aria-label="Who confirmed">
          {r.confirmers.map((x) => {
            const s = c.server.confirmers.find((y) => y.id === x.id);
            return (
              <li key={x.id} data-done={s?.confirmedAt ? "true" : "false"}>
                <span>{x.label}</span>
                <span className="small faint">{s?.confirmedAt ? `Confirmed ${formatDateTime(s.confirmedAt)}` : s?.hasVault ? "Has not confirmed" : "No vault with this code on this node yet"}</span>
              </li>
            );
          })}
        </ul>
      ) : null}
      {status !== "locked" ? (
        <ul className="capsule-steps" aria-label="Who opened it">
          {r.recipients.map((p) => {
            const s = c.server.recipients.find((y) => y.id === p.id);
            return (
              <li key={p.id} data-done={s?.openedAt ? "true" : "false"}>
                <span>{p.self ? "You" : p.label}</span>
                <span className="small faint">{s?.openedAt ? `Opened ${formatDateTime(s.openedAt)}` : "Can open it now"}</span>
              </li>
            );
          })}
        </ul>
      ) : null}
      {missingVault.length && status === "locked" ? (
        <p className="small faint">No vault on this node has the code you gave for {list(missingVault)} yet. The capsule waits for a vault with that code.</p>
      ) : null}
      {error ? <Notice kind="error">{error}</Notice> : null}
      {status !== "opened" ? (
        <div className="row">
          {asking ? (
            <>
              <button
                type="button"
                className="button button-small button-danger"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  setError(null);
                  try {
                    await capsules.discardCapsule(api, c.id);
                    await onChanged();
                  } catch (err) {
                    setError(errorText(err));
                    setBusy(false);
                  }
                }}
              >
                Yes, throw it away
              </button>
              <button type="button" className="button button-small button-ghost" onClick={() => setAsking(false)}>
                Keep it
              </button>
              <span className="small faint">Everything sealed for it is deleted from the node. It cannot be brought back.</span>
            </>
          ) : (
            <button type="button" className="button button-small button-ghost" onClick={() => setAsking(true)}>
              Throw away
            </button>
          )}
        </div>
      ) : null}
    </li>
  );
}

// ---------------------------------------------------------------- the capsules that are for this vault

function CapsuleView({ kept }: { kept: CapsuleKept }) {
  const [open, setOpen] = useState<number | null>(null);
  const c = kept.content;
  return (
    <div className="capsule-view" data-testid="capsule-view">
      {c.message ? (
        <article className="legacy-left capsule-letter" aria-label={`What ${c.owner} wrote`}>
          <p className="eyebrow">From {c.owner}</p>
          <p className="legacy-left-body" data-testid="capsule-message">
            {c.message}
          </p>
          <p className="small faint">
            {c.owner}&apos;s own words, as sealed on {formatDate(c.sealedAt)}. Decrypted in this browser.
          </p>
        </article>
      ) : null}
      {c.memories.length ? (
        <ul className="list capsule-view-memories">
          {c.memories.map((m, i) => (
            <li key={i} className="list-row">
              <div className="list-row-main">
                <button type="button" className="text-button list-row-title" onClick={() => setOpen(open === i ? null : i)} aria-expanded={open === i}>
                  {m.title || "Untitled"}
                </button>
                <p className="list-row-meta">
                  {m.folder}
                  {m.writtenAt ? `, written ${formatDate(m.writtenAt)}` : ""}
                </p>
                {open === i ? <p className="legacy-memory-body">{m.body}</p> : null}
              </div>
            </li>
          ))}
        </ul>
      ) : null}
      <p className="small faint">
        Opened {formatDateTime(kept.openedAt)}. A copy is kept in your vault under your own key. The opening is written to {c.owner}&apos;s read log.
      </p>
    </div>
  );
}

function CapsuleForMe({ c, now, onChanged }: { c: capsules.CapsuleForMe; now: string; onChanged(): Promise<void> }) {
  const { api, vault, data } = useVault();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [kept, setKept] = useState<CapsuleKept | null>(null);
  const clock = useNodeNow(now);
  const note = c.note;
  if (!note) {
    return (
      <li className="capsule-card subpanel" data-state="unreadable">
        A capsule for you could not be opened with your vault key.
      </li>
    );
  }
  const opened = !!c.server.openedAt;
  const state = opened ? "opened" : c.server.state === "open" ? "unlocked" : "locked";
  const act = async (fn: () => Promise<CapsuleKept>) => {
    setBusy(true);
    setError(null);
    try {
      setKept(await fn());
      await onChanged();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <li className="capsule-card subpanel" data-state={state} data-testid="capsule-for-me">
      <div className="capsule-head">
        <span className="capsule-mark" aria-hidden="true">
          {state === "locked" ? <LockIcon /> : state === "opened" ? <MailIcon /> : <KeyIcon />}
        </span>
        <div className="capsule-head-main">
          <p className="eyebrow">{note.self ? "From you, to yourself" : `From ${note.owner}`}</p>
          <p className="capsule-title">{note.title}</p>
          <p className="small muted">
            Holds {insideWords(note.message, note.memories)}. Sealed {formatDate(note.sealedAt)}.
          </p>
        </div>
        <span className={`badge${state === "locked" ? "" : " badge-strong"}`} data-testid="capsule-status">
          {state === "locked" ? "Locked" : state === "opened" ? "Opened" : "Ready to open"}
        </span>
      </div>
      {state === "locked" ? (
        <p className="capsule-when" data-testid="capsule-when">
          {whenWords(note.opens, note.self)}
          {c.server.opensAt ? <span className="faint">, {untilWords(c.server.opensAt, clock)}</span> : null}
          {note.opens.kind === "people" ? (
            <span className="faint">
              . {c.server.confirmed ?? 0} of {note.opens.threshold} confirmed so far
            </span>
          ) : null}
          . Until then nothing in it can be read, by you or by Sigil.
        </p>
      ) : null}
      {state === "unlocked" ? (
        <>
          <p className="capsule-when" data-testid="capsule-when">
            {note.opens.kind === "people" ? "Enough people confirmed" : note.opens.kind === "legacy" ? "The legacy plan was released" : "The day has come"}
            {c.server.unlockedAt ? <span className="faint">, {formatDateTime(c.server.unlockedAt)}</span> : null}. It opens in this browser, with your vault&apos;s own key.
          </p>
          <div className="row">
            <button type="button" className="button button-primary" disabled={busy || !data.box} onClick={() => void act(() => capsules.openCapsule(api, vault, data.box!, c))}>
              <KeyIcon /> {busy ? "Opening" : "Open the capsule"}
            </button>
          </div>
        </>
      ) : null}
      {state === "opened" && !kept ? (
        <div className="row">
          <button type="button" className="button button-small" disabled={busy} onClick={() => void act(() => capsules.readKept(api, vault, c.capsuleId))}>
            {busy ? "Opening" : "Read it again"}
          </button>
          <span className="small faint">Opened {formatDateTime(c.server.openedAt!)}.</span>
        </div>
      ) : null}
      {error ? <Notice kind="error">{error}</Notice> : null}
      {kept ? <CapsuleView kept={kept} /> : null}
    </li>
  );
}

// ---------------------------------------------------------------- the events this vault was asked to confirm

function ConfirmCard({ t, onChanged }: { t: capsules.CapsuleToConfirm; onChanged(): Promise<void> }) {
  const { api } = useVault();
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const p = t.mine?.payload;
  if (!p) {
    return (
      <li className="capsule-card subpanel" data-state="unreadable">
        A request to confirm an event could not be opened with your vault key.
      </li>
    );
  }
  const done = !!t.server.confirmedAt;
  return (
    <li className="capsule-card subpanel" data-state={done ? "confirmed" : "asked"} data-testid="capsule-confirm">
      <div className="capsule-head">
        <span className="capsule-mark" aria-hidden="true">
          {done ? <CheckIcon /> : <TeamIcon />}
        </span>
        <div className="capsule-head-main">
          <p className="eyebrow">{p.owner} asks you to confirm</p>
          <p className="capsule-title">{p.event}</p>
          <p className="small muted">
            A capsule for {list(p.recipients.map((r) => r.label))} opens when {p.threshold === p.total ? (p.total === 1 ? "you confirm" : `all ${p.total} people asked confirm`) : `${p.threshold} of the ${p.total} people asked confirm`}.{" "}
            {t.server.confirmed} did so far. You cannot read what is inside.
          </p>
        </div>
        <span className={`badge${done ? " badge-strong" : ""}`}>{done ? "You confirmed" : "Waiting for you"}</span>
      </div>
      {error ? <Notice kind="error">{error}</Notice> : null}
      {done ? (
        <p className="small faint">You confirmed on {formatDateTime(t.server.confirmedAt!)}. Your piece of the key went on, sealed to the people the capsule is for.</p>
      ) : (
        <div className="row">
          {asking ? (
            <>
              <button
                type="button"
                className="button button-small button-primary"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  setError(null);
                  try {
                    await capsules.confirmEvent(api, t);
                    await onChanged();
                  } catch (err) {
                    setError(errorText(err));
                  } finally {
                    setBusy(false);
                    setAsking(false);
                  }
                }}
              >
                {busy ? "Confirming" : "Yes, it happened"}
              </button>
              <button type="button" className="button button-small button-ghost" onClick={() => setAsking(false)}>
                Not yet
              </button>
              <span className="small faint">A confirmation cannot be taken back.</span>
            </>
          ) : (
            <button type="button" className="button button-small button-primary" onClick={() => setAsking(true)}>
              <CheckIcon /> Confirm it happened
            </button>
          )}
        </div>
      )}
    </li>
  );
}
