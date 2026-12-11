"use client";

import { useCallback, useEffect, useState } from "react";
import { introFitText, INTRO_MAX_ITEMS, INTRO_MIN_ABOUT, INTRO_NAME_CHARS, INTRO_NOTE_CHARS, type IntroCard, type IntroOverlap, type IntroReputation } from "@sigil/core";
import { TeamIcon } from "@/components/icons";
import { formatDate, formatDateTime, plural } from "@/lib/format";
import * as intros from "../introOps";
import { errorText, useVault } from "../context";
import { Empty, Notice, PlateHead, Quiet } from "../ui";
import { ItemsEditor } from "./Match";

/** Introductions: your self finds people worth meeting, ranks them by fit, and sends nothing without your yes. */
export function IntroductionsTab() {
  const { api, vault, data } = useVault();
  const [card, setCard] = useState<intros.CardState | null>(null);
  const [views, setViews] = useState<intros.IntroView[] | null>(null);
  const [comparing, setComparing] = useState(0);
  const [editing, setEditing] = useState(false);
  const [looking, setLooking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const [c, list] = await Promise.all([intros.loadCard(api, vault), intros.listIntros(api)]);
    setCard(c);
    setComparing(list.comparing);
    setViews(await intros.openIntros(vault, list.intros));
  }, [api, vault]);

  // While this tab is open, introductions are read again every few seconds; the self's own work runs on its own.
  useEffect(() => {
    let alive = true;
    let busy = false;
    const tick = () => {
      if (busy) return;
      busy = true;
      load()
        .then(() => alive && setError(null))
        .catch((err) => alive && setError(errorText(err)))
        .finally(() => (busy = false));
    };
    tick();
    const t = window.setInterval(tick, 4000);
    return () => {
      alive = false;
      window.clearInterval(t);
    };
  }, [load]);

  const look = async () => {
    setLooking(true);
    setError(null);
    try {
      await intros.tendIntros(api, vault, data.box, { look: true });
      await load();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setLooking(false);
    }
  };

  const list = views ?? [];
  const requests = list.filter((v) => v.role === "candidate" && v.state === "sent");
  const ranked = intros.ranked(list);
  const sent = list.filter((v) => v.role === "seeker" && v.state === "sent");
  const connected = list.filter((v) => v.state === "connected");
  const ended = list.filter((v) => v.role === "seeker" && (v.state === "closed" || v.state === "withdrawn"));
  const on = !!card?.open && !!card.card;

  return (
    <div className="match intros">
      <div className="panel-header">
        <h2 className="panel-title">Introductions</h2>
        {on && !editing ? (
          <button type="button" className="button button-primary" onClick={() => void look()} disabled={looking}>
            <TeamIcon /> {looking ? "Comparing" : "Look in the pool now"}
          </button>
        ) : null}
      </div>
      <p className="small muted match-lead">
        Your self looks for people worth meeting among the vaults that turned introductions on, and ranks them by fit: what you look for that they are,
        what they look for that you are, what you share, and their sealed reputation if they show it. Your card is blinded on this device before it is
        compared, and a suggestion names nobody. Nothing that names you is sent until you say yes, and the two of you are connected only when they say yes
        too. A no is never shown to the one who asked.
      </p>
      {error ? <Notice kind="error">{error}</Notice> : null}
      {card === null ? null : !card.card || editing ? (
        <CardForm
          initial={card.card}
          open={card.open || !card.card}
          onDone={() => {
            setEditing(false);
            void load();
          }}
          onCancel={card.card ? () => setEditing(false) : undefined}
        />
      ) : (
        <CardPlate state={card} onEdit={() => setEditing(true)} onDone={() => void load()} />
      )}

      {requests.map((v) => (
        <RequestCard key={v.id} view={v} card={card?.card ?? null} onDone={() => void load()} />
      ))}

      {on ? (
        <section className="subpanel plate intro-ranked" aria-label="Suggestions, best fit first" data-testid="intro-suggestions">
          <PlateHead number="03" title="Suggestions, best fit first" lead="Counted on this device from blinded lists. No name, no vault code, nothing from their card: only how much fits." />
          {ranked.length ? (
            <ol className="intro-list">
              {ranked.map((v, i) => (
                <SuggestionRow key={v.id} view={v} rank={i + 1} card={card!.card!} onDone={() => void load()} />
              ))}
            </ol>
          ) : (
            <Quiet>{comparing ? `Your self is comparing your card with ${plural(comparing, "vault")}. The answers come in while their vaults are open.` : "Nobody to suggest yet. Your self looks again while your vault is open."}</Quiet>
          )}
        </section>
      ) : null}

      {sent.map((v) => (
        <SentCard key={v.id} view={v} onDone={() => void load()} />
      ))}
      {connected.map((v) => (
        <ConnectedCard key={v.id} view={v} onDone={() => void load()} />
      ))}
      {ended.map((v) => (
        <EndedCard key={v.id} view={v} onDone={() => void load()} />
      ))}
      {views && !on && !list.length && card?.card ? (
        <Empty icon={<TeamIcon />} title="Introductions are off">
          Your card stays in your vault. Turn introductions on to be compared again, and to compare.
        </Empty>
      ) : null}
    </div>
  );
}

function useAct(onDone: () => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      onDone();
      return true;
    } catch (err) {
      setError(errorText(err));
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, act };
}

function CardForm({ initial, open, onDone, onCancel }: { initial: IntroCard | null; open: boolean; onDone(): void; onCancel?: () => void }) {
  const { api, vault } = useVault();
  const [name, setName] = useState(initial?.name ?? "");
  const [note, setNote] = useState(initial?.note ?? "");
  const [about, setAbout] = useState<string[]>(initial?.about ?? []);
  const [seeking, setSeeking] = useState<string[]>(initial?.seeking ?? []);
  const [reputation, setReputation] = useState(initial?.reputation ?? false);
  const { busy, error, act } = useAct(onDone);
  const ready = !!name.trim() && about.length >= INTRO_MIN_ABOUT && seeking.length > 0;

  return (
    <form
      className="subpanel plate match-form"
      aria-label="Your introduction card"
      onSubmit={(e) => {
        e.preventDefault();
        void act(() => intros.saveCard(api, vault, { name, note, about, seeking, reputation }, open));
      }}
    >
      <PlateHead
        number="01"
        title="Your introduction card"
        lead="It stays in your vault, encrypted. Only blinded points made from it leave this device, and only to be compared with other cards."
      />
      {error ? <Notice kind="error">{error}</Notice> : null}
      <div className="grid grid-2">
        <div className="field">
          <label className="field-label" htmlFor="intro-name">
            Your name, once both of you say yes
          </label>
          <input id="intro-name" className="input" value={name} maxLength={INTRO_NAME_CHARS} onChange={(e) => setName(e.target.value)} required />
        </div>
        <div className="field">
          <label className="field-label" htmlFor="intro-note">
            A line about what you hope for
          </label>
          <input id="intro-note" className="input" value={note} maxLength={INTRO_NOTE_CHARS} onChange={(e) => setNote(e.target.value)} />
        </div>
      </div>
      <ItemsEditor
        id="intro-about"
        items={about}
        onChange={setAbout}
        label="What you are about"
        listLabel="You are about"
        max={INTRO_MAX_ITEMS}
        placeholder="Skills, work, interests, places"
        hint={<>At least {INTRO_MIN_ABOUT}, such as &ldquo;Rust&rdquo;, &ldquo;sailing&rdquo; or &ldquo;Oslo&rdquo;.</>}
      />
      <ItemsEditor
        id="intro-seeking"
        items={seeking}
        onChange={setSeeking}
        label="What you look for"
        listLabel="You look for"
        max={INTRO_MAX_ITEMS}
        placeholder="The people or skills you would like to meet"
        hint={<>Written the way someone would say what they are, such as &ldquo;industrial designer&rdquo;.</>}
      />
      <label className="checkbox intro-check">
        <input type="checkbox" checked={reputation} onChange={(e) => setReputation(e.target.checked)} />
        <span>Show the count of kept and broken verdicts about my vault with my fit. Others see the counts, never the agreements.</span>
      </label>
      <div className="form-actions">
        <button type="submit" className="button button-primary" disabled={busy || (open && !ready)}>
          {busy ? "Saving" : open ? "Save and turn introductions on" : "Save the card"}
        </button>
        {onCancel ? (
          <button type="button" className="button button-ghost" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
        ) : null}
      </div>
    </form>
  );
}

function CardPlate({ state, onEdit, onDone }: { state: intros.CardState; onEdit(): void; onDone(): void }) {
  const { api, vault } = useVault();
  const { busy, error, act } = useAct(onDone);
  const c = state.card!;
  return (
    <section className="subpanel plate intro-card" aria-label="Your introduction card" data-testid="intro-card">
      <PlateHead
        number="01"
        title={`Your card, as ${c.name}`}
        lead={state.open ? "Open to introductions. Your self compares it while your vault is open." : "Introductions are off. Nobody compares with your card, and you compare with nobody."}
      >
        <span className="plate-state" data-on={state.open ? "true" : "false"}>
          {state.open ? "On" : "Off"}
        </span>
      </PlateHead>
      {error ? <Notice kind="error">{error}</Notice> : null}
      <div className="intro-lists">
        <Chips label="You are about" items={c.about} />
        <Chips label="You look for" items={c.seeking} />
      </div>
      <p className="small faint meet-facts">{c.reputation ? "Your sealed reputation is shown with your fit, as counts." : "Your sealed reputation is not shown."}</p>
      <div className="form-actions meet-actions">
        <button type="button" className="button button-small" disabled={busy} onClick={onEdit}>
          Change the card
        </button>
        <button type="button" className={state.open ? "button button-small button-ghost" : "button button-small button-primary"} disabled={busy} onClick={() => void act(() => intros.saveCard(api, vault, c, !state.open))}>
          {state.open ? "Turn introductions off" : "Turn introductions on"}
        </button>
      </div>
    </section>
  );
}

function Chips({ label, items }: { label: string; items: string[] }) {
  if (!items.length) return null;
  return (
    <div className="intro-chips">
      <span className="faint small">{label}</span>
      <ul className="chips match-chips" aria-label={label}>
        {items.map((t) => (
          <li key={t} className="chip match-chip">
            <span>{t}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Reputation({ r }: { r: IntroReputation | null }) {
  if (!r) return <>Reputation not shown</>;
  if (!r.kept && !r.broken) return <>No verdicts yet</>;
  return (
    <>
      {r.kept} kept, {r.broken} broken, from {plural(r.vaults, "vault")}
    </>
  );
}

function FitMeter({ fit }: { fit: number }) {
  return (
    <span className="intro-fit" data-testid="intro-fit" aria-label={`Fit ${fit} of 100`}>
      <span className="intro-fit-number">{fit}</span>
      <span className="intro-fit-bar" aria-hidden="true">
        <span style={{ width: `${Math.max(2, fit)}%` }} />
      </span>
    </span>
  );
}

function SuggestionRow({ view, rank, card, onDone }: { view: intros.IntroView & { fit: number }; rank: number; card: IntroCard; onDone(): void }) {
  const { api, vault } = useVault();
  const { busy, error, act } = useAct(onDone);
  const [writing, setWriting] = useState(false);
  const [note, setNote] = useState("");
  return (
    <li className="intro-row" data-testid="intro-suggestion">
      <span className="intro-rank">{String(rank).padStart(2, "0")}</span>
      <div className="intro-row-body">
        <p className="intro-row-title">
          Someone in the pool <FitMeter fit={view.fit} />
        </p>
        <p className="small muted">{introFitText(view.counts!)}</p>
        <p className="small faint">
          <Reputation r={view.reputation} />. Compared {formatDateTime(view.server.updatedAt)}.
        </p>
        {error ? <Notice kind="error">{error}</Notice> : null}
        {writing ? (
          <div className="intro-send">
            <label className="field-label" htmlFor={`intro-line-${view.id}`}>
              A line for them, sent with your name
            </label>
            <input id={`intro-line-${view.id}`} className="input" value={note} maxLength={INTRO_NOTE_CHARS} onChange={(e) => setNote(e.target.value)} />
            <div className="form-actions">
              <button type="button" className="button button-primary button-small" disabled={busy} onClick={() => void act(() => intros.sendIntro(api, vault, view, card, note))}>
                {busy ? "Sending" : `Send with my yes, as ${card.name}`}
              </button>
              <button type="button" className="button button-ghost button-small" disabled={busy} onClick={() => setWriting(false)}>
                Cancel
              </button>
            </div>
          </div>
        ) : (
          <div className="form-actions">
            <button type="button" className="button button-small" disabled={busy} onClick={() => setWriting(true)}>
              Introduce me
            </button>
            <button type="button" className="button button-small button-ghost" disabled={busy} onClick={() => void act(() => intros.dismissIntro(api, view.id))}>
              Not now
            </button>
          </div>
        )}
      </div>
    </li>
  );
}

function Shared({ o }: { o: IntroOverlap }) {
  return (
    <div className="intro-lists">
      <Chips label="They look for, and you are" items={o.wanted} />
      <Chips label="You look for, and they are" items={o.found} />
      <Chips label="You both are" items={o.common} />
    </div>
  );
}

function RequestCard({ view, card, onDone }: { view: intros.IntroView; card: IntroCard | null; onDone(): void }) {
  const { api, vault } = useVault();
  const { busy, error, act } = useAct(onDone);
  const [note, setNote] = useState("");
  const name = view.peerName ?? "Another vault";
  return (
    <section className="subpanel plate match-invite intro-request" aria-label={`Introduction from ${name}`} data-testid="intro-request">
      <PlateHead number="02" title={`${name} would like to be introduced`} lead={view.server.expiresAt ? `It waits for your answer until ${formatDate(view.server.expiresAt!)}. A no is never shown to them.` : undefined}>
        {view.fit != null ? <FitMeter fit={view.fit} /> : null}
      </PlateHead>
      {view.peerNote ? <p className="meet-note">&ldquo;{view.peerNote}&rdquo;</p> : null}
      {view.overlap ? <Shared o={{ common: view.overlap.common, found: view.overlap.found, wanted: view.overlap.wanted }} /> : null}
      <p className="small faint meet-facts">
        Counted by your own vault from your card. {view.checked ? "The counts they sent are the same." : "The counts they sent are not the ones your vault counted; yours are shown."} Their
        reputation: <Reputation r={view.reputation} />.
      </p>
      {view.broken ? <Notice kind="error">This introduction could not be opened: it was not written to your vault.</Notice> : null}
      {error ? <Notice kind="error">{error}</Notice> : null}
      <div className="field">
        <label className="field-label" htmlFor={`intro-reply-${view.id}`}>
          A line for them, if you say yes
        </label>
        <input id={`intro-reply-${view.id}`} className="input" value={note} maxLength={INTRO_NOTE_CHARS} onChange={(e) => setNote(e.target.value)} />
      </div>
      <div className="form-actions">
        <button type="button" className="button button-primary" disabled={busy || !card || !view.overlap} onClick={() => void act(() => intros.acceptIntro(api, vault, view, card!, note))}>
          {busy ? "Connecting" : `Say yes, as ${card?.name ?? "you"}`}
        </button>
        <button type="button" className="button button-ghost" disabled={busy} onClick={() => void act(() => intros.declineIntro(api, view.id))}>
          No thanks
        </button>
      </div>
    </section>
  );
}

function SentCard({ view, onDone }: { view: intros.IntroView; onDone(): void }) {
  const { api } = useVault();
  const { busy, error, act } = useAct(onDone);
  return (
    <section className="subpanel plate meet-card intro-sent" data-state="sent" aria-label="Introduction sent" data-testid="intro-sent">
      <PlateHead number="04" title="Sent with your yes" lead={`Waiting for their yes until ${formatDate(view.server.expiresAt!)}. If it does not come, it closes then, and you are not told why.`}>
        <span className="plate-state" data-on="false">
          Waiting
        </span>
      </PlateHead>
      {view.counts ? <p className="small muted">{introFitText(view.counts)}</p> : null}
      {view.myNote ? <p className="meet-note">&ldquo;{view.myNote}&rdquo;</p> : null}
      {error ? <Notice kind="error">{error}</Notice> : null}
      <div className="form-actions meet-actions">
        <button type="button" className="button button-small button-ghost" disabled={busy} onClick={() => void act(() => intros.withdrawIntro(api, view.id))}>
          Take it back
        </button>
      </div>
    </section>
  );
}

function ConnectedCard({ view, onDone }: { view: intros.IntroView; onDone(): void }) {
  const { api, goTo } = useVault();
  const { busy, error, act } = useAct(onDone);
  const name = view.peerName ?? "Your new contact";
  return (
    <section className="subpanel plate meet-card intro-connected" data-state="connected" aria-label={`Connected with ${name}`} data-testid="intro-connected">
      <PlateHead number="05" title={`You and ${name}`} lead="Both of you said yes. Your vaults open an encrypted room for the two of you while they are open.">
        <span className="plate-state" data-on="true">
          Connected
        </span>
      </PlateHead>
      {view.peerNote ? <p className="meet-note">&ldquo;{view.peerNote}&rdquo;</p> : null}
      {view.overlap ? <Shared o={view.overlap} /> : null}
      {error ? <Notice kind="error">{error}</Notice> : null}
      <p className="small faint meet-facts">Connected {formatDateTime(view.server.updatedAt)}.</p>
      <div className="form-actions meet-actions">
        {view.server.roomId ? (
          <button type="button" className="button button-small" onClick={() => goTo("rooms")}>
            Open the room
          </button>
        ) : (
          <Quiet>The room opens the next time the vault that asked is open.</Quiet>
        )}
        <button type="button" className="button button-small button-ghost" disabled={busy} onClick={() => void act(() => intros.removeIntro(api, view.id))}>
          Remove from my list
        </button>
      </div>
    </section>
  );
}

function EndedCard({ view, onDone }: { view: intros.IntroView; onDone(): void }) {
  const { api } = useVault();
  const { busy, error, act } = useAct(onDone);
  return (
    <section className="subpanel plate meet-card intro-ended" data-state="closed" aria-label="An introduction that did not go ahead" data-testid="intro-ended">
      <PlateHead number="--" title={view.state === "withdrawn" ? "You took it back" : "It did not go ahead"} lead="Nobody learned who the other is." />
      {error ? <Notice kind="error">{error}</Notice> : null}
      <div className="form-actions meet-actions">
        <button type="button" className="button button-small button-ghost" disabled={busy} onClick={() => void act(() => intros.removeIntro(api, view.id))}>
          Remove from my list
        </button>
      </div>
    </section>
  );
}
