"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { cleanMatchItems, MATCH_MAX_ITEMS, MATCH_ITEM_CHARS, MATCH_NOTE_CHARS, normalizeMatchItem, parseVaultCode, vaultFingerprint } from "@sigil/core";
import { CloseIcon, MeetIcon, PlusIcon } from "@/components/icons";
import { formatDateTime, plural } from "@/lib/format";
import * as match from "../matchOps";
import { errorText, useVault } from "../context";
import { Empty, Fingerprint, Notice, PlateHead, Quiet } from "../ui";

const STATE_WORD: Record<match.MatchView["state"], string> = {
  invited: "Waiting for a yes",
  answered: "Finishing",
  done: "Done",
  declined: "Declined",
  stopped: "Stopped",
};

/** Private matching: two selves compare lists, and each sees only what both hold. */
export function MatchTab() {
  const { api, vault, data } = useVault();
  const [matches, setMatches] = useState<{ server: match.ServerMatch[]; views: match.MatchView[] } | null>(null);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const r = await api.get<{ matches: match.ServerMatch[] }>("matches");
    const views = await match.openMatches(vault, data.box, r.matches);
    setMatches({ server: r.matches, views });
  }, [api, vault, data.box]);

  // While this tab is open the matches are read again every few seconds; the inviter's last step runs on its own.
  useEffect(() => {
    let alive = true;
    const tick = () =>
      load()
        .then(() => alive && setError(null))
        .catch((err) => alive && setError(errorText(err)));
    void tick();
    const t = window.setInterval(() => void tick(), 3000);
    return () => {
      alive = false;
      window.clearInterval(t);
    };
  }, [load]);

  // The list this owner used last time, to start from.
  const lastItems = useMemo(() => matches?.views.find((m) => m.record?.items.length)?.record?.items ?? [], [matches]);
  const views = matches?.views ?? [];
  const invites = views.filter((m) => m.role === "invitee" && m.state === "invited");
  const rest = views.filter((m) => !(m.role === "invitee" && m.state === "invited"));

  return (
    <div className="match">
      <div className="panel-header">
        <h2 className="panel-title">Private matching</h2>
        {!starting ? (
          <button type="button" className="button button-primary" onClick={() => setStarting(true)} disabled={!data.box}>
            <MeetIcon /> Match with another self
          </button>
        ) : null}
      </div>
      <p className="small muted match-lead">
        Two selves compare what they would match on, and each sees only what both hold, never the rest. Your list is blinded on this device before it leaves,
        with a secret only this match uses, and every step is encrypted between the two vaults. Sigil passes the steps on and cannot read them. The other side
        learns how long your list is, and nothing else about what is not shared.
      </p>
      {!data.box ? <Notice>Reload your vault once: matching needs its vault key.</Notice> : null}
      {error ? <Notice kind="error">{error}</Notice> : null}
      {starting ? (
        <StartForm
          initial={lastItems}
          onDone={() => {
            setStarting(false);
            void load();
          }}
        />
      ) : null}
      {invites.map((m) => (
        <AnswerCard key={m.id} view={m} server={matches!.server.find((s) => s.id === m.id)!} initial={lastItems} onDone={() => void load()} />
      ))}
      {matches && views.length === 0 && !starting ? (
        <Empty icon={<MeetIcon />} title="No matches yet">
          Ask someone for their vault code (under Folders, Your vault code), list what you would match on, and see what you have in common.
        </Empty>
      ) : null}
      {rest.map((m) => (
        <MatchCard key={m.id} view={m} onDone={() => void load()} />
      ))}
    </div>
  );
}

/** The list editor: type and press Enter, or pick from the tags in your vault. Nothing here leaves the device as written. */
export function ItemsEditor({
  id,
  items,
  onChange,
  label = "What you would match on",
  max = MATCH_MAX_ITEMS,
  placeholder = "Interests, skills, what you look for, places, tools",
  listLabel = "Your list",
  hint = <>One thing each, such as &ldquo;Rust&rdquo;, &ldquo;climbing&rdquo; or &ldquo;looking for a designer&rdquo;. Case and spacing do not matter.</>,
}: {
  id: string;
  items: string[];
  onChange(items: string[]): void;
  label?: string;
  max?: number;
  placeholder?: string;
  listLabel?: string;
  hint?: React.ReactNode;
}) {
  const { data } = useVault();
  const [draft, setDraft] = useState("");
  const have = new Set(items.map(normalizeMatchItem));
  const suggestions = useMemo(() => {
    const counts = new Map<string, { tag: string; n: number }>();
    for (const m of data.memories) {
      for (const t of m.tags) {
        const k = normalizeMatchItem(t);
        if (!k) continue;
        const c = counts.get(k) ?? { tag: t, n: 0 };
        c.n++;
        counts.set(k, c);
      }
    }
    return [...counts.entries()]
      .sort((a, b) => b[1].n - a[1].n)
      .slice(0, 16)
      .map(([, c]) => c.tag);
  }, [data.memories]);
  const add = (text: string) => {
    const next = cleanMatchItems([...items, ...text.split(/[,\n]/)]).slice(0, max);
    onChange(next);
    setDraft("");
  };
  const full = items.length >= max;
  return (
    <div className="field match-items">
      <label className="field-label" htmlFor={id}>
        {label}
      </label>
      {items.length ? (
        <ul className="chips match-chips" aria-label={listLabel}>
          {items.map((t) => (
            <li key={t} className="chip match-chip">
              <span>{t}</span>
              <button type="button" className="icon-link" aria-label={`Remove ${t}`} onClick={() => onChange(items.filter((x) => x !== t))}>
                <CloseIcon />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="match-add">
        <input
          id={id}
          className="input"
          value={draft}
          maxLength={MATCH_ITEM_CHARS * 4}
          disabled={full}
          placeholder={placeholder}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              if (draft.trim()) add(draft);
            }
          }}
          autoComplete="off"
        />
        <button type="button" className="button button-small" disabled={!draft.trim() || full} onClick={() => add(draft)}>
          <PlusIcon /> Add
        </button>
      </div>
      <span className="field-hint">
        {items.length} of {max}. {hint}
      </span>
      {suggestions.some((t) => !have.has(normalizeMatchItem(t))) ? (
        <div className="match-suggest" role="group" aria-label="From the tags in your vault">
          <span className="faint small">From your vault&apos;s tags</span>
          {suggestions
            .filter((t) => !have.has(normalizeMatchItem(t)))
            .map((t) => (
              <button key={t} type="button" className="chip match-suggestion" disabled={full} onClick={() => add(t)}>
                + {t}
              </button>
            ))}
        </div>
      ) : null}
    </div>
  );
}

function StartForm({ initial, onDone }: { initial: string[]; onDone(): void }) {
  const { api, vault, data } = useVault();
  const [code, setCode] = useState("");
  const [label, setLabel] = useState("");
  const [me, setMe] = useState("");
  const [note, setNote] = useState("");
  const [items, setItems] = useState<string[]>(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  let fingerprint: string | null = null;
  let codeError: string | null = null;
  if (code.trim()) {
    try {
      fingerprint = vaultFingerprint(parseVaultCode(code));
    } catch (err) {
      codeError = errorText(err);
    }
  }

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!data.box) return;
    setBusy(true);
    setError(null);
    try {
      await match.startMatch(api, vault, data.box, { code, label, me, note, items });
      onDone();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="subpanel plate match-form" onSubmit={submit} aria-label="Match with another self">
      <PlateHead number="01" title="Match with another self" lead="Their owner gets the match in their vault, adds their own list and says yes. Nothing is compared before that." />
      {error ? <Notice kind="error">{error}</Notice> : null}
      <div className="field">
        <label className="field-label" htmlFor="match-code">
          Their vault code
        </label>
        <input id="match-code" className="input mono" value={code} onChange={(e) => setCode(e.target.value)} placeholder="sigil_vault..." autoComplete="off" spellCheck={false} required />
        <span className="field-hint" aria-live="polite">
          {codeError ?? (fingerprint ? "Ask them to read their fingerprint to you; it must match the one below." : "They find it in their vault, under Folders.")}
        </span>
        {fingerprint ? <Fingerprint value={fingerprint} /> : null}
      </div>
      <ItemsEditor id="match-item" items={items} onChange={setItems} />
      <div className="field">
        <label className="field-label" htmlFor="match-note">
          A line for them
        </label>
        <input id="match-note" className="input" value={note} maxLength={MATCH_NOTE_CHARS} onChange={(e) => setNote(e.target.value)} placeholder="For example: met at the Robinhood Chain call, curious what we share" />
      </div>
      <div className="grid grid-2">
        <div className="field">
          <label className="field-label" htmlFor="match-label">
            What you call them
          </label>
          <input id="match-label" className="input" value={label} maxLength={80} onChange={(e) => setLabel(e.target.value)} placeholder="Only you see this" required />
        </div>
        <div className="field">
          <label className="field-label" htmlFor="match-me">
            Your name, as they see it
          </label>
          <input id="match-me" className="input" value={me} maxLength={80} onChange={(e) => setMe(e.target.value)} required />
        </div>
      </div>
      <div className="form-actions">
        <button type="submit" className="button button-primary" disabled={busy || !fingerprint || !label.trim() || !me.trim() || !items.length}>
          {busy ? "Blinding and sending" : "Start the match"}
        </button>
        <button type="button" className="button button-ghost" onClick={onDone} disabled={busy}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function AnswerCard({ view, server, initial, onDone }: { view: match.MatchView; server: match.ServerMatch; initial: string[]; onDone(): void }) {
  const { api, vault, data } = useVault();
  const [label, setLabel] = useState(view.peerName);
  const [me, setMe] = useState("");
  const [items, setItems] = useState<string[]>(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const act = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      onDone();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="subpanel plate match-invite" aria-label={`Match from ${view.peerName}`} data-testid="match-invite">
      <PlateHead number="02" title={`${view.peerName} wants to see what you share`} lead={`They brought ${plural(view.peerCount ?? 0, "item")}. You see only the ones you hold too.`}>
        <span className="plate-state" data-on="false">
          Waiting for you
        </span>
      </PlateHead>
      {view.note ? <p className="meet-note">&ldquo;{view.note}&rdquo;</p> : null}
      <p className="small muted meet-their-vault">
        Their vault: <Fingerprint value={vaultFingerprint(view.peerKey)} />. Compare it with what they read to you if you are not sure who this is.
      </p>
      {error ? <Notice kind="error">{error}</Notice> : null}
      <ItemsEditor id={`answer-item-${view.id}`} items={items} onChange={setItems} />
      <div className="grid grid-2">
        <div className="field">
          <label className="field-label" htmlFor={`answer-label-${view.id}`}>
            What you call them
          </label>
          <input id={`answer-label-${view.id}`} className="input" value={label} maxLength={80} onChange={(e) => setLabel(e.target.value)} />
        </div>
        <div className="field">
          <label className="field-label" htmlFor={`answer-me-${view.id}`}>
            Your name, as they see it
          </label>
          <input id={`answer-me-${view.id}`} className="input" value={me} maxLength={80} onChange={(e) => setMe(e.target.value)} />
        </div>
      </div>
      <div className="form-actions">
        <button
          type="button"
          className="button button-primary"
          disabled={busy || !me.trim() || !items.length || !data.box}
          onClick={() => void act(() => match.answerMatch(api, vault, data.box!, server, { label, me, items }))}
        >
          {busy ? "Blinding and sending" : "Say yes and compare"}
        </button>
        <button type="button" className="button button-ghost" disabled={busy} onClick={() => void act(() => match.declineMatch(api, view.id))}>
          Decline
        </button>
      </div>
    </section>
  );
}

function MatchCard({ view, onDone }: { view: match.MatchView; onDone(): void }) {
  const { api } = useVault();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const open = view.state === "invited" || view.state === "answered";
  const name = view.record?.label && view.record.label !== "Another vault" ? view.record.label : view.peerName;
  const mineCount = view.record?.items.length ?? 0;

  const act = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      onDone();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const line =
    view.state === "invited"
      ? `Waiting for ${name} to add their list and say yes.`
      : view.state === "answered"
        ? view.role === "inviter"
          ? "They said yes. Your vault finishes the match now."
          : `Waiting for ${name}'s vault to finish the match. It does so the next time it is open.`
        : view.state === "declined"
          ? `${name} said no.`
          : view.state === "stopped"
            ? "The match was stopped."
            : view.shared?.length
              ? `You share ${plural(view.shared.length, "thing")}.`
              : "You share nothing on these lists.";

  return (
    <section className="subpanel plate match-card" data-state={view.state} data-testid="match-card" aria-label={`Match with ${name}`}>
      <PlateHead number={view.role === "inviter" ? "Out" : "In"} title={name} lead={line}>
        <span className="plate-state" data-on={open ? "true" : "false"}>
          {STATE_WORD[view.state]}
        </span>
      </PlateHead>
      {view.state === "done" && view.shared ? (
        view.shared.length ? (
          <ul className="match-shared" aria-label="What you both hold" data-testid="match-shared">
            {view.shared.map((t) => (
              <li key={t}>{t}</li>
            ))}
          </ul>
        ) : (
          <Quiet>Nothing on your list is on theirs.</Quiet>
        )
      ) : null}
      <p className="small faint meet-facts">
        Started {formatDateTime(view.createdAt)}. You brought {plural(mineCount, "item")}
        {view.peerCount != null ? `, they brought ${view.peerCount}` : ""}.
        {view.state === "done" ? " The rest of each list stays unseen, and the secrets that blinded them are gone." : ""}
      </p>
      {view.broken ? <Notice kind="error">A step of this match could not be opened: it was not written by either vault.</Notice> : null}
      {error ? <Notice kind="error">{error}</Notice> : null}
      <div className="form-actions meet-actions">
        {open ? (
          <button type="button" className="button button-small button-danger" disabled={busy} onClick={() => void act(() => match.stopMatch(api, view.id))}>
            Stop
          </button>
        ) : (
          <button type="button" className="button button-small button-ghost" disabled={busy} onClick={() => void act(() => match.removeMatch(api, view.id))}>
            Remove from my list
          </button>
        )}
      </div>
    </section>
  );
}
