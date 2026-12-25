"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { isValidPhrase, passkeyKek, phraseKeys, randomBytes, search, toBase64Url, unwrapVaultKey, vaultCryptoKey, walletKeys, type Memory } from "@sigil/core";
import { PasskeyIcon, PhoneIcon, PhraseIcon, PlusIcon, WalletIcon } from "@/components/icons";
import { formatDate, formatDateTime } from "@/lib/format";
import * as ops from "./ops";
import { browserPasskeys } from "./passkey";
import { connectWallet, signVaultMessage } from "./wallet";
import { deriveFromDevice, offlineCopy, thisDevice, type OfflineCopy } from "./offline";
import { errorText } from "./context";
import { Notice, Spinner } from "./ui";
import { createApi, type Api } from "./api";
import { useDirect } from "./useDirect";
import { DirectPanel } from "./DirectPanel";

/**
 * The copy of the vault kept on this device, opened without the network. The
 * same keys as online: the locked vault key for the way this device last signed
 * in, opened with that passkey, wallet, phrase or device key. Memories can be
 * written, changed and deleted here: the changes wait on this device, sealed,
 * reach the vault's other devices directly when one is connected, and go to
 * the node when it is reached again (directEngine.ts).
 */
export function OfflineVault({ onBack }: { onBack(): void }) {
  const [copy, setCopy] = useState<OfflineCopy | null | undefined>(undefined);
  const [data, setData] = useState<ops.VaultData | null>(null);
  const [vault, setVault] = useState<ops.Unlocked | null>(null);
  const [phrase, setPhrase] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    offlineCopy()
      .then((c) => alive && setCopy(c))
      .catch(() => alive && setCopy(null));
    return () => {
      alive = false;
    };
  }, []);

  const open = async (kek: () => Promise<Uint8Array>) => {
    if (!copy) return;
    setBusy(true);
    setError(null);
    try {
      const raw = await unwrapVaultKey(await kek(), copy.keyslot.wrappedKey, copy.keyslot.kind);
      const opened = { raw, key: await vaultCryptoKey(raw) };
      setData(await ops.decodeVault(copy.server, opened, null));
      setVault(opened);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  if (copy === undefined) return <Spinner label="Looking for the copy on this device" />;
  if (!copy) {
    return (
      <div className="vault-gate">
        <Notice>This device keeps no copy of your vault.</Notice>
        <button type="button" className="button" onClick={onBack}>
          Back
        </button>
      </div>
    );
  }
  if (data && vault) return <OfflineList data={data} setData={setData} vault={vault} copy={copy} onBack={onBack} />;

  const kind = copy.keyslot.kind;
  return (
    <section className="vault-gate offline-gate" aria-labelledby="offline-title">
      <h1 id="offline-title" className="vault-gate-title">
        Your vault, offline
      </h1>
      <p className="muted">A copy from {formatDateTime(copy.savedAt)}, kept on this device as ciphertext. Open it the way you last signed in here. What you change waits on this device, sealed, and goes to Sigil when it is reached again.</p>
      {error ? <Notice kind="error">{error}</Notice> : null}
      <div className="method-list">
        {kind === "device" ? (
          <button
            type="button"
            className="method"
            disabled={busy}
            onClick={() =>
              void open(async () => {
                const d = await thisDevice();
                if (!d) throw new Error("This browser no longer holds the device key.");
                return deriveFromDevice(d.key, "sigil:kek:device");
              })
            }
          >
            <PhoneIcon className="method-icon" />
            <span>
              <span className="method-title">Open with this device</span>
              <span className="method-text">The device key this browser keeps.</span>
            </span>
          </button>
        ) : null}
        {kind === "passkey" ? (
          <button
            type="button"
            className="method"
            disabled={busy}
            onClick={() =>
              void open(async () => {
                const got = await browserPasskeys.get({ challenge: toBase64Url(randomBytes(32)), rpId: window.location.hostname, userVerification: "required" });
                if (!got.prf) throw new Error("This passkey did not give a key.");
                return passkeyKek(got.prf);
              })
            }
          >
            <PasskeyIcon className="method-icon" />
            <span>
              <span className="method-title">Use your passkey</span>
              <span className="method-text">It works without the network.</span>
            </span>
          </button>
        ) : null}
        {kind === "wallet" && copy.keyslot.address ? (
          <button
            type="button"
            className="method"
            disabled={busy}
            onClick={() =>
              void open(async () => {
                const { provider, address } = await connectWallet();
                if (address.toLowerCase() !== copy.keyslot.address!.toLowerCase()) throw new Error("This copy opens with another wallet.");
                return (await walletKeys(address, await signVaultMessage(provider, address))).kek;
              })
            }
          >
            <WalletIcon className="method-icon" />
            <span>
              <span className="method-title">Use your wallet</span>
              <span className="method-text">A signature, never a transaction.</span>
            </span>
          </button>
        ) : null}
      </div>
      {kind === "phrase" ? (
        <form
          className="subpanel"
          onSubmit={(e) => {
            e.preventDefault();
            if (!isValidPhrase(phrase)) return setError("That is not a valid recovery phrase.");
            void open(async () => (await phraseKeys(phrase)).kek);
          }}
        >
          <div className="field">
            <label className="field-label" htmlFor="offline-phrase">
              <PhraseIcon /> Recovery phrase
            </label>
            <textarea id="offline-phrase" className="textarea" rows={4} value={phrase} onChange={(e) => setPhrase(e.target.value)} autoComplete="off" spellCheck={false} />
          </div>
          <button type="submit" className="button button-primary" disabled={busy}>
            Open the copy
          </button>
        </form>
      ) : null}
      <p className="small muted gate-signout">
        <button type="button" className="text-button" onClick={onBack}>
          Back
        </button>
      </p>
    </section>
  );
}

function OfflineList({ data, setData, vault, copy, onBack }: { data: ops.VaultData; setData(fn: (d: ops.VaultData | null) => ops.VaultData | null): void; vault: ops.Unlocked; copy: OfflineCopy; onBack(): void }) {
  const base = useMemo(() => createApi(), []);
  const update = useCallback((fn: (d: ops.VaultData) => ops.VaultData) => setData((d) => (d ? fn(d) : d)), [setData]);
  const { api, direct } = useDirect(base, vault, { folders: data.folders, update, copy: copy.server.memories, graceDays: data.thinking.graceDays });
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState<string | "new" | null>(null);
  const [devices, setDevices] = useState(() => typeof window !== "undefined" && window.location.pathname.endsWith("/vault/direct"));
  const names = useMemo(() => new Map(data.folders.map((f) => [f.id, f.name])), [data.folders]);
  const canWrite = direct.status === "on" || direct.status === "off" || direct.status === "removed";

  // Changes made here earlier that have not reached Sigil are laid over the copy.
  const lay = direct.lay;
  const started = direct.status !== "starting";
  useEffect(() => {
    if (!started) return;
    let alive = true;
    void lay(data).then((d) => alive && d !== data && setData(() => d));
    return () => {
      alive = false;
    };
    // Once, when direct sync has read what this device kept.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [started, lay]);

  const shown = useMemo(
    () =>
      query.trim()
        ? search(
            data.memories.map((m) => ({ ...m, text: m.body })),
            query,
            50,
          ).map((h) => h.item as Memory)
        : data.memories.slice(0, 200),
    [data.memories, query],
  );
  const current = open && open !== "new" ? (data.memories.find((m) => m.id === open) ?? null) : null;
  return (
    <div className="dashboard offline-vault">
      <div className="dashboard-bar">
        <div>
          <h1 className="dashboard-title">Your vault, offline</h1>
          <div className="dashboard-stats">
            <span>Copy from {formatDateTime(copy.savedAt)}</span>
            {direct.waiting.length > 0 ? <span data-testid="direct-sign">{direct.waiting.length === 1 ? "1 change waiting on this device" : `${direct.waiting.length} changes waiting on this device`}</span> : null}
            {direct.connected > 0 ? <span>{direct.connected === 1 ? "1 device connected directly" : `${direct.connected} devices connected directly`}</span> : null}
            {!canWrite && started ? <span>Read only</span> : null}
          </div>
        </div>
        <button type="button" className="button button-small" onClick={onBack}>
          Close
        </button>
      </div>
      <div className="toolbar">
        <label className="visually-hidden" htmlFor="offline-search">
          Search
        </label>
        <input id="offline-search" className="input search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search titles, tags and text on this device" />
        {canWrite && data.folders.length > 0 ? (
          <button type="button" className="button button-primary" data-testid="offline-new" onClick={() => setOpen("new")}>
            <PlusIcon /> New memory
          </button>
        ) : null}
        <button type="button" className="button" aria-expanded={devices} data-testid="offline-devices" onClick={() => setDevices((v) => !v)}>
          <PhoneIcon /> Devices
        </button>
      </div>
      {devices ? <DirectPanel direct={direct} titleOf={(id) => data.memories.find((m) => m.id === id)?.title ?? null} /> : null}
      <div className="memory-layout">
        <ul className="memory-list">
          {shown.map((m) => (
            <li key={m.id}>
              <button type="button" className="memory-item" aria-current={open === m.id ? "true" : undefined} onClick={() => setOpen(m.id)}>
                <span className="memory-item-title">{m.title}</span>
                <span className="memory-item-meta">
                  {names.get(m.folderId)}, {formatDate(m.editedAt)}
                </span>
              </button>
            </li>
          ))}
        </ul>
        {open === "new" || current ? (
          canWrite ? (
            <OfflineEditor key={current?.id ?? "new"} api={api} data={data} memory={current} update={update} onClose={(id) => setOpen(id ?? null)} />
          ) : current ? (
            <article className="editor editor-readonly">
              <h2 className="editor-title">{current.title}</h2>
              <p className="editor-meta">
                In {names.get(current.folderId)}. Edited {formatDateTime(current.editedAt)}.
              </p>
              <div className="editor-body">{current.body}</div>
            </article>
          ) : null
        ) : (
          <p className="muted small">Choose a memory to read or change it.</p>
        )}
      </div>
    </div>
  );
}

/** Writing without the network: the same sealing as online, and the change waits on this device. */
function OfflineEditor({ api, data, memory, update, onClose }: { api: Api; data: ops.VaultData; memory: Memory | null; update(fn: (d: ops.VaultData) => ops.VaultData): void; onClose(id?: string): void }) {
  const [title, setTitle] = useState(memory?.title ?? "");
  const [body, setBody] = useState(memory?.body ?? "");
  const [folderId, setFolderId] = useState(memory?.folderId ?? data.folders[0]?.id ?? "");
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dirty = !memory || title !== memory.title || body !== memory.body;

  const run = async (fn: () => Promise<void>) => {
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
  const save = () =>
    run(async () => {
      const folder = data.folders.find((f) => f.id === folderId);
      if (!folder) throw new Error("Choose a folder.");
      const grace = data.thinking.graceDays;
      const saved = memory ? await ops.updateMemory(api, data.folders, memory, { title, body }, grace) : await ops.createMemory(api, folder, { title, body, tags: [] }, grace);
      update((d) => ({ ...d, memories: [saved, ...d.memories.filter((m) => m.id !== saved.id)] }));
      onClose(saved.id);
    });
  const remove = () =>
    run(async () => {
      if (!memory) return;
      await ops.deleteMemories(api, [memory.id]);
      update((d) => ({ ...d, memories: d.memories.filter((m) => m.id !== memory.id) }));
      onClose();
    });

  return (
    <form
      className="editor"
      aria-label={memory ? "Edit memory" : "New memory"}
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      {error ? <Notice kind="error">{error}</Notice> : null}
      <div className="field">
        <label className="field-label" htmlFor="o-title">
          Title
        </label>
        <input id="o-title" className="input" value={title} maxLength={300} onChange={(e) => setTitle(e.target.value)} required />
      </div>
      <div className="field">
        <label className="field-label" htmlFor="o-body">
          Memory
        </label>
        <textarea id="o-body" className="textarea" value={body} onChange={(e) => setBody(e.target.value)} rows={10} />
      </div>
      {memory ? (
        <p className="editor-meta">
          In {data.folders.find((f) => f.id === memory.folderId)?.name}. Edited {formatDateTime(memory.editedAt)}.
        </p>
      ) : (
        <div className="field">
          <label className="field-label" htmlFor="o-folder">
            Folder
          </label>
          <select id="o-folder" className="select" value={folderId} onChange={(e) => setFolderId(e.target.value)}>
            {data.folders.map((f) => (
              <option key={f.id} value={f.id}>
                {f.name}
              </option>
            ))}
          </select>
        </div>
      )}
      {confirm ? (
        <div className="subpanel">
          <p className="small">Delete this memory? The deletion waits on this device and reaches Sigil and your other devices when they are reached.</p>
          <div className="row">
            <button type="button" className="button button-danger button-small" onClick={() => void remove()} disabled={busy}>
              Delete memory
            </button>
            <button type="button" className="button button-ghost button-small" onClick={() => setConfirm(false)} disabled={busy}>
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
            <button type="button" className="button button-ghost" onClick={() => setConfirm(true)} disabled={busy}>
              Delete
            </button>
          ) : null}
        </div>
      )}
    </form>
  );
}
