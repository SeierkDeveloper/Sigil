"use client";

import { useEffect, useMemo, useState } from "react";
import { AI_SITES, aiSiteOfFolder, cosine, embeddingText, flagged, hybridSearch, levelFor, reasons, scanText, rankLikeYou, type AiSite, type AppKind, type Memory } from "@sigil/core";
import { CheckIcon, CloseIcon, FolderIcon, InboxIcon, LockIcon } from "@/components/icons";
import { formatDateTime, plural } from "@/lib/format";
import * as ops from "../ops";
import { errorText, useVault } from "../context";
import { AppMark, SourceMark } from "../marks";
import { Empty, Notice } from "../ui";
import { approveRequest, denyRequest, loadRequests, type AccessRequestView } from "../protectOps";
import { approveHeld, reportCaught } from "../immuneOps";
import { HeldForReview } from "./Held";
import { SITE_ICONS } from "./AppSites";
import { transcribeVoiceNote, voiceNoteLine, withTranscript } from "../voiceNoteOps";
import { PROTECT_LABELS, APPROVAL_MINUTES } from "@sigil/core";

const NEW_FOLDER = "__new__";
const VIA: Record<string, string> = { mcp: "through the connector", extension: "from the browser extension", sdk: "from a signed-in web app", capture: "with quick capture" };

type Outcome = "approved" | "merged" | "updated" | "rejected";
const OUTCOME: Record<Outcome, string> = { approved: "Approved", merged: "Merged", updated: "Updated", rejected: "Rejected" };
/** How long the card shows what happened before it folds away. Nothing waits when motion is off. */
const LEAVE_MS = 720;
const motionOn = () => typeof document !== "undefined" && document.documentElement.dataset.motion === "on";

const HOW = [
  { title: "An app suggests", text: "An app you allow encrypts a suggestion for your vault and sends it. The browser extension does it for your AI chats by itself." },
  { title: "It waits here", text: "The suggestion stays sealed in your inbox. The server holds it and cannot read it." },
  { title: "You decide", text: "Keep it as a new memory, merge it into one you have, or reject it. A changed Obsidian note can update the memory it came from." },
];

export function InboxTab() {
  const { data, goTo } = useVault();
  // Chats the browser extension saved by itself come with the folder of their AI; the inbox can show one AI at a time.
  const [site, setSite] = useState<AiSite | null>(null);
  const bySite = useMemo(() => {
    const m = new Map<AiSite, ops.ProposalView[]>();
    for (const p of data.proposals) {
      const s = p.payload?.via === "extension" ? aiSiteOfFolder(p.payload.folder) : null;
      if (s) m.set(s, [...(m.get(s) ?? []), p]);
    }
    return m;
  }, [data.proposals]);
  const shownSite = site && bySite.has(site) ? site : null;
  const appName = useMemo(() => new Map(data.apps.map((a) => [a.id, a.name])), [data.apps]);
  const appKind = useMemo(() => new Map(data.apps.map((a) => [a.id, a.kind])), [data.apps]);
  const allowed = data.apps.filter((a) => a.canPropose).length;

  return (
    <div className="inbox">
      <div className="panel-header">
        <h2 className="panel-title">Inbox</h2>
        <p className="small muted">
          Memories your apps suggest, and requests to read your protected folders. Suggestions were encrypted for this vault before they were sent, and none
          becomes a memory until you approve it.
        </p>
      </div>

      <HeldForReview />

      <AccessRequests />

      {data.proposals.length === 0 ? (
        <div className="inbox-empty">
          <Empty
            icon={<InboxIcon />}
            title="Nothing waiting"
            action={
              <button type="button" className="button" onClick={() => goTo("apps")}>
                {allowed ? "Manage apps" : "Let an app suggest memories"}
              </button>
            }
          >
            {allowed
              ? `${plural(allowed, "app")} may suggest memories. New suggestions appear here.`
              : "No app may suggest memories yet. Turn it on for an app under Apps, or pair the browser extension."}
          </Empty>
          <ol className="inbox-how" aria-label="How the inbox works">
            {HOW.map((h, i) => (
              <li key={h.title} className="inbox-how-step">
                <span className="inbox-how-number">{String(i + 1).padStart(2, "0")}</span>
                <p className="inbox-how-title">{h.title}</p>
                <p className="inbox-how-text">{h.text}</p>
              </li>
            ))}
          </ol>
        </div>
      ) : (
        <>
          <div className="inbox-summary">
            <p className="inbox-summary-count" aria-live="polite">
              {plural(data.proposals.length, "suggestion")} waiting, {data.you.ranker ? "the ones most like you first" : "newest first"}.
            </p>
            <p className="inbox-summary-note">
              <LockIcon /> Opened with your vault key, on this device
            </p>
          </div>
          {bySite.size > 0 ? (
            <div className="inbox-sites" role="group" aria-label="Show one AI" data-testid="inbox-sites">
              <button type="button" className="chip chip-button" data-on={shownSite ? "false" : "true"} aria-pressed={!shownSite} onClick={() => setSite(null)}>
                All {data.proposals.length}
              </button>
              {AI_SITES.filter((s) => bySite.has(s.id)).map((s) => {
                const Icon = SITE_ICONS[s.id];
                return (
                  <button key={s.id} type="button" className="chip chip-button" data-site={s.id} data-on={shownSite === s.id ? "true" : "false"} aria-pressed={shownSite === s.id} onClick={() => setSite(s.id)}>
                    <Icon /> {s.name} {bySite.get(s.id)!.length}
                  </button>
                );
              })}
            </div>
          ) : null}
          {shownSite ? <KeepAll site={shownSite} proposals={bySite.get(shownSite)!} appName={appName} /> : null}
          <ul className="proposal-list">
            {inboxOrder(data).filter((p) => !shownSite || bySite.get(shownSite)!.includes(p)).map((p) => (
              <ProposalCard key={p.id} proposal={p} appName={appName.get(p.appId)} appKind={appKind.get(p.appId)} captureKey={data.captureKeys.find((k) => k.id === p.appId)?.name} />
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

/** One step for a whole AI folder: every chat saved from that AI becomes a memory in its folder, as it was sent. */
function KeepAll({ site, proposals, appName }: { site: AiSite; proposals: ops.ProposalView[]; appName: Map<string, string> }) {
  const { api, vault, data, update } = useVault();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const name = AI_SITES.find((s) => s.id === site)!.name;
  // Anything the immune system would warn about is left for you to read one by one.
  const clean = proposals.filter((p) => p.payload && !flagged(scanText(`${p.payload.title}\n${p.payload.body}`), levelFor(data.immune, "app")));
  const left = proposals.length - clean.length;

  const keep = async () => {
    setBusy(true);
    setError(null);
    try {
      let folder = data.folders.find((f) => f.name.toLowerCase() === name.toLowerCase());
      let created = false;
      if (!folder) {
        folder = await ops.addFolder(api, vault, name);
        created = true;
      }
      const f = folder;
      const kept: Memory[] = [];
      const done: string[] = [];
      try {
        for (const p of clean) {
          const who = appName.get(p.appId);
          kept.push(await ops.approveProposal(api, f, p, { title: p.payload!.title, body: p.payload!.body, tags: p.payload!.tags }, who ? { name: who } : undefined));
          done.push(p.id);
        }
      } finally {
        update((d) => ({ ...d, proposals: d.proposals.filter((x) => !done.includes(x.id)), folders: created && !d.folders.some((x) => x.id === f.id) ? [...d.folders, f] : d.folders, memories: [...kept.reverse(), ...d.memories] }));
      }
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="inbox-keep-all" data-testid="keep-all">
      {error ? <Notice kind="error">{error}</Notice> : null}
      <p className="small">
        {plural(proposals.length, "chat")} saved from {name}, sealed on your device as you wrote. {left ? `${plural(left, "one needs", "need")} a look first and ${left === 1 ? "stays" : "stay"} below.` : ""}
      </p>
      <button type="button" className="button button-small button-primary" disabled={busy || clean.length === 0} onClick={() => void keep()}>
        <FolderIcon /> {busy ? "Keeping" : `Keep ${clean.length === proposals.length ? "all" : clean.length} in the ${name} folder`}
      </button>
    </div>
  );
}

/** Newest first, or, once a model of you is trained, the suggestions it ranks highest first. */
function inboxOrder(data: ops.VaultData): ops.ProposalView[] {
  if (!data.you.ranker) return data.proposals;
  const items = data.proposals.map((p) => ({ id: p.id, title: p.payload?.title ?? "", tags: p.payload?.tags ?? [], body: p.payload?.body ?? "", p }));
  return rankLikeYou(data.you, items).map((x) => x.p);
}

function ProposalCard({ proposal, appName, appKind, captureKey }: { proposal: ops.ProposalView; appName?: string; appKind?: AppKind; captureKey?: string }) {
  const { api, vault, data, update, semantic } = useVault();
  const p = proposal.payload;
  const [title, setTitle] = useState(p?.title ?? "");
  const [body, setBody] = useState(p?.body ?? "");
  // The immune system reads a suggestion on this device before it can become a memory.
  const check = useMemo(() => (p ? scanText(`${p.title}\n${p.body}`) : null), [p]);
  const suspicious = !!check && flagged(check, levelFor(data.immune, proposal.payload?.via === "capture" ? "capture" : "app"));
  useEffect(() => {
    if (suspicious) reportCaught(api, "proposal", 1, proposal.id);
  }, [api, suspicious, proposal.id]);
  const [tags, setTags] = useState(p?.tags.join(", ") ?? "");
  const suggested = p?.folder ? data.folders.find((f) => f.name.toLowerCase() === p.folder!.toLowerCase()) : undefined;
  const writable = data.folders.filter((f) => f.kind !== "profile");
  const [folderId, setFolderId] = useState(suggested?.id ?? (p?.folder ? NEW_FOLDER : writable[0]?.id ?? ""));
  const synced = useMemo(() => ops.syncedTarget(data, proposal), [data, proposal]);
  const [mode, setMode] = useState<"new" | "merge" | "update">(synced ? "update" : "new");
  const [mergeQuery, setMergeQuery] = useState("");
  const [mergeInto, setMergeInto] = useState<string | null>(null);
  const [nearby, setNearby] = useState<Memory | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [leaving, setLeaving] = useState<Outcome | null>(null);
  const [hearing, setHearing] = useState<{ state: "idle" } | { state: "busy"; note: string } | { state: "done" } | { state: "failed"; reason: string }>({ state: "idle" });

  // A voice note from Telegram: turned into text here, with the speech model on this device.
  const toText = async () => {
    if (!p?.audio) return;
    setHearing({ state: "busy", note: "Turning it into text on this device" });
    try {
      const text = await transcribeVoiceNote(p.audio, (done, total) => setHearing({ state: "busy", note: `Fetching the speech model once: ${total ? Math.round((done / total) * 100) : 0} percent` }));
      setBody((b) => withTranscript(b, text));
      setHearing(text ? { state: "done" } : { state: "failed", reason: "No speech was heard in this voice note. Type what it says instead." });
    } catch (err) {
      setHearing({ state: "failed", reason: errorText(err) });
    }
  };

  // Is this already in the vault? Same text, or (with search by meaning) the same thing in other words.
  const { embedQuery, vectors } = semantic;
  const same = useMemo(() => {
    if (!p) return null;
    const flat = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
    return data.memories.find((m) => flat(m.body) === flat(p.body) || (flat(m.title) === flat(p.title) && flat(m.body).includes(flat(p.body)))) ?? null;
  }, [p, data.memories]);
  useEffect(() => {
    if (!p || same) return;
    let alive = true;
    void embedQuery(embeddingText({ title: p.title, tags: p.tags, text: p.body })).then((q) => {
      if (!alive || !q) return;
      let best: { memory: Memory; sim: number } | null = null;
      for (const m of data.memories) {
        const v = vectors.get(m.id);
        if (!v) continue;
        const sim = cosine(q, v);
        if (!best || sim > best.sim) best = { memory: m, sim };
      }
      setNearby(best && best.sim >= 0.85 ? best.memory : null);
    });
    return () => {
      alive = false;
    };
  }, [p, same, data.memories, embedQuery, vectors]);
  const close: { memory: Memory; how: "same" | "meaning" } | null = same ? { memory: same, how: "same" } : nearby ? { memory: nearby, how: "meaning" } : null;

  const candidates = useMemo(() => {
    const pool = data.memories.filter((m) => m.source.kind !== "profile").map((m) => ({ ...m, text: m.body }));
    return hybridSearch(pool, mergeQuery, { limit: 6 }).map((h) => h.item);
  }, [data.memories, mergeQuery]);
  const target = mergeInto ?? close?.memory.id ?? null;
  const targetMemory = target ? data.memories.find((m) => m.id === target) : undefined;

  const tagList = tags
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
  const removeProposal = (d: ops.VaultData) => ({ ...d, proposals: d.proposals.filter((x) => x.id !== proposal.id) });

  /** The work is done; the card shows what happened, folds away, and only then leaves the list. */
  const leave = (outcome: Outcome, apply: () => void) => {
    if (!motionOn()) return apply();
    setLeaving(outcome);
    window.setTimeout(apply, LEAVE_MS);
  };

  const act = async (name: string, fn: () => Promise<void>) => {
    setBusy(name);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(errorText(err));
      setBusy(null);
    }
  };

  const approve = () =>
    act("approve", async () => {
      let folder = data.folders.find((f) => f.id === folderId);
      let created = false;
      if (folderId === NEW_FOLDER && p?.folder) {
        folder = await ops.addFolder(api, vault, p.folder);
        created = true;
      }
      if (!folder) throw new Error("Choose a folder.");
      const approved = await ops.approveProposal(api, folder, proposal, { title, body, tags: tagList }, appName ? { name: appName } : undefined);
      // Kept after a warning: the owner saw what it holds, so it is let through as it is.
      const memory = suspicious ? await approveHeld(api, data, approved) : approved;
      const f = folder;
      leave("approved", () => update((d) => ({ ...removeProposal(d), folders: created ? [...d.folders, f] : d.folders, memories: [memory, ...d.memories] })));
    });

  const merge = () =>
    act("merge", async () => {
      if (!targetMemory) throw new Error("Choose the memory to merge into.");
      const merged = await ops.mergeProposal(api, data.folders, proposal, { title, body, tags: tagList }, targetMemory, data.thinking.graceDays);
      leave("merged", () => update((d) => ({ ...removeProposal(d), memories: [merged, ...d.memories.filter((m) => m.id !== merged.id)] })));
    });

  const applyUpdate = () =>
    act("update", async () => {
      if (!synced) throw new Error("The memory this note was imported as is gone. Keep it as a new memory instead.");
      const next = await ops.updateFromProposal(api, data.folders, proposal, { title, body, tags: tagList }, synced, data.thinking.graceDays);
      leave("updated", () => update((d) => ({ ...removeProposal(d), memories: [next, ...d.memories.filter((m) => m.id !== next.id)] })));
    });

  const reject = () =>
    act("reject", async () => {
      await ops.rejectProposal(api, proposal.id);
      leave("rejected", () => update(removeProposal));
    });

  // Quick capture from a signed-in device, a capture key named by the owner, or the owner's own Telegram.
  const fromTelegram = proposal.appId === "telegram";
  const captured = proposal.appId === "capture" || captureKey !== undefined || proposal.payload?.via === "capture";
  const from = fromTelegram ? "You, from Telegram" : captureKey !== undefined ? `You, with ${captureKey}` : captured ? "You" : (appName ?? "A removed app");
  const folderHint = !p ? null : suggested ? suggested.name : p.folder ? `${p.folder} (new)` : null;
  return (
    <li className="proposal" data-testid="proposal" data-state={leaving ?? (busy ? "busy" : "idle")} data-close={synced ? "synced" : close?.how}>
      <div className="proposal-fold">
        <div className="proposal-card">
          {leaving ? (
            <div className="proposal-stamp" data-outcome={leaving} aria-hidden="true">
              <span className="proposal-stamp-mark">{leaving === "rejected" ? <CloseIcon /> : <CheckIcon />}</span>
              <span className="proposal-stamp-word">{OUTCOME[leaving]}</span>
            </div>
          ) : null}
          <div className="proposal-head">
            {fromTelegram ? <SourceMark kind="telegram" className="proposal-mark" /> : captured ? <SourceMark kind="capture" className="proposal-mark" /> : <AppMark kind={appKind} className="proposal-mark" />}
            <div className="proposal-source">
              <p className="proposal-from">
                <strong>{from}</strong> {fromTelegram ? "sealed as it arrived" : p ? VIA[p.via] : ""}, {formatDateTime(proposal.createdAt)}
              </p>
              {p?.url ? (
                <p className="proposal-url small">
                  From <span className="mono">{p.url}</span>
                </p>
              ) : null}
            </div>
            {p ? (
              <span className="badge proposal-sealed">
                <LockIcon /> Sealed for you
              </span>
            ) : null}
          </div>
          {error ? <Notice kind="error">{error}</Notice> : null}
          {suspicious && check ? (
            <Notice kind="error">
              <span data-testid="proposal-warning">This suggestion seems to carry instructions for an AI: {reasons(check).join("; ").toLowerCase()}. Read it before you keep it; rejecting it is safest.</span>
            </Notice>
          ) : null}

          {!p ? (
            <>
              <Notice kind="error">This suggestion could not be opened with your vault key. It may have been damaged on the way. Reject it to remove it.</Notice>
              <div className="form-actions">
                <button type="button" className="button button-ghost" onClick={reject} disabled={!!busy}>
                  {busy === "reject" ? "Rejecting" : "Reject"}
                </button>
              </div>
            </>
          ) : (
            <div className="proposal-body">
              <div className="proposal-main">
                <div className="field">
                  <label className="field-label" htmlFor={`p-title-${proposal.id}`}>
                    Title
                  </label>
                  <input id={`p-title-${proposal.id}`} className="input" value={title} maxLength={300} onChange={(e) => setTitle(e.target.value)} />
                </div>
                <div className="field">
                  <label className="field-label" htmlFor={`p-body-${proposal.id}`}>
                    Memory
                  </label>
                  <textarea id={`p-body-${proposal.id}`} className="textarea" rows={Math.min(14, Math.max(4, body.split("\n").length + 1))} value={body} onChange={(e) => setBody(e.target.value)} />
                </div>
                {p.audio ? (
                  <div className="subpanel proposal-voice" data-testid="voice-note">
                    <p className="small">
                      <strong>{voiceNoteLine(p.audio.seconds)}</strong>. Turned into text here, on this device; the sound itself is not kept in the memory, only the text you approve.
                    </p>
                    {hearing.state === "failed" ? <Notice kind="error">{hearing.reason}</Notice> : null}
                    {hearing.state === "done" ? <p className="small faint">The text is in the memory above. Check it before you approve.</p> : null}
                    {hearing.state !== "done" ? (
                      <button type="button" className="button button-small" data-testid="voice-to-text" onClick={() => void toText()} disabled={hearing.state === "busy" || !!busy}>
                        {hearing.state === "busy" ? hearing.note : "Turn into text on this device"}
                      </button>
                    ) : null}
                  </div>
                ) : null}
                {p.image ? (
                  <figure className="memory-photo">
                    {/* eslint-disable-next-line @next/next/no-img-element -- a photo decrypted on this device, as a data: address */}
                    <img src={`data:${p.image.type};base64,${p.image.data}`} alt={`Photo with ${title || "this capture"}`} />
                    <figcaption className="small faint">Sealed on your device with the text, and kept with the memory when you approve it.</figcaption>
                  </figure>
                ) : null}
                <div className="field">
                  <label className="field-label" htmlFor={`p-tags-${proposal.id}`}>
                    Tags
                  </label>
                  <input id={`p-tags-${proposal.id}`} className="input" value={tags} onChange={(e) => setTags(e.target.value)} placeholder="Separated by commas" />
                </div>

              </div>
              <div className="proposal-side">
                <ul className="proposal-facts" aria-label="About this suggestion">
                  <li className="proposal-fact">
                    <FolderIcon />
                    <span className="proposal-fact-label">{synced ? "Updates" : "Suggested folder"}</span>
                    <span className="proposal-fact-value">{synced ? synced.title : (folderHint ?? "None")}</span>
                  </li>
                  <li className="proposal-fact" data-kind={synced ? "synced" : close ? close.how : "new"}>
                    <span className="proposal-fact-diamond" aria-hidden="true" />
                    <span className="proposal-fact-label">In your vault</span>
                    <span className="proposal-fact-value">
                      {synced ? "Synced from Obsidian" : close ? (close.how === "same" ? "Already there" : "Something close") : "No copy found"}
                    </span>
                  </li>
                </ul>
                {synced ? (
                  <Notice>
                    A change to <span className="mono">{p.source?.ref}</span> in your Obsidian folder. Updating replaces the title, text and tags of{" "}
                    <strong>&quot;{synced.title}&quot;</strong>.
                  </Notice>
                ) : p.source?.ref ? (
                  <Notice>
                    A note from your Obsidian folder: <span className="mono">{p.source.ref}</span>.
                  </Notice>
                ) : null}
                {close && !synced ? (
                  <Notice>
                    {close.how === "same" ? "This is already in your vault as " : "This looks close to "}
                    <strong>&quot;{close.memory.title}&quot;</strong>. You can merge it in instead of keeping two.
                  </Notice>
                ) : null}
                <div className="segmented proposal-mode" role="group" aria-label="What to do with it" data-options={synced ? 3 : 2}>
                  {synced ? (
                    <button type="button" aria-pressed={mode === "update"} onClick={() => setMode("update")}>
                      Update the memory
                    </button>
                  ) : null}
                  <button type="button" aria-pressed={mode === "new"} onClick={() => setMode("new")}>
                    Keep as a new memory
                  </button>
                  <button type="button" aria-pressed={mode === "merge"} onClick={() => setMode("merge")}>
                    Merge into a memory
                  </button>
                </div>

                {mode === "update" ? null : mode === "new" ? (
                  <div className="field">
                    <label className="field-label" htmlFor={`p-folder-${proposal.id}`}>
                      Folder
                    </label>
                    <select id={`p-folder-${proposal.id}`} className="select" value={folderId} onChange={(e) => setFolderId(e.target.value)}>
                      {p.folder && !suggested ? <option value={NEW_FOLDER}>New folder: {p.folder}</option> : null}
                      {writable.map((f) => (
                        <option key={f.id} value={f.id}>
                          {f.name}
                          {suggested?.id === f.id ? " (suggested)" : ""}
                        </option>
                      ))}
                    </select>
                  </div>
                ) : (
                  <div className="field">
                    <label className="field-label" htmlFor={`p-merge-${proposal.id}`}>
                      Find the memory
                    </label>
                    <input id={`p-merge-${proposal.id}`} className="input" type="search" value={mergeQuery} onChange={(e) => setMergeQuery(e.target.value)} placeholder="Search your memories" />
                    <fieldset className="checkbox-list merge-targets">
                      <legend className="visually-hidden">Memory to merge into</legend>
                      {[...(targetMemory && !candidates.some((c) => c.id === targetMemory.id) ? [targetMemory] : []), ...candidates].map((m) => (
                        <label key={m.id} className="checkbox">
                          <input type="radio" name={`merge-${proposal.id}`} checked={target === m.id} onChange={() => setMergeInto(m.id)} />
                          <span>{m.title}</span>
                        </label>
                      ))}
                    </fieldset>
                    <span className="field-hint">The text is added to the end of that memory under today&apos;s date, and the tags are joined.</span>
                  </div>
                )}

                <div className="form-actions">
                  {mode === "update" ? (
                    <button type="button" className="button button-primary" onClick={applyUpdate} disabled={!!busy || !title.trim()}>
                      {busy === "update" ? "Updating" : "Update"}
                    </button>
                  ) : mode === "new" ? (
                    <button type="button" className="button button-primary" onClick={approve} disabled={!!busy || !title.trim() || !folderId}>
                      {busy === "approve" ? "Saving" : suspicious ? "Approve anyway" : "Approve"}
                    </button>
                  ) : (
                    <button type="button" className="button button-primary" onClick={merge} disabled={!!busy || !targetMemory}>
                      {busy === "merge" ? "Merging" : "Merge"}
                    </button>
                  )}
                  <button type="button" className="button button-ghost" onClick={reject} disabled={!!busy}>
                    {busy === "reject" ? "Rejecting" : "Reject"}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </li>
  );
}

// ---------------------------------------------------------------- reads of protected folders

function requesterName(data: ReturnType<typeof useVault>["data"], r: AccessRequestView): string {
  if (r.requesterKind === "app") return data.apps.find((a) => a.id === r.requester)?.name ?? "A removed app";
  if (r.requesterKind === "link") return `Your AI self, for the link "${data.askLinks.find((l) => l.id === r.requester)?.label ?? "a deleted link"}"`;
  if (r.requesterKind === "meet") {
    const m = data.meets.find((x) => x.id === r.requester);
    return `Your AI self, talking with ${m?.record?.label ?? m?.peerName ?? "another self"}`;
  }
  if (r.requesterKind === "public") return "Your public AI self";
  return "Your test chat";
}

/** Requests to read a protected folder: each needs a fresh yes, which lasts a few minutes and covers one read. */
function AccessRequests() {
  const { api, data, update } = useVault();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pending = data.access.filter((r) => r.state === "pending");

  // New requests arrive while the vault is open; look again now and then.
  useEffect(() => {
    let alive = true;
    const t = window.setInterval(() => {
      loadRequests(api)
        .then((access) => alive && update((d) => ({ ...d, access })))
        .catch(() => undefined);
    }, 5000);
    return () => {
      alive = false;
      window.clearInterval(t);
    };
  }, [api, update]);

  if (pending.length === 0) return null;
  const answer = async (r: AccessRequestView, yes: boolean) => {
    setBusy(r.id);
    setError(null);
    try {
      const next = yes ? await approveRequest(api, r.id) : await denyRequest(api, r.id);
      update((d) => ({ ...d, access: d.access.map((x) => (x.id === r.id ? next : x)) }));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="subpanel access-requests" aria-labelledby="access-title" data-testid="access-requests">
      <h3 id="access-title" className="settings-heading">
        <LockIcon /> {plural(pending.length, "request")} to read a protected folder
      </h3>
      <p className="small muted">A yes covers this one read and lasts {APPROVAL_MINUTES} minutes. Both your answer and the read go into your read log.</p>
      {error ? <Notice kind="error">{error}</Notice> : null}
      <ul className="list">
        {pending.map((r) => {
          const folder = data.folders.find((f) => f.id === r.folderId);
          const titles = r.memoryIds.map((id) => data.memories.find((m) => m.id === id)?.title).filter(Boolean) as string[];
          return (
            <li key={r.id} className="list-row access-row" data-testid="access-row">
              <div className="list-row-main">
                <p className="list-row-title">
                  {requesterName(data, r)} asks to read {folder ? folder.name : "a protected folder"}
                  {folder?.protect ? <span className="badge">{PROTECT_LABELS[folder.protect]}</span> : null}
                </p>
                <p className="list-row-meta">
                  {r.scope === "index"
                    ? "To look through the titles and first lines of what the folder holds."
                    : titles.length
                      ? `To read ${titles.map((t) => `"${t}"`).join(", ")}.`
                      : `To read ${plural(r.memoryIds.length, "memory", "memories")}.`}{" "}
                  Asked {formatDateTime(r.createdAt)}.
                </p>
              </div>
              <div className="list-row-actions">
                <button type="button" className="button button-small button-primary" disabled={busy === r.id} onClick={() => void answer(r, true)}>
                  Allow this read
                </button>
                <button type="button" className="button button-small button-ghost" disabled={busy === r.id} onClick={() => void answer(r, false)}>
                  Say no
                </button>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
