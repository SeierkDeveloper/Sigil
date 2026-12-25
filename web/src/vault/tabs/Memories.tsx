"use client";

import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { hybridSearch, isExpired, sourceLabel, tokenize, type MatchKind, type Memory } from "@sigil/core";
import { DeviceIcon, PlusIcon, SearchIcon, ImportIcon } from "@/components/icons";
import { formatDate, formatDateTime, plural } from "@/lib/format";
import * as ops from "../ops";
import { errorText, useVault } from "../context";
import type { SemanticStatus } from "../semantic";
import { Empty, Notice } from "../ui";
import { Duplicates } from "./Duplicates";
import type { KeptVersion } from "../directEngine";

const PAGE = 50;

/** A memory as the list shows it: one of yours, or one from a folder shared with you (read only). */
export interface ListedMemory extends Memory {
  sharedFrom?: string;
}

function semanticLine(s: SemanticStatus): string {
  switch (s.state) {
    case "off":
      return "Search by words.";
    case "loading":
      return "Starting search by meaning on this device.";
    case "indexing":
      return `Search by meaning is reading your memories on this device: ${s.done} of ${s.total}.`;
    case "ready":
      return "Search by words and by meaning, on this device.";
    case "failed":
      return "Search by words. Search by meaning is not available here.";
  }
}

const startsWithTerm = (word: string, terms: string[]) => {
  const t = tokenize(word)[0];
  return !!t && terms.some((term) => t.startsWith(term));
};

/** The same text with the words the search matched set apart. */
function Marked({ text, terms }: { text: string; terms: string[] }) {
  if (terms.length === 0) return <>{text}</>;
  return (
    <>
      {text.split(/([\p{L}\p{N}]+)/u).map((part, i) => (i % 2 && startsWithTerm(part, terms) ? <mark key={i}>{part}</mark> : <Fragment key={i}>{part}</Fragment>))}
    </>
  );
}

/** Where the words of the search were found in a memory, in plain words. */
function wordPlaces(m: Memory, terms: string[]): string {
  const has = (text: string) => tokenize(text).some((t) => terms.some((term) => t.startsWith(term)));
  const places = [has(m.title) ? "title" : "", m.tags.some(has) ? "tags" : "", has(m.body) ? "text" : ""].filter(Boolean);
  if (places.length === 0) return "";
  return `Words in the ${places.length <= 1 ? places.join("") : `${places.slice(0, -1).join(", ")} and ${places[places.length - 1]}`}`;
}

/** How full the closeness meter is: empty at the lowest match there is, full at the same meaning. */
const meterWidth = (similarity: number) => `${Math.round(Math.min(1, Math.max(0.08, (similarity - 0.3) / 0.7)) * 100)}%`;

export function MemoriesTab() {
  const { data, goTo, focus, semantic, direct } = useVault();
  const keptIds = useMemo(() => new Set(direct.kept.map((k) => k.memoryId)), [direct.kept]);
  const waitingIds = useMemo(() => new Set(direct.waiting.map((w) => w.memory)), [direct.waiting]);
  const [query, setQuery] = useState("");
  const [folder, setFolder] = useState("all");
  const [selected, setSelected] = useState<string | "new" | null>(focus);
  const [shown, setShown] = useState(PAGE);
  const [tidy, setTidy] = useState(false);
  const [queryVector, setQueryVector] = useState<{ query: string; vector: Float32Array | null } | null>(null);

  // Embed the query on this device once typing pauses.
  const { embedQuery } = semantic;
  useEffect(() => {
    const q = query.trim();
    if (!q) return;
    let alive = true;
    const t = window.setTimeout(() => {
      void embedQuery(q).then((vector) => alive && setQueryVector({ query: q, vector }));
    }, 180);
    return () => {
      alive = false;
      window.clearTimeout(t);
    };
  }, [query, embedQuery]);

  const shared = useMemo<ListedMemory[]>(
    () => data.shares.incoming.filter((s) => s.acceptedAt && s.folder).flatMap((s) => s.memories.map((m) => ({ ...m, sharedFrom: s.from || "another vault" }))),
    [data.shares.incoming],
  );
  const folderName = useMemo(
    () => new Map([...data.folders.map((f) => [f.id, f.name] as const), ...data.shares.incoming.filter((s) => s.folder).map((s) => [s.folderId, s.folder!.name] as const)]),
    [data.folders, data.shares.incoming],
  );
  // Expired memories wait in Review, under Expired, until they are restored or deleted.
  const all = useMemo<ListedMemory[]>(() => [...data.memories.filter((m) => !isExpired(m)), ...shared], [data.memories, shared]);
  // Made once per change of the memories, not per keystroke: search keeps what it worked out for each of these objects.
  const searchable = useMemo(() => all.map((m) => ({ ...m, text: m.body })), [all]);
  const results = useMemo(() => {
    const pool = folder === "all" ? searchable : searchable.filter((m) => m.folderId === folder);
    const vector = queryVector && queryVector.query === query.trim() ? queryVector.vector : null;
    return hybridSearch(pool, query, { queryVector: vector, vectors: semantic.vectors });
  }, [searchable, folder, query, queryVector, semantic.vectors]);

  const current: ListedMemory | null = selected && selected !== "new" ? (all.find((m) => m.id === selected) ?? data.memories.find((m) => m.id === selected) ?? null) : null;
  const terms = useMemo(() => [...new Set(tokenize(query))], [query]);

  if (all.length === 0 && selected !== "new") {
    return (
      <Empty
        icon={<ImportIcon />}
        title="Your memories land here"
        action={
          <div className="row">
            <button type="button" className="button button-primary" onClick={() => setSelected("new")}>
              <PlusIcon /> Write a memory
            </button>
            <button type="button" className="button" onClick={() => goTo("import")}>
              Import ChatGPT or Claude
            </button>
            <button type="button" className="button button-ghost" onClick={() => goTo("apps")}>
              Connect an AI app
            </button>
          </div>
        }
      >
        Import your ChatGPT or Claude history and every past conversation shows up here as a memory, or write the first one yourself. Everything is encrypted on this device before it is saved.
      </Empty>
    );
  }

  return (
    <div className="memories">
      <p className="small muted screen-help">Everything your vault remembers. Search by words or by meaning, open a memory to read or change it, or write a new one. Only you and the apps you allow can read them.</p>
      <div className="toolbar">
        <div className="search">
          <SearchIcon />
          <label className="visually-hidden" htmlFor="memory-search">
            Search memories
          </label>
          <input
            id="memory-search"
            className="input"
            type="search"
            placeholder="Search by words or by meaning"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setShown(PAGE);
            }}
          />
        </div>
        <label className="visually-hidden" htmlFor="memory-folder">
          Folder
        </label>
        <select
          id="memory-folder"
          className="select"
          value={folder}
          onChange={(e) => {
            setFolder(e.target.value);
            setShown(PAGE);
          }}
        >
          <option value="all">All folders</option>
          {data.folders.map((f) => (
            <option key={f.id} value={f.id}>
              {f.name}
            </option>
          ))}
          {data.shares.incoming
            .filter((s) => s.acceptedAt && s.folder)
            .map((s) => (
              <option key={s.id} value={s.folderId}>
                Shared: {s.folder!.name}
              </option>
            ))}
        </select>
        <button type="button" className="button" onClick={() => setTidy((t) => !t)} aria-expanded={tidy}>
          {tidy ? "Hide duplicates" : "Find duplicates"}
        </button>
        <button type="button" className="button button-primary" onClick={() => setSelected("new")}>
          <PlusIcon /> New memory
        </button>
      </div>
      <p className="small faint search-mode" data-state={semantic.status.state}>
        <DeviceIcon />
        <span>{semanticLine(semantic.status)}</span>
        {semantic.status.state === "indexing" && semantic.status.total > 0 ? (
          <span className="search-mode-bar" aria-hidden="true">
            <span style={{ width: `${Math.round((semantic.status.done / semantic.status.total) * 100)}%` }} />
          </span>
        ) : null}
      </p>

      {tidy ? <Duplicates onOpen={(id) => setSelected(id)} /> : null}

      <div className="memory-layout">
        <div>
          {results.length === 0 ? (
            <Empty title="Nothing matches">Try other words, or search all folders.</Empty>
          ) : (
            <>
              <p className="small faint" aria-live="polite">
                {query.trim() ? `${results.length} found` : `${plural(results.length, "memory", "memories")}, newest first`}
              </p>
              <ul className="memory-list">
                {results.slice(0, shown).map(({ item: m, match, similarity }) => (
                  <li key={m.id}>
                    <button
                      type="button"
                      className="memory-item"
                      data-match={query.trim() ? match : undefined}
                      aria-current={selected === m.id ? "true" : undefined}
                      onClick={() => setSelected(m.id)}
                    >
                      <span className="memory-item-title">
                        <Marked text={m.title} terms={match === "meaning" ? [] : terms} />
                      </span>
                      <span className="memory-item-meta">
                        <span>{folderName.get(m.folderId)}</span>
                        <span>{formatDate(m.editedAt)}</span>
                        {m.sharedFrom ? <span className="chip">Shared by {m.sharedFrom}</span> : null}
                        {keptIds.has(m.id) ? <span className="chip">Other version kept</span> : null}
                        {waitingIds.has(m.id) ? <span className="chip" data-testid="waiting-chip">Waiting on this device</span> : null}
                        {m.tags.slice(0, 3).map((t) => (
                          <span key={t} className="chip">
                            {t}
                          </span>
                        ))}
                      </span>
                      <span className="memory-item-snippet">
                        <Marked text={m.snippet} terms={match === "meaning" ? [] : terms} />
                      </span>
                      {terms.length ? (
                        <span className="memory-item-why">
                          {match !== "words" ? <span className="chip chip-strong">{matchLabel(match)}</span> : null}
                          {match !== "meaning" && wordPlaces(m, terms) ? <span className="why-words">{wordPlaces(m, terms)}</span> : null}
                          {match !== "words" && similarity !== null ? (
                            <span className="why-meaning">
                              <span className="why-meter" aria-hidden="true">
                                <span style={{ width: meterWidth(similarity) }} />
                              </span>
                              Closeness {similarity.toFixed(2)}
                            </span>
                          ) : null}
                        </span>
                      ) : null}
                    </button>
                  </li>
                ))}
              </ul>
              {results.length > shown ? (
                <div className="form-actions">
                  <button type="button" className="button button-small" onClick={() => setShown((n) => n + PAGE)}>
                    Show more ({results.length - shown} left)
                  </button>
                </div>
              ) : null}
            </>
          )}
        </div>
        <div>
          {selected === "new" ? (
            <Editor
              key="new"
              memory={null}
              defaultFolder={folder !== "all" && data.folders.some((f) => f.id === folder) ? folder : data.folders[0]?.id}
              onClose={(id) => setSelected(id ?? null)}
            />
          ) : current?.sharedFrom ? (
            <SharedView key={current.id} memory={current} folder={folderName.get(current.folderId) ?? ""} onClose={() => setSelected(null)} />
          ) : current ? (
            current.pending ? (
              <OpeningView key={current.id} memory={current} onClose={() => setSelected(null)} />
            ) : (
              <Editor key={current.id} memory={current} defaultFolder={current.folderId} onClose={(id) => setSelected(id ?? null)} />
            )
          ) : (
            <div className="editor editor-idle">
              <p className="muted small">Choose a memory to read or edit it, or write a new one.</p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/** The date field shows the expiry's day; a chosen day expires at the end of that day, on this device's clock. */
const RULE_TEXT: Record<string, string> = {
  "edit-edit": "Changed on two devices at once. The later change is shown; this is the other one.",
  "edit-delete": "Changed on one device and deleted on another. The change stayed; this is the version from before.",
  "move-edit": "Moved on one device and changed on another. The changed text is shown in the folder it was moved to; this is the other one.",
  "move-move": "Moved on two devices at once.",
  "delete-delete": "Deleted on two devices.",
  same: "The same text from two devices.",
};

/** Versions of a memory that did not win when two devices changed it: kept, readable, and the owner decides. */
function KeptVersions({ kept }: { kept: KeptVersion[] }) {
  const { direct, data } = useVault();
  const [open, setOpen] = useState<{ vh: string; memory: Memory | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  const deviceName = (id: string) => (id === direct.me ? "this device" : (direct.devices.find((d) => d.id === id)?.name ?? "another device"));
  return (
    <div className="subpanel kept-versions" data-testid="kept-versions">
      <p className="kept-versions-title">{kept.length === 1 ? "One other version is kept" : `${kept.length} other versions are kept`}</p>
      {error ? <Notice kind="error">{error}</Notice> : null}
      <ul className="kept-list">
        {kept.map((k) => (
          <li key={k.vh} className="kept-row">
            <p className="small">
              {RULE_TEXT[k.rule] ?? "Another version."} From {deviceName(k.device)}, {formatDateTime(k.at)}.
            </p>
            {open?.vh === k.vh ? (
              open.memory ? (
                <div className="kept-text" data-testid="kept-text">
                  <p className="kept-text-title">{open.memory.title}</p>
                  <p className="kept-text-meta small faint">In {data.folders.find((f) => f.id === open.memory!.folderId)?.name ?? "a folder"}</p>
                  <div className="kept-text-body">{open.memory.body}</div>
                </div>
              ) : (
                <p className="small muted">This version can no longer be opened: its folder is gone, or the folder&apos;s key changed since.</p>
              )
            ) : null}
            <div className="row">
              {open?.vh === k.vh ? (
                <button type="button" className="button button-small button-ghost" onClick={() => setOpen(null)}>
                  Hide
                </button>
              ) : (
                <button type="button" className="button button-small" data-testid="kept-read" disabled={busy} onClick={() => void run(async () => setOpen({ vh: k.vh, memory: await direct.openKept(k) }))}>
                  Read it
                </button>
              )}
              <button type="button" className="button button-small button-ghost" data-testid="kept-use" disabled={busy} title="Replaces the version shown above" onClick={() => void run(() => direct.useKept(k))}>
                Use this one instead
              </button>
              <button type="button" className="button button-small button-ghost" data-testid="kept-discard" disabled={busy} onClick={() => void run(() => direct.discardKept(k.vh))}>
                Discard
              </button>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

function toDateInput(iso: string): string {
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function fromDateInput(value: string): string | null {
  const [y, m, d] = value.split("-").map(Number);
  if (!y || !m || !d) return null;
  return new Date(y, m - 1, d, 23, 59, 59).toISOString();
}

function matchLabel(match: MatchKind): string {
  return match === "meaning" ? "By meaning" : "Words and meaning";
}

/** A memory whose body is still on its way, at a fast unlock: its first lines now, and its body fetched before any other. */
function OpeningView({ memory, onClose }: { memory: Memory; onClose(): void }) {
  const { needBodies } = useVault();
  useEffect(() => {
    needBodies([memory.id]);
  }, [needBodies, memory.id]);
  return (
    <article className="editor editor-readonly" aria-label="Memory opening" aria-busy="true">
      <h3 className="editor-title">{memory.title}</h3>
      <p className="editor-meta" role="status">
        Opening this memory on your device. Edited {formatDateTime(memory.editedAt)}.
      </p>
      <div className="editor-body">{memory.body}...</div>
      <div className="form-actions">
        <button type="button" className="button button-ghost" onClick={onClose}>
          Close
        </button>
      </div>
    </article>
  );
}

function SharedView({ memory, folder, onClose }: { memory: ListedMemory; folder: string; onClose(): void }) {
  return (
    <article className="editor editor-readonly" aria-label="Shared memory">
      <h3 className="editor-title">{memory.title}</h3>
      <p className="editor-meta">
        In {folder}, shared with you by {memory.sharedFrom}. Read only. Edited {formatDateTime(memory.editedAt)}.
      </p>
      {memory.tags.length ? (
        <div className="chips">
          {memory.tags.map((t) => (
            <span key={t} className="chip">
              {t}
            </span>
          ))}
        </div>
      ) : null}
      <div className="editor-body">{memory.body}</div>
      <div className="form-actions">
        <button type="button" className="button button-ghost" onClick={onClose}>
          Close
        </button>
      </div>
    </article>
  );
}

function Editor({ memory, defaultFolder, onClose }: { memory: Memory | null; defaultFolder?: string; onClose(id?: string): void }) {
  const { api, data, update, goTo, direct } = useVault();
  const [title, setTitle] = useState(memory?.title ?? "");
  const [body, setBody] = useState(memory?.body ?? "");
  const [tags, setTags] = useState(memory?.tags.join(", ") ?? "");
  const [folderId, setFolderId] = useState(memory?.folderId ?? defaultFolder ?? data.folders[0]?.id ?? "");
  const [expires, setExpires] = useState(memory?.expiresAt ? toDateInput(memory.expiresAt) : "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const form = useRef<HTMLFormElement>(null);

  // On narrow screens the editor sits below the list; bring it into view when it opens.
  useEffect(() => {
    if (window.matchMedia("(max-width: 900px)").matches) form.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, []);

  // The memory changed under the open editor (another device, an agent): untouched fields follow it, and a text
  // being written is never replaced without a word.
  const [seen, setSeen] = useState(memory);
  const [other, setOther] = useState<Memory | null>(null);
  if (memory && seen && memory !== seen) {
    setSeen(memory);
    const moved = memory.title !== seen.title || memory.body !== seen.body || memory.folderId !== seen.folderId || memory.tags.join(", ") !== seen.tags.join(", ");
    const mine = title === memory.title && body === memory.body && folderId === memory.folderId;
    const touched = title !== seen.title || body !== seen.body || tags !== seen.tags.join(", ") || folderId !== seen.folderId;
    if (!moved || mine) setOther(null);
    else if (touched) setOther(memory);
    else {
      setTitle(memory.title);
      setBody(memory.body);
      setTags(memory.tags.join(", "));
      setFolderId(memory.folderId);
      setExpires(memory.expiresAt ? toDateInput(memory.expiresAt) : "");
      setOther(null);
    }
  }
  const kept = memory ? direct.kept.filter((k) => k.memoryId === memory.id) : [];

  const tagList = tags
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
  const expiresAt = expires ? fromDateInput(expires) : null;
  const dirty =
    !memory ||
    title !== memory.title ||
    body !== memory.body ||
    tags !== memory.tags.join(", ") ||
    folderId !== memory.folderId ||
    (expiresAt ?? "") !== (memory.expiresAt ?? "");
  const expired = memory ? isExpired(memory) : false;

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const folder = data.folders.find((f) => f.id === folderId);
      if (!folder) throw new Error("Choose a folder.");
      const grace = data.thinking.graceDays;
      const saved = memory
        ? await ops.updateMemory(api, data.folders, memory, { title, body, tags: tagList, folderId, expiresAt }, grace)
        : await ops.createMemory(api, folder, { title, body, tags: tagList, expiresAt }, grace);
      update((d) => ({ ...d, memories: [saved, ...d.memories.filter((m) => m.id !== saved.id)] }));
      onClose(saved.id);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!memory) return;
    setBusy(true);
    setError(null);
    try {
      await ops.deleteMemories(api, [memory.id]);
      update((d) => ({ ...d, memories: d.memories.filter((m) => m.id !== memory.id) }));
      onClose();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };

  return (
    <form ref={form} className="editor" onSubmit={save} aria-label={memory ? "Edit memory" : "New memory"}>
      {error ? <Notice kind="error">{error}</Notice> : null}
      <div className="field">
        <label className="field-label" htmlFor="m-title">
          Title
        </label>
        <input id="m-title" className="input" value={title} maxLength={300} onChange={(e) => setTitle(e.target.value)} required />
      </div>
      <div className="field">
        <label className="field-label" htmlFor="m-body">
          Memory
        </label>
        <textarea id="m-body" className="textarea" value={body} onChange={(e) => setBody(e.target.value)} rows={12} />
      </div>
      {memory?.image ? (
        <figure className="memory-photo">
          {/* eslint-disable-next-line @next/next/no-img-element -- a photo decrypted on this device, as a data: address */}
          <img src={`data:${memory.image.type};base64,${memory.image.data}`} alt={`Photo kept with ${memory.title}`} />
          <figcaption className="small faint">Encrypted with this memory, like its text.</figcaption>
        </figure>
      ) : null}
      <div className="grid grid-2">
        <div className="field">
          <label className="field-label" htmlFor="m-folder">
            Folder
          </label>
          <select id="m-folder" className="select" value={folderId} onChange={(e) => setFolderId(e.target.value)}>
            {data.folders.map((f) => (
              <option key={f.id} value={f.id}>
                {f.name}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label className="field-label" htmlFor="m-tags">
            Tags
          </label>
          <input id="m-tags" className="input" value={tags} onChange={(e) => setTags(e.target.value)} placeholder="Separated by commas" />
        </div>
      </div>
      <div className="field">
        <label className="field-label" htmlFor="m-expires">
          Expires
        </label>
        <div className="row expiry-row">
          <input id="m-expires" className="input" type="date" value={expires} onChange={(e) => setExpires(e.target.value)} />
          {expires ? (
            <button type="button" className="button button-ghost button-small" onClick={() => setExpires("")}>
              No expiry
            </button>
          ) : null}
        </div>
        <span className="field-hint">
          Optional. After this day the memory moves to Review, under Expired, and apps stop seeing it. It is deleted for real {plural(data.thinking.graceDays, "day")} later.
        </span>
      </div>
      {memory ? (
        <p className="editor-meta">
          {sourceLabel(memory.source)}
          {memory.source.kind === "web" && memory.source.ref ? `: ${memory.source.ref}` : ""}. Created {formatDateTime(memory.createdAt)}, edited{" "}
          {formatDateTime(memory.editedAt)}.
        </p>
      ) : null}
      {other ? (
        <Notice>
          This memory was changed on another device while you were writing. Saving keeps your text in its place.{" "}
          <button
            type="button"
            className="text-button"
            data-testid="take-other"
            onClick={() => {
              setTitle(other.title);
              setBody(other.body);
              setTags(other.tags.join(", "));
              setFolderId(other.folderId);
              setOther(null);
            }}
          >
            Take the other version instead
          </button>
        </Notice>
      ) : null}
      {memory && kept.length > 0 ? <KeptVersions kept={kept} /> : null}
      {expired ? (
        <Notice>
          This memory expired on {formatDate(memory!.expiresAt!)}. Clear the date to keep it, or leave it to be deleted {plural(data.thinking.graceDays, "day")} after it expired.
        </Notice>
      ) : null}
      {memory?.source.kind === "profile" ? (
        <Notice>
          This is your Self card.{" "}
          <button type="button" className="text-button" onClick={() => goTo("profile")}>
            Edit it in the Self card tab
          </button>{" "}
          to keep its three parts in order.
        </Notice>
      ) : null}

      {confirmDelete ? (
        <div className="subpanel">
          <p className="small">Delete this memory for good? It is removed from the server, and connected apps can no longer read it.</p>
          <div className="row">
            <button type="button" className="button button-danger button-small" onClick={remove} disabled={busy}>
              Delete memory
            </button>
            <button type="button" className="button button-ghost button-small" onClick={() => setConfirmDelete(false)} disabled={busy}>
              Keep it
            </button>
          </div>
        </div>
      ) : (
        <div className="form-actions">
          <button type="submit" className="button button-primary" disabled={busy || !dirty || !title.trim()}>
            {busy ? "Saving" : memory ? "Save changes" : "Save memory"}
          </button>
          <button type="button" className="button button-ghost" onClick={() => onClose()} disabled={busy}>
            {memory ? "Close" : "Cancel"}
          </button>
          {memory ? (
            <button type="button" className="button button-ghost" onClick={() => setConfirmDelete(true)} disabled={busy}>
              Delete
            </button>
          ) : null}
        </div>
      )}
    </form>
  );
}
