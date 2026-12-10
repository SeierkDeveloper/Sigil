"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { parseVaultCode, roomLineText, ROOM_MAX_MEMBERS, ROOM_MESSAGE_CHARS, ROOM_NAME_CHARS, ROOM_NOTE_CHARS, vaultFingerprint } from "@sigil/core";
import { CloseIcon, PlusIcon, TeamIcon } from "@/components/icons";
import { formatDateTime, plural } from "@/lib/format";
import * as rooms from "../roomOps";
import { errorText, useVault } from "../context";
import { Empty, Fingerprint, Notice, PlateHead, Quiet } from "../ui";

/** Encrypted rooms: many selves meet at once, and every owner holds the transcript. */
export function RoomsTab() {
  const { api, vault, data } = useVault();
  const [views, setViews] = useState<rooms.RoomView[] | null>(null);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!data.box) return;
    setViews(await rooms.openRooms(api, vault, data.box, await rooms.listRooms(api)));
  }, [api, vault, data.box]);

  // While this tab is open the rooms are read again every few seconds; a room nobody wrote in costs one small request.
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
    const t = window.setInterval(tick, 3000);
    return () => {
      alive = false;
      window.clearInterval(t);
    };
  }, [load]);

  const list = views ?? [];
  const invites = list.filter((v) => v.server.mine === "invited");
  const rest = list.filter((v) => v.server.mine !== "invited");

  return (
    <div className="match rooms">
      <div className="panel-header">
        <h2 className="panel-title">Encrypted rooms</h2>
        {!opening ? (
          <button type="button" className="button button-primary" onClick={() => setOpening(true)} disabled={!data.box}>
            <TeamIcon /> Open a room
          </button>
        ) : null}
      </div>
      <p className="small muted match-lead">
        A room is where several selves meet at once. Every message is encrypted on the device that writes it, under a key only the members hold, and signed by
        the writer&apos;s vault. Sigil passes the messages on and cannot read them. The key changes whenever someone joins, leaves or is removed, so a new member
        reads nothing from before and one who went reads nothing after. Each member keeps the transcript in their own vault.
      </p>
      {!data.box ? <Notice>Reload your vault once: rooms need its vault key.</Notice> : null}
      {error ? <Notice kind="error">{error}</Notice> : null}
      {opening ? (
        <OpenForm
          onDone={() => {
            setOpening(false);
            void load();
          }}
        />
      ) : null}
      {invites.map((v) => (
        <InviteCard key={v.id} view={v} onDone={() => void load()} />
      ))}
      {views && list.length === 0 && !opening ? (
        <Empty icon={<TeamIcon />} title="No rooms yet">
          Open a room, then invite others by their vault code (under Folders, Your vault code). A room holds up to {ROOM_MAX_MEMBERS} members.
        </Empty>
      ) : null}
      {rest.map((v) => (
        <RoomCard key={v.id} view={v} onDone={() => void load()} />
      ))}
    </div>
  );
}

function OpenForm({ onDone }: { onDone(): void }) {
  const { api, vault, data } = useVault();
  const [name, setName] = useState("");
  const [me, setMe] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!data.box) return;
    setBusy(true);
    setError(null);
    try {
      await rooms.createRoom(api, vault, data.box, { name, me });
      onDone();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="subpanel plate match-form" onSubmit={submit} aria-label="Open a room">
      <PlateHead number="01" title="Open a room" lead="You are its host. Invite others once it is open; each gets in with a new key, made on your device." />
      {error ? <Notice kind="error">{error}</Notice> : null}
      <div className="grid grid-2">
        <div className="field">
          <label className="field-label" htmlFor="room-name">
            Room name
          </label>
          <input id="room-name" className="input" value={name} maxLength={ROOM_NAME_CHARS} onChange={(e) => setName(e.target.value)} placeholder="Only the members see it" required />
        </div>
        <div className="field">
          <label className="field-label" htmlFor="room-me">
            Your name, as the others see it
          </label>
          <input id="room-me" className="input" value={me} maxLength={ROOM_NAME_CHARS} onChange={(e) => setMe(e.target.value)} required />
        </div>
      </div>
      <div className="form-actions">
        <button type="submit" className="button button-primary" disabled={busy || !name.trim() || !me.trim()}>
          {busy ? "Making the key" : "Open the room"}
        </button>
        <button type="button" className="button button-ghost" onClick={onDone} disabled={busy}>
          Cancel
        </button>
      </div>
    </form>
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

function InviteCard({ view, onDone }: { view: rooms.RoomView; onDone(): void }) {
  const { api, vault, data } = useVault();
  const [me, setMe] = useState("");
  const { busy, error, act } = useAct(onDone);
  const inv = view.invite;
  const from = inv?.from ?? "Another vault";

  return (
    <section className="subpanel plate match-invite" aria-label={`Room invite from ${from}`} data-testid="room-invite">
      <PlateHead
        number="02"
        title={inv ? `${from} invites you to ${inv.room}` : "An invite to a room"}
        lead={inv ? `${plural(inv.size, "member")} in the room now. You read what is said from the moment you are let in, and nothing from before.` : undefined}
      >
        <span className="plate-state" data-on="false">
          Waiting for you
        </span>
      </PlateHead>
      {inv?.note ? <p className="meet-note">&ldquo;{inv.note}&rdquo;</p> : null}
      {view.server.inviterKey ? (
        <p className="small muted meet-their-vault">
          Their vault: <Fingerprint value={vaultFingerprint(view.server.inviterKey)} />. Compare it with what they read to you if you are not sure who this is.
        </p>
      ) : null}
      {view.broken ? <Notice kind="error">This invite could not be opened: it was not written by the vault it names.</Notice> : null}
      {error ? <Notice kind="error">{error}</Notice> : null}
      <div className="field">
        <label className="field-label" htmlFor={`room-join-${view.id}`}>
          Your name, as the others see it
        </label>
        <input id={`room-join-${view.id}`} className="input" value={me} maxLength={ROOM_NAME_CHARS} onChange={(e) => setMe(e.target.value)} />
      </div>
      <div className="form-actions">
        <button type="button" className="button button-primary" disabled={busy || !me.trim() || !data.box || !inv} onClick={() => void act(() => rooms.acceptRoom(api, vault, data.box!, view.server, { me }))}>
          {busy ? "Signing" : "Say yes and join"}
        </button>
        <button type="button" className="button button-ghost" disabled={busy} onClick={() => void act(() => rooms.declineRoom(api, view.id))}>
          Decline
        </button>
      </div>
    </section>
  );
}

const STATE_WORD: Record<string, string> = { open: "Open", closed: "Closed", left: "You left", removed: "Removed", accepted: "Joining" };

function RoomCard({ view, onDone }: { view: rooms.RoomView; onDone(): void }) {
  const { api, vault, data, update, openMemory } = useVault();
  const { busy, error, act } = useAct(onDone);
  const [text, setText] = useState("");
  const [inviting, setInviting] = useState(false);
  const s = view.state;
  const server = view.server;
  const active = server.mine === "member" && server.state === "open" && !!s?.member && !s.problem;
  const status = server.mine === "accepted" ? "accepted" : server.mine === "left" || server.mine === "removed" ? server.mine : server.state;
  const name = s?.name ?? view.invite?.room ?? "A room";
  const keptId = view.record?.memoryId && data.memories.some((m) => m.id === view.record!.memoryId) ? view.record.memoryId : null;
  const says = s?.lines.filter((l) => l.kind === "say").length ?? 0;

  // The newest line stays in view as the room fills.
  const scroller = useRef<HTMLOListElement>(null);
  const lineCount = s?.lines.length ?? 0;
  useEffect(() => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lineCount]);

  const lead =
    server.mine === "accepted"
      ? `Waiting for ${view.invite?.from ?? "the vault that invited you"}'s vault to let you in. It does so the next time it is open.`
      : server.mine === "left"
        ? "You left this room. What you could read stays here until you remove it."
        : server.mine === "removed"
          ? "The host removed you from this room. What you could read stays here until you remove it."
          : server.state === "closed"
            ? "The host closed this room. What you could read stays here until you remove it."
            : server.stale
              ? "A member left. The key changes before the next message."
              : `${plural(s?.roster.length ?? server.members, "member")}, ${plural(says, "message")} you can read.`;

  const send = () => {
    const t = text.trim();
    if (!t || !data.box || busy) return;
    void act(() => rooms.say(api, vault, data.box!, view.id, t)).then((ok) => ok && setText(""));
  };

  const keep = () =>
    act(async () => {
      const kept = await rooms.keepTranscript(api, vault, data, view);
      update((d) => rooms.applyKept(d, kept));
    });

  const leave = () => {
    if (!window.confirm(server.host ? "Close this room for everyone? Nothing more can be written, and every member keeps what they could read." : "Leave this room? Its key changes, and you read nothing that is said after.")) return;
    void act(async () => {
      const kept = await rooms.leaveRoom(api, vault, data.box!, view.id, data);
      if (kept) update((d) => rooms.applyKept(d, kept));
    });
  };

  return (
    <section className="subpanel plate meet-card room-card" data-state={status} data-testid="room-card" aria-label={`Room ${name}`}>
      <PlateHead number={server.host ? "Host" : "In"} title={name} lead={lead}>
        <span className="plate-state" data-on={active ? "true" : "false"}>
          {STATE_WORD[status]}
        </span>
      </PlateHead>
      {s && s.roster.length ? (
        <ul className="chips match-chips room-members" aria-label="Members" data-testid="room-members">
          {s.roster.map((m) => {
            const who = s.names[m.sign] ?? "A member";
            return (
              <li key={m.sign} className="chip match-chip" data-host={m.sign === s.host ? "true" : "false"}>
                <span>
                  {who}
                  {m.sign === view.me ? " (you)" : ""}
                  {m.sign === s.host ? ", host" : ""}
                </span>
                {active && server.host && m.sign !== view.me ? (
                  <button
                    type="button"
                    className="icon-link"
                    aria-label={`Remove ${who}`}
                    disabled={busy}
                    onClick={() => {
                      if (window.confirm(`Remove ${who} from this room? The key changes, and they read nothing that is said after.`)) void act(() => rooms.removeMember(api, vault, data.box!, view.id, m.sign));
                    }}
                  >
                    <CloseIcon />
                  </button>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
      {active && server.pending.length + server.waiting.length ? (
        <p className="small muted room-pending" data-testid="room-pending">
          {server.waiting.length ? `${plural(server.waiting.length, "vault")} said yes and ${server.waiting.length === 1 ? "is" : "are"} being let in. ` : ""}
          {server.pending.length ? "Invited by you, no answer yet: " : ""}
          {server.pending.map((k) => (
            <span key={k} className="room-pending-one">
              <Fingerprint value={vaultFingerprint(k)} />
              <button type="button" className="icon-link" aria-label="Take the invite back" disabled={busy} onClick={() => void act(() => rooms.withdrawInvite(api, view.id, k))}>
                <CloseIcon />
              </button>
            </span>
          ))}
        </p>
      ) : null}
      {s?.problem ? <Notice kind="error">This room does not check out, so nothing more is shown or written. {s.problem}</Notice> : null}
      {view.broken && !s ? <Notice kind="error">This room&apos;s invite could not be opened: it was not written by the vault it names.</Notice> : null}
      {error ? <Notice kind="error">{error}</Notice> : null}
      {s && s.lines.length ? (
        <ol className="chat meet-transcript room-transcript" aria-label="Transcript" ref={scroller} tabIndex={0}>
          {s.lines.map((l) =>
            l.kind === "say" ? (
              <li key={l.seq} className="chat-turn" data-mine={l.who === view.me ? "true" : "false"} data-testid="room-line">
                <div className="chat-answer">
                  <p className="chat-by">
                    <span className="chat-by-name">{l.who === view.me ? "You" : (s.names[l.who] ?? "A member")}</span>
                    <span className="faint"> {formatDateTime(l.at)}</span>
                  </p>
                  <p className="room-text">{l.text}</p>
                </div>
              </li>
            ) : (
              <li key={`${l.seq}-${l.kind}-${l.who}`} className="room-event" data-testid="room-event">
                {roomLineText(s, l, view.me)}
              </li>
            ),
          )}
        </ol>
      ) : server.mine === "accepted" ? (
        <Quiet>Nothing is yours to read until you are let in.</Quiet>
      ) : null}
      {active ? (
        <div className="room-say">
          <label className="visually-hidden" htmlFor={`room-say-${view.id}`}>
            Say something
          </label>
          <textarea
            id={`room-say-${view.id}`}
            className="textarea"
            rows={2}
            value={text}
            maxLength={ROOM_MESSAGE_CHARS}
            placeholder="Say something. It is encrypted here, before it leaves."
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                send();
              }
            }}
          />
          <button type="button" className="button button-primary" disabled={busy || !text.trim()} onClick={send}>
            {busy ? "Sending" : "Send"}
          </button>
        </div>
      ) : null}
      {active && inviting ? <InviteForm roomId={view.id} onDone={() => (setInviting(false), onDone())} /> : null}
      {s ? (
        <p className="small faint meet-facts">
          Opened {formatDateTime(server.createdAt)}. The room key is number {s.epoch}: it changed each time someone joined, left or was removed.{" "}
          {keptId ? "Your vault keeps the transcript in the Rooms folder and brings it up to date while it is open." : "The transcript is not in your vault yet."}
        </p>
      ) : null}
      <div className="form-actions meet-actions">
        {active && !inviting ? (
          <button type="button" className="button button-small" disabled={busy || s!.roster.length + server.pending.length + server.waiting.length >= ROOM_MAX_MEMBERS} onClick={() => setInviting(true)}>
            <PlusIcon /> Invite a vault
          </button>
        ) : null}
        {s && s.lines.length ? (
          keptId ? (
            <button type="button" className="button button-small" disabled={busy} onClick={() => openMemory(keptId)}>
              Open the transcript
            </button>
          ) : (
            <button type="button" className="button button-small" disabled={busy || !!s.problem} onClick={() => void keep()}>
              Keep the transcript
            </button>
          )
        ) : null}
        {server.mine === "member" && server.state === "open" ? (
          <button type="button" className="button button-small button-danger" disabled={busy} onClick={leave}>
            {server.host ? "Close the room" : "Leave the room"}
          </button>
        ) : server.mine === "accepted" ? (
          <button type="button" className="button button-small button-ghost" disabled={busy} onClick={() => void act(() => rooms.declineRoom(api, view.id))}>
            Decline after all
          </button>
        ) : (
          <button type="button" className="button button-small button-ghost" disabled={busy} onClick={() => void act(() => rooms.removeRoom(api, view.id))}>
            Remove from my list
          </button>
        )}
      </div>
    </section>
  );
}

function InviteForm({ roomId, onDone }: { roomId: string; onDone(): void }) {
  const { api, vault, data } = useVault();
  const [code, setCode] = useState("");
  const [note, setNote] = useState("");
  const { busy, error, act } = useAct(onDone);

  let fingerprint: string | null = null;
  let codeError: string | null = null;
  if (code.trim()) {
    try {
      fingerprint = vaultFingerprint(parseVaultCode(code));
    } catch (err) {
      codeError = errorText(err);
    }
  }

  return (
    <form
      className="room-invite-form"
      aria-label="Invite a vault"
      onSubmit={(e) => {
        e.preventDefault();
        if (data.box) void act(() => rooms.inviteToRoom(api, vault, data.box!, roomId, { code, note }));
      }}
    >
      {error ? <Notice kind="error">{error}</Notice> : null}
      <div className="field">
        <label className="field-label" htmlFor={`room-code-${roomId}`}>
          Their vault code
        </label>
        <input id={`room-code-${roomId}`} className="input mono" value={code} onChange={(e) => setCode(e.target.value)} placeholder="sigil_vault..." autoComplete="off" spellCheck={false} required />
        <span className="field-hint" aria-live="polite">
          {codeError ?? (fingerprint ? "Ask them to read their fingerprint to you; it must match the one below." : "They find it in their vault, under Folders.")}
        </span>
        {fingerprint ? <Fingerprint value={fingerprint} /> : null}
      </div>
      <div className="field">
        <label className="field-label" htmlFor={`room-note-${roomId}`}>
          A line for them
        </label>
        <input id={`room-note-${roomId}`} className="input" value={note} maxLength={ROOM_NOTE_CHARS} onChange={(e) => setNote(e.target.value)} />
      </div>
      <div className="form-actions">
        <button type="submit" className="button button-primary button-small" disabled={busy || !fingerprint}>
          {busy ? "Sending" : "Send the invite"}
        </button>
        <button type="button" className="button button-ghost button-small" onClick={onDone} disabled={busy}>
          Cancel
        </button>
      </div>
    </form>
  );
}
