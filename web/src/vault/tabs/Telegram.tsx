"use client";

// Telegram: link the bot, choose how private it is, let the self draft and
// answer in the owner's chats within rules, routines in plain words, alerts,
// groups, the owner's own node, and lockdown. Everything the owner writes here
// is kept in the encrypted setting "telegram"; the bot is told only what it
// needs to route and to wake routines.

import { useEffect, useMemo, useState } from "react";
import { KIND_LABEL, MESSAGE_KINDS, parseAppKey, parseRoutine, promiseLine, randomId, routineWords, type MessageKind, type TelegramSettings } from "@sigil/core";
import { formatDateTime, plural } from "@/lib/format";
import { TelegramIcon } from "@/components/icons";
import { errorText, useVault } from "../context";
import { Band, CopyButton, Empty, Notice, PlateHead, Quiet } from "../ui";
import { Qr } from "../Qr";
import * as tg from "../telegramOps";
import * as ops from "../ops";
import { setAppSelf } from "../selfOps";
import { browserTimeZone } from "../limitsOps";
import { memorySpaces } from "../memoryOps";
import { TelegramItem } from "@/tg/TelegramItem";

const MODES: { id: tg.Mode; title: string; text: string }[] = [
  { id: "sealed", title: "Sealed", text: "The bot seals everything it receives for you to your vault at once and keeps only the sealed box. It can lock your vault but never open it: answers and drafts are made and shown only inside your vault." },
  { id: "phone", title: "On your phone", text: "Your vault opens inside Telegram and is decrypted on your phone. While it is open there or in a browser, your self drafts and answers, and posts them in your chat with the bot." },
  { id: "node", title: "Your own node", text: "A node you run in your own cloud account holds a key for what the bot seals and answers around the clock. Sigil does not run it and holds none of its keys." },
];

function toggle(id: string, checked: boolean, onChange: (v: boolean) => void, label: string, hint: string, disabled = false) {
  return (
    <label className="checkbox suggest-toggle" htmlFor={id}>
      <input id={id} type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span>
        {label}
        <span className="field-hint">{hint}</span>
      </span>
    </label>
  );
}

export function TelegramTab() {
  const { telegram } = useVault();
  const state = telegram.state;
  return (
    <div className="telegram">
      <div className="panel-header">
        <h2 className="panel-title">
          <TelegramIcon /> Telegram
        </h2>
        <p className="small muted">
          Your AI self in Telegram: it drafts replies in your words from your memory, answers you from your whole vault with sources, keeps what you send sealed, and can lock
          everything with one command. The bot never holds your vault key. Telegram bot chats are not end-to-end encrypted: this page says exactly what the bot sees in each mode.
        </p>
      </div>
      {!state ? (
        <Quiet>Reading the bot&apos;s state.</Quiet>
      ) : !state.enabled ? (
        <Empty icon={<TelegramIcon />} title="The Telegram bot is not set up on this node">
          This node has no Telegram bot yet, so nothing here reaches Telegram. Everything else in your vault works as before.
        </Empty>
      ) : !state.link ? (
        <LinkPlate state={state} />
      ) : (
        <Linked state={state} />
      )}
    </div>
  );
}

function LinkPlate({ state }: { state: tg.TelegramState }) {
  const { api, telegram } = useVault();
  const [code, setCode] = useState<{ link: string; expiresAt: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!code) return;
    const t = window.setInterval(() => void telegram.refresh(), 2000);
    return () => window.clearInterval(t);
  }, [code, telegram]);
  return (
    <section className="subpanel plate" aria-labelledby="tg-link-title">
      <PlateHead number="01" id="tg-link-title" title="Link Telegram" lead={`Open @${state.username} in Telegram with a one-time link from here, and that Telegram account belongs to this vault.`} />
      {error ? <Notice kind="error">{error}</Notice> : null}
      {code ? (
        <div className="tg-link" data-testid="tg-link">
          <div className="tg-link-row">
            <a className="button button-primary" href={code.link} target="_blank" rel="noreferrer">
              Open @{state.username}
            </a>
            <figure className="tg-link-qr">
              <Qr text={code.link} label="Scan with your phone to open the bot" />
              <figcaption className="small muted">Or scan it with your phone</figcaption>
            </figure>
          </div>
          <p className="small muted">The link works once, until {formatDateTime(code.expiresAt)}. Tap Start in the bot. This page notices when it is linked.</p>
        </div>
      ) : (
        <button
          type="button"
          className="button button-primary"
          data-testid="tg-link-start"
          onClick={async () => {
            setError(null);
            try {
              setCode(await tg.linkCode(api));
            } catch (err) {
              setError(errorText(err));
            }
          }}
        >
          <TelegramIcon /> Link Telegram
        </button>
      )}
      <Quiet>Or open @{state.username} in Telegram and tap Open vault: once your vault is open there, it offers to link that account.</Quiet>
    </section>
  );
}

function Linked({ state }: { state: tg.TelegramState }) {
  const { api, telegram } = useVault();
  const link = state.link!;
  const [error, setError] = useState<string | null>(null);
  const prefs = async (p: Parameters<typeof tg.setPrefs>[1]) => {
    setError(null);
    try {
      await tg.setPrefs(api, p);
      await telegram.refresh();
    } catch (err) {
      setError(errorText(err));
    }
  };
  return (
    <>
      {state.frozenAt ? (
        <Notice>
          Your self is frozen since {formatDateTime(state.frozenAt)} (a lockdown). It answers and acts on nothing until you unfreeze it.{" "}
          <button type="button" className="text-button" data-testid="tg-unfreeze" onClick={async () => (await tg.unfreeze(api), void telegram.refresh())}>
            Unfreeze my self
          </button>
        </Notice>
      ) : null}
      {error ? <Notice kind="error">{error}</Notice> : null}
      <section className="subpanel plate" aria-labelledby="tg-mode-title">
        <PlateHead number="01" id="tg-mode-title" title="How private the bot is" lead={`Linked to @${state.username} since ${formatDateTime(link.linkedAt)}.`}>
          <span className="plate-state" data-on="true">
            {link.modeName}
          </span>
        </PlateHead>
        <div className="tg-modes" role="radiogroup" aria-label="Privacy mode">
          {MODES.map((m) => (
            <label key={m.id} className="tg-mode" data-active={link.mode === m.id ? "true" : "false"} htmlFor={`tg-mode-${m.id}`}>
              <input id={`tg-mode-${m.id}`} type="radio" name="tg-mode" checked={link.mode === m.id} disabled={m.id === "node" && !link.node} onChange={() => void prefs({ mode: m.id })} />
              <span>
                <span className="tg-mode-title">{m.title}</span>
                <span className="field-hint">{m.text}</span>
                {m.id === "node" && !link.node ? <span className="field-hint">Set up your node below first.</span> : null}
              </span>
            </label>
          ))}
        </div>
        <Quiet>In every mode: the bot never holds your vault key, what you send it to keep is sealed and deleted from the chat, and Telegram itself sees your chats as it always does. Send /privacy in the bot for the whole of it.</Quiet>
      </section>
      <ChatsPlate state={state} />
      <RoutinesPlate state={state} />
      <AlertsPlate state={state} prefs={prefs} />
      <GroupsPlate state={state} />
      <NodePlate state={state} />
      <WaitingPlate state={state} />
      <section className="subpanel plate" aria-labelledby="tg-lock-title">
        <PlateHead number="08" id="tg-lock-title" title="Lockdown" lead="One step that revokes every app and agent key, turns off every ask link, takes your public self offline, ends every signed-in session and freezes your self. The same as /lockdown in the bot. Nothing is deleted." />
        <LockdownButton />
        <div className="row">
          <button
            type="button"
            className="button button-ghost"
            onClick={async () => {
              if (!window.confirm("Unlink Telegram from this vault? The bot stops keeping anything for it.")) return;
              await tg.unlink(api);
              await telegram.refresh();
            }}
          >
            Unlink Telegram
          </button>
        </div>
      </section>
    </>
  );
}

function ChatsPlate({ state }: { state: tg.TelegramState }) {
  const { api, vault, data, update } = useVault();
  const [form, setForm] = useState<TelegramSettings>(data.telegram);
  const [contacts, setContacts] = useState(data.telegram.alone.contacts.join("\n"));
  const [names, setNames] = useState(data.telegram.names.join(", "));
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const biz = state.link!.business.filter((b) => b.enabled);
  const voice = tg.voiceNote(data);
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      const next = await tg.saveTelegramSettings(api, vault, { ...data.telegram, ...form, alone: { ...form.alone, contacts: contacts.split(/[\n,]/) }, names: names.split(","), timeZone: form.timeZone === "UTC" ? browserTimeZone() : form.timeZone });
      update((d) => ({ ...d, telegram: next }));
      setForm(next);
      setSaved(true);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="subpanel plate" onSubmit={save} aria-label="Your chats">
      <PlateHead number="02" title="Your chats" lead="With Telegram Premium, connect the bot to your own chats: in Telegram, Settings, Business, Chatbots, add the bot and allow it to reply. Each message is sealed to your vault as it arrives.">
        <span className="plate-state" data-on={biz.length ? "true" : "false"}>
          {biz.length ? "Connected" : "Not connected"}
        </span>
      </PlateHead>
      {biz.length && !biz.some((b) => b.canReply) ? <Notice>Telegram has not given the bot the right to reply, so it can draft but not send. Allow it under Settings, Business, Chatbots.</Notice> : null}
      <Band label="Drafts" hint={voice ? "Drafts follow how you write, from the note How I write on Telegram." : "Import your Telegram export under Import, and drafts follow how you really write."}>
        {toggle("tg-drafts", form.drafts, (v) => setForm({ ...form, drafts: v }), "Draft a reply to each new message", "In your words, from your own earlier replies, or with your model when you set one. Nothing is sent until you tap Send.")}
        {toggle("tg-who", form.whoIsThis, (v) => setForm({ ...form, whoIsThis: v }), "Who is this? on a first message", "What your vault holds about them, and how long you have talked.")}
        {toggle("tg-learn", form.learn, (v) => setForm({ ...form, learn: v }), "Learn from my edits and my own messages", "Each change you make to a draft becomes a note in How I write.")}
        {toggle("tg-promises", form.promises, (v) => setForm({ ...form, promises: v }), "Keep track of what I promise", "Like \"I'll send it tomorrow\": you are reminded when it is due. The bot knows only the time.")}
      </Band>
      <Band label="Answering on its own" hint="Off by default. Anything outside these rules waits for your tap; a message that reads like an instruction to an AI always waits.">
        {toggle("tg-alone", form.alone.on, (v) => setForm({ ...form, alone: { ...form.alone, on: v } }), "Let my self send some replies on its own", "Only to the people below, only about the kinds you tick, up to the number a day.")}
        <div className="field">
          <label className="field-label" htmlFor="tg-alone-contacts">
            People, by name or @username, one a line
          </label>
          <textarea id="tg-alone-contacts" className="textarea" rows={3} value={contacts} onChange={(e) => setContacts(e.target.value)} />
        </div>
        <fieldset className="limits-days">
          <legend className="field-label">About</legend>
          <div className="limits-day-row">
            {MESSAGE_KINDS.map((k: MessageKind) => (
              <label key={k} className="limits-day" htmlFor={`tg-kind-${k}`}>
                <input id={`tg-kind-${k}`} type="checkbox" checked={form.alone.kinds.includes(k)} onChange={(e) => setForm({ ...form, alone: { ...form.alone, kinds: e.target.checked ? [...form.alone.kinds, k] : form.alone.kinds.filter((x) => x !== k) } })} />
                <span>{KIND_LABEL[k]}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <div className="field">
          <label className="field-label" htmlFor="tg-alone-day">
            At most a day
          </label>
          <input id="tg-alone-day" className="input" type="number" min={0} max={200} value={form.alone.perDay} onChange={(e) => setForm({ ...form, alone: { ...form.alone, perDay: Number(e.target.value) } })} />
        </div>
      </Band>
      <Band label="In groups" hint="The names people call you there, so a catch-up knows what was said to you.">
        <input className="input" aria-label="Names people call you in groups" value={names} placeholder="sam, sammy" onChange={(e) => setNames(e.target.value)} />
      </Band>
      {error ? <Notice kind="error">{error}</Notice> : null}
      {saved ? <Notice kind="success">Saved.</Notice> : null}
      <div className="form-actions">
        <button type="submit" className="button button-primary" disabled={busy}>
          {busy ? "Saving" : "Save"}
        </button>
      </div>
      {data.telegram.promiseList.filter((p) => p.state === "open").length ? (
        <div className="tg-promises">
          <p className="band-label">Open promises</p>
          <ul className="list">
            {data.telegram.promiseList
              .filter((p) => p.state === "open")
              .slice(-10)
              .map((p) => (
                <li key={p.id} className="list-row">
                  <span className="list-row-title small">{promiseLine(p)}</span>
                  <button
                    type="button"
                    className="button button-small"
                    onClick={async () => {
                      const next = await tg.saveTelegramSettings(api, vault, { ...data.telegram, promiseList: data.telegram.promiseList.map((x) => (x.id === p.id ? { ...x, state: "done" as const } : x)) });
                      update((d) => ({ ...d, telegram: next }));
                    }}
                  >
                    Done
                  </button>
                </li>
              ))}
          </ul>
        </div>
      ) : null}
    </form>
  );
}

function RoutinesPlate({ state }: { state: tg.TelegramState }) {
  const { api, vault, data, update } = useVault();
  const [words, setWords] = useState("");
  const [error, setError] = useState<string | null>(null);
  const limit = state.limits.routines;
  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const parsed = parseRoutine(words, data.telegram.timeZone === "UTC" ? browserTimeZone() : data.telegram.timeZone);
    if (!parsed.ok) return setError(parsed.reason);
    if (data.telegram.routines.length >= limit) return setError(`You can keep ${limit} routines${limit < 50 ? "; holders keep more" : ""}.`);
    try {
      const next = await tg.saveTelegramSettings(api, vault, { ...data.telegram, routines: [...data.telegram.routines, { id: randomId(), words: words.trim(), schedule: parsed.schedule, action: parsed.action, on: true, createdAt: new Date().toISOString() }] });
      update((d) => ({ ...d, telegram: next }));
      setWords("");
    } catch (err) {
      setError(errorText(err));
    }
  };
  const remove = async (id: string) => {
    const next = await tg.saveTelegramSettings(api, vault, { ...data.telegram, routines: data.telegram.routines.filter((r) => r.id !== id) });
    update((d) => ({ ...d, telegram: next }));
  };
  return (
    <form className="subpanel plate" onSubmit={add} aria-label="Routines">
      <PlateHead number="03" title="Routines" lead="Write what your self should do, and when, in plain words. The bot is told only when each one runs; what it says stays in your vault.">
        <span className="plate-state" data-on={data.telegram.routines.length ? "true" : "false"}>
          {data.telegram.routines.length} of {limit}
        </span>
      </PlateHead>
      <div className="field">
        <label className="field-label" htmlFor="tg-routine">
          A routine
        </label>
        <input id="tg-routine" className="input" value={words} placeholder="every weekday at 8:30 send me my day" onChange={(e) => setWords(e.target.value)} />
        <span className="field-hint">For example: every Friday at 5pm catch me up on Design team; every evening remind me to log my hours; when Jonas writes, draft a reply and ask me.</span>
      </div>
      {error ? <Notice kind="error">{error}</Notice> : null}
      <div className="form-actions">
        <button type="submit" className="button button-primary" disabled={!words.trim()}>
          Add the routine
        </button>
      </div>
      {data.telegram.routines.length ? (
        <ul className="list" data-testid="tg-routines">
          {data.telegram.routines.map((r) => (
            <li key={r.id} className="list-row">
              <div className="list-row-main">
                <p className="list-row-title">{routineWords(r)}</p>
                <p className="list-row-meta">You wrote: {r.words}</p>
              </div>
              <button type="button" className="button button-small button-ghost" onClick={() => void remove(r.id)}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <Quiet>No routines yet.</Quiet>
      )}
      {state.tier === "none" ? <Quiet>Holders keep more routines, more agents that may ask them in Telegram, and group memory. Everything else here works the same for everyone, with no daily limit.</Quiet> : null}
    </form>
  );
}

function AlertsPlate({ state, prefs }: { state: tg.TelegramState; prefs: (p: Parameters<typeof tg.setPrefs>[1]) => Promise<void> }) {
  const { api, data } = useVault();
  const link = state.link!;
  const apps = data.apps.filter((a) => !a.revokedAt);
  const pref = (id: string) => link.apps.find((a) => a.appId === id);
  return (
    <section className="subpanel plate" aria-labelledby="tg-alerts-title">
      <PlateHead number="04" id="tg-alerts-title" title="Alerts and your log" lead="What the bot tells you without being asked." />
      <Band label="In the bot">
        {toggle("tg-alert-reads", link.alerts, (v) => void prefs({ alerts: v }), "Unusual reads", "When an app reads far more than it usually does, with a button that revokes it at once.")}
        {toggle("tg-alert-seals", link.sealPosts, (v) => void prefs({ sealPosts: v }), "Each hour's seal of my log", "Posted when an hour with lines of your log is sealed. /verify checks them.")}
        {toggle("tg-alert-live", link.liveLog, (v) => void prefs({ liveLog: v }), "My read log, live", "Every new line of your read log, as it happens.")}
        {toggle("tg-alert-here", link.checkins, (v) => void prefs({ checkins: v }), "Still here? for my legacy plan", "When you have been away a quarter of your plan's period, one tap checks in.")}
      </Band>
      <Band label="Apps" hint="App names are encrypted in your vault, so the bot calls each app by when it was connected. Give it a name to use if you like; that name is kept by the server in plain text.">
        {apps.length === 0 ? <Quiet>No apps connected.</Quiet> : null}
        {apps.map((a) => (
          <div key={a.id} className="tg-app-row">
            <p className="small">
              <strong>{a.name}</strong>
            </p>
            <input
              className="input"
              aria-label={`Name the bot uses for ${a.name}`}
              defaultValue={pref(a.id)?.label ?? ""}
              placeholder="No name given to the bot"
              onBlur={(e) => void api.put(`telegram/apps/${a.id}`, { label: e.target.value.trim() || null })}
            />
            {toggle(`tg-asks-${a.id}`, pref(a.id)?.asks ?? true, (v) => void api.put(`telegram/apps/${a.id}`, { asks: v }), "May ask me in Telegram", "Through the connector's ask_owner tool.")}
          </div>
        ))}
        <Quiet>Up to {state.limits.askers} apps may ask you in Telegram at a time{state.tier === "none" ? "; holders can let more" : ""}.</Quiet>
      </Band>
    </section>
  );
}

function GroupsPlate({ state }: { state: tg.TelegramState }) {
  const { api, vault, data, update } = useVault();
  const link = state.link!;
  const spaces = memorySpaces(data);
  return (
    <section className="subpanel plate" aria-labelledby="tg-groups-title">
      <PlateHead number="05" id="tg-groups-title" title="Groups" lead="Add the bot to a group. /catchup there keeps its messages sealed for you alone, for up to seven days, and sends you what you missed in private. /groupmemory asks every member before a shared history is kept." />
      {link.catchup.length ? (
        <ul className="list">
          {link.catchup.map((g) => (
            <li key={g.chat} className="list-row">
              <span className="list-row-title">{g.title}</span>
              <span className="list-row-meta">Catch-up on since {formatDateTime(g.since)}</span>
            </li>
          ))}
        </ul>
      ) : (
        <Quiet>Catch-up is not on in any group.</Quiet>
      )}
      {link.gmem.length ? (
        <Band label="Group memory" hint="Pick the shared memory each group's history goes into. Until then its messages wait, sealed.">
          {link.gmem.map((g) => (
            <div key={g.chat} className="field">
              <label className="field-label" htmlFor={`tg-gmem-${g.chat}`}>
                Group {g.chat} ({g.state === "on" ? "on" : g.state === "paused" ? "paused for a new member" : `${g.agreed} of ${g.members} said yes`})
              </label>
              <select
                id={`tg-gmem-${g.chat}`}
                className="input"
                value={data.telegram.groupSpaces[g.chat] ?? ""}
                onChange={async (e) => {
                  const next = await tg.saveTelegramSettings(api, vault, { ...data.telegram, groupSpaces: { ...data.telegram.groupSpaces, [g.chat]: e.target.value } });
                  update((d) => ({ ...d, telegram: next }));
                }}
              >
                <option value="">Not picked yet</option>
                {spaces.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </div>
          ))}
          {spaces.length === 0 ? <Quiet>Make a shared memory under Shared memory first.</Quiet> : null}
        </Band>
      ) : null}
      {!state.limits.groupMemory ? <Quiet>Group memory comes with holding Sigil.</Quiet> : null}
    </section>
  );
}

function NodePlate({ state }: { state: tg.TelegramState }) {
  const { api, vault, data, telegram } = useVault();
  const link = state.link!;
  const choices = useMemo(() => data.folders.filter((f) => !f.protect), [data.folders]);
  const [picked, setPicked] = useState<string[]>(() => choices.filter((f) => ["Telegram", "How I write"].includes(f.name) || (data.self?.folderIds ?? []).includes(f.id)).map((f) => f.id));
  const [key, setKey] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const site = typeof window === "undefined" ? "" : window.location.origin;
  const make = async () => {
    setBusy(true);
    setError(null);
    try {
      const folders = choices.filter((f) => picked.includes(f.id));
      const app = await ops.connectApp(api, vault, { name: "Telegram node", kind: "other" }, folders);
      const fresh = await ops.loadVault(api, vault);
      const view = fresh.apps.find((a) => a.id === app.appId);
      if (view && fresh.model && fresh.self) await setAppSelf(api, vault, fresh, view, true);
      await tg.setUpNode(api, vault, fresh, state, { id: app.appId, secret: parseAppKey(app.appKey).secret });
      setKey(app.appKey);
      await telegram.refresh();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="subpanel plate" aria-labelledby="tg-node-title">
      <PlateHead number="06" id="tg-node-title" title="Your own node" lead="Your self answering in Telegram around the clock, from a server in your own cloud account, with a key only it and your vault hold. Sigil does not run it.">
        <span className="plate-state" data-on={link.node?.online ? "true" : "false"}>
          {link.node ? (link.node.online ? "Online" : link.node.seenAt ? `Last seen ${formatDateTime(link.node.seenAt)}` : "Not started yet") : "None"}
        </span>
      </PlateHead>
      {error ? <Notice kind="error">{error}</Notice> : null}
      {key ? (
        <div className="subpanel" data-testid="tg-node-key">
          <p className="small">Copy the node&apos;s key now: it is shown once. Paste it as SIGIL_APP_KEY when you deploy, with SIGIL_URL set to {site}.</p>
          <p className="mono small capture-key-text">{key}</p>
          <CopyButton text={key} label="Copy the key" />
          <div className="row">
            <a className="button" href="https://render.com/deploy?repo=https://github.com/SeierkDeveloper/Sigil" target="_blank" rel="noreferrer">
              Deploy on Render
            </a>
            <a className="button" href="https://cloud.digitalocean.com/apps/new?repo=https://github.com/SeierkDeveloper/Sigil/tree/main" target="_blank" rel="noreferrer">
              Deploy on DigitalOcean
            </a>
            <a className="button button-ghost" href="/node" target="_blank" rel="noreferrer">
              Every step, and Docker
            </a>
          </div>
        </div>
      ) : link.node ? (
        <div className="row">
          <p className="small">The node reads the folders you gave it and answers when the bot seals something for you.</p>
          <button
            type="button"
            className="button button-ghost"
            onClick={async () => {
              await api.del("telegram/node");
              await telegram.refresh();
            }}
          >
            Stop using the node
          </button>
        </div>
      ) : (
        <>
          <Band label="What it may read" hint="Its own key opens only these folders. Telegram and How I write let drafts sound like you.">
            {choices.map((f) => (
              <label key={f.id} className="checkbox" htmlFor={`tg-node-${f.id}`}>
                <input id={`tg-node-${f.id}`} type="checkbox" checked={picked.includes(f.id)} onChange={(e) => setPicked(e.target.checked ? [...picked, f.id] : picked.filter((x) => x !== f.id))} />
                <span>{f.name}</span>
              </label>
            ))}
          </Band>
          <div className="form-actions">
            <button type="button" className="button button-primary" onClick={() => void make()} disabled={busy}>
              {busy ? "Making the key" : "Make the node's key"}
            </button>
          </div>
          {!data.model ? <Quiet>Without a model key under AI self the node drafts from your own earlier replies only.</Quiet> : null}
        </>
      )}
    </section>
  );
}

function WaitingPlate({ state }: { state: tg.TelegramState }) {
  const { api } = useVault();
  const [items, setItems] = useState<{ id: string; kind: string; createdAt: string }[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    const load = () =>
      api
        .get<{ items: { id: string; kind: string; createdAt: string }[] }>("telegram/pending")
        .then((r) => alive && setItems(r.items.filter((i) => i.kind !== "mine" && i.kind !== "edit")))
        .catch(() => undefined);
    void load();
    const t = window.setInterval(load, 10_000);
    return () => {
      alive = false;
      window.clearInterval(t);
    };
  }, [api]);
  return (
    <section className="subpanel plate" aria-labelledby="tg-waiting-title">
      <PlateHead number="07" id="tg-waiting-title" title="Waiting here" lead={state.link!.mode === "sealed" ? "In Sealed mode what the bot sealed for you is opened only here: drafts to send, answers to read." : "What the bot sealed that your self has not worked on yet."}>
        <span className="plate-state" data-on={items.length ? "true" : "false"}>
          {plural(items.length, "item")}
        </span>
      </PlateHead>
      {open ? <TelegramItem id={open} state={state} onDone={() => setItems((x) => x.filter((i) => i.id !== open))} /> : null}
      {items.length ? (
        <ul className="list">
          {items.map((i) => (
            <li key={i.id} className="list-row">
              <span className="list-row-title">{i.kind === "dm" ? "A message to you" : i.kind === "ask" ? "Your question" : i.kind === "catchup" ? "A catch-up" : i.kind === "routine" ? "A routine" : i.kind === "reminder" ? "A promise that is due" : "Something to check"}</span>
              <span className="list-row-meta">{formatDateTime(i.createdAt)}</span>
              <button type="button" className="button button-small" onClick={() => setOpen(i.id)}>
                Open
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <Quiet>Nothing waits.</Quiet>
      )}
    </section>
  );
}

function LockdownButton() {
  const { api, telegram } = useVault();
  const [done, setDone] = useState<string | null>(null);
  return (
    <div className="row">
      <button
        type="button"
        className="button button-danger"
        onClick={async () => {
          if (!window.confirm("Lock everything now? Every app and agent key is revoked and every session ends, this one too.")) return;
          const r = await tg.lockdownNow(api);
          setDone(`Locked down: ${plural(r.apps, "key")} revoked, ${plural(r.links, "link")} turned off, ${plural(r.sessions, "session")} ended.`);
          await telegram.refresh().catch(() => undefined);
        }}
      >
        Lock everything now
      </button>
      {done ? <p className="small">{done}</p> : null}
    </div>
  );
}
