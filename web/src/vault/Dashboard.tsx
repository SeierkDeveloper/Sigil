"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Api } from "./api";
import * as ops from "./ops";
import { Ctx, errorText, type TabId, type VaultCtx } from "./context";
import { Notice, Spinner } from "./ui";
import { formatBytes, plural } from "@/lib/format";
import { MemoriesTab } from "./tabs/Memories";
import { AskTab } from "./tabs/Ask";
import { LifeTab } from "./tabs/Life";
import { FoldersTab } from "./tabs/Folders";
import { AppsTab } from "./tabs/Apps";
import { LogTab } from "./tabs/Log";
import { HolderTab } from "./tabs/Holder";
import { YouTab } from "./tabs/You";
import { ImportTab } from "./tabs/Import";
import { SettingsTab } from "./tabs/Settings";
import { InboxTab } from "./tabs/Inbox";
import { TimelineTab } from "./tabs/Timeline";
import { ProfileTab } from "./tabs/Profile";
import { SelfTab } from "./tabs/Self";
import { ReviewTab } from "./tabs/Review";
import { LegacyTab } from "./tabs/Legacy";
import { RecoveryTab } from "./tabs/Recovery";
import { CapsulesTab } from "./tabs/Capsules";
import { InstructionsTab } from "./tabs/Instructions";
import { OrganisationsTab } from "./tabs/Organisations";
import { DevicesTab } from "./tabs/Devices";
import { AgentsTab } from "./tabs/Agents";
import { ProofTab } from "./tabs/Proof";
import { SyncTab } from "./tabs/Sync";
import { MeetTab } from "./tabs/Meet";
import { MatchTab } from "./tabs/Match";
import { useMatchFinisher } from "./useMatchFinisher";
import { RoomsTab } from "./tabs/Rooms";
import { useRoomTender } from "./useRoomTender";
import { IntroductionsTab } from "./tabs/Introductions";
import { useIntroTender } from "./useIntroTender";
import { useLiveSync } from "./useLiveSync";
import { useLiveVault } from "./useLiveVault";
import { useDirect } from "./useDirect";
import { sendPresence } from "./lifeOps";
import { offlineWanted, saveOfflineCopy } from "./offline";
import { loadBodies, loadVaultFast, mergeBodies, stillOpening, wantsFastUnlock } from "./fastUnlock";
import { flushCaptures, pinVaultKey } from "./deviceOps";
import { useSemanticIndex } from "./semantic";
import { useSelfAgent } from "./useSelfAgent";
import { modelCaller } from "./selfOps";
import { makeBrief, shouldMakeBrief } from "./thinkOps";
import { refresh as refreshPacks } from "./packOps";
import { WorkTab } from "./tabs/Work";
import { IdentityTab } from "./tabs/Identity";
import { LimitsTab } from "./tabs/Limits";
import { EmergencyTab } from "./tabs/Emergency";
import { AgreementsTab } from "./tabs/Agreements";
import { PacksTab } from "./tabs/Packs";
import { StorageTab } from "./tabs/Storage";
import { SharedTab } from "./tabs/Shared";
import { TelegramTab } from "./tabs/Telegram";
import { useTelegramAgent } from "./useTelegramAgent";
import { TelegramPanel } from "@/tg/TelegramPanel";
import type { TelegramLaunch } from "@/tg/bridge";
import { lastBackupAt, runBackup } from "./storageOps";
import { Guide } from "./Guide";
import { guideOpen } from "./guideOps";
import { PhraseReminder } from "./PhraseReminder";
import { TIER_NAME } from "./holderOps";
import type { Fresh } from "./VaultApp";
import { backupDue } from "@sigil/core";

// The sections of the vault, in the four groups the index shows them in. Tab ids never change.
const TAB_GROUPS: { label: string; tabs: { id: TabId; label: string }[] }[] = [
  {
    label: "Vault",
    tabs: [
      { id: "memories", label: "Memories" },
      { id: "ask", label: "Ask" },
      { id: "life", label: "Life" },
      { id: "inbox", label: "Inbox" },
      { id: "timeline", label: "Timeline" },
      { id: "review", label: "Review" },
      { id: "folders", label: "Folders" },
      { id: "import", label: "Import" },
      { id: "sync", label: "Sync" },
    ],
  },
  {
    label: "Self",
    tabs: [
      { id: "self", label: "AI self" },
      { id: "profile", label: "Self card" },
      { id: "you", label: "Model of you" },
      { id: "work", label: "Work" },
      { id: "identity", label: "Identity" },
      { id: "limits", label: "Limits" },
      { id: "meet", label: "Meet" },
      { id: "match", label: "Match" },
      { id: "rooms", label: "Rooms" },
      { id: "introductions", label: "Introductions" },
      { id: "telegram", label: "Telegram" },
    ],
  },
  {
    label: "Access",
    tabs: [
      { id: "apps", label: "Apps" },
      { id: "agents", label: "Agents" },
      { id: "devices", label: "Devices" },
      { id: "log", label: "Read log" },
      { id: "storage", label: "Storage" },
      { id: "holder", label: "Holder" },
      { id: "settings", label: "Settings" },
    ],
  },
  {
    label: "Others",
    tabs: [
      { id: "proof", label: "Proof" },
      { id: "packs", label: "Packs" },
      { id: "shared", label: "Shared memory" },
      { id: "orgs", label: "Organisations" },
      { id: "legacy", label: "Legacy" },
      { id: "recovery", label: "Recovery" },
      { id: "capsules", label: "Time capsules" },
      { id: "instructions", label: "Last instructions" },
      { id: "agreements", label: "Agreements" },
      { id: "emergency", label: "Emergency" },
    ],
  },
];

const TABS = TAB_GROUPS.flatMap((g) => g.tabs);

/** The sections always in the main row. Every other one is under More, unless the owner pins it to the row. */
const MAIN_TABS: TabId[] = ["memories", "ask", "inbox", "self", "apps", "settings"];
const PIN_KEY = "sigil.vault.pinned";

/** Pins are a convenience of this device; anything unreadable (private window, blocked storage) means none. */
function readPins(): TabId[] {
  try {
    const v = JSON.parse(window.localStorage.getItem(PIN_KEY) ?? "[]") as unknown;
    return Array.isArray(v) ? (v.filter((x) => TABS.some((t) => t.id === x) && !MAIN_TABS.includes(x as TabId)) as TabId[]) : [];
  } catch {
    return [];
  }
}

function writePins(pins: TabId[]): void {
  try {
    window.localStorage.setItem(PIN_KEY, JSON.stringify(pins));
  } catch {
    // Not kept on this device; the row still changes for now.
  }
}

const NO_MEMORIES: ops.VaultData["memories"] = [];

function tabFromHash(): TabId {
  if (typeof window === "undefined") return "memories";
  // A pairing code opened with the camera, and a legacy invite, land on their own tab.
  if (window.location.pathname.endsWith("/vault/pair") || window.location.pathname.endsWith("/vault/direct")) return "devices";
  if (window.location.pathname.endsWith("/vault/legacy")) return "legacy";
  const h = window.location.hash.replace("#", "");
  return (TABS.find((t) => t.id === h)?.id ?? "memories") as TabId;
}

/** A fast unlock's bodies loader, per open vault: what changed when, the queue the owner's clicks move to the front, and its stop. */
const FAST = new WeakMap<ops.Unlocked, { updated: Map<string, string>; abort: AbortController; first: string[] }>();
/** The last data shown for an open vault: a reload keeps the bodies already open. */
const LAST = new WeakMap<ops.Unlocked, ops.VaultData>();

/** Every load keeps the ciphertext for offline reading, when the owner turned that on for this device. */
const keepCopy = { onRaw: (raw: ops.ServerVault) => void saveOfflineCopy(raw) };

interface Props {
  api: Api;
  vault: ops.Unlocked;
  /** Set when the vault opened inside Telegram, as the Mini App. */
  telegram?: TelegramLaunch | null;
  onLock(): void;
  onSignOut(): Promise<void>;
  onDeleted(): void;
  /** Set on a vault made a moment ago. */
  fresh?: Fresh;
}

export function Dashboard({ api: baseApi, vault, telegram: launch = null, onLock, onSignOut, onDeleted, fresh }: Props) {
  const [data, setData] = useState<ops.VaultData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<TabId>(tabFromHash);
  // The dashboard only renders in the browser, once the vault is open, so the pins can be read at once.
  const [pins, setPins] = useState<TabId[]>(() => (typeof window === "undefined" ? [] : readPins()));
  const [more, setMore] = useState(false);
  const togglePin = useCallback((id: TabId) => {
    setPins((p) => {
      const next = p.includes(id) ? p.filter((x) => x !== id) : [...p, id];
      writePins(next);
      return next;
    });
  }, []);

  // Stable, so effects that update the data now and then are not restarted by every change.
  const updateData = useCallback((fn: (d: ops.VaultData) => ops.VaultData) => setData((d) => (d ? fn(d) : d)), []);
  // Direct sync between this vault's own devices: saving and deleting memories goes through it, and so does loading the vault.
  const reloadLate = useRef<() => void>(() => undefined);
  const { api, direct } = useDirect(baseApi, vault, { folders: data?.folders ?? null, update: updateData, reload: () => reloadLate.current(), graceDays: data?.thinking.graceDays });
  const lay = direct.lay;

  // A large vault opens heads first (fastUnlock.ts); its bodies follow in the background, the ones the owner opens first.
  // The loader and the last data are kept per open vault, outside React: locking makes a new vault and leaves them behind.
  useEffect(() => {
    if (data) LAST.set(vault, data);
  }, [vault, data]);
  useEffect(() => () => FAST.get(vault)?.abort.abort(), [vault]);

  const startBodies = useCallback(
    (d: ops.VaultData, updated: Map<string, string>) => {
      const prev = FAST.get(vault);
      prev?.abort.abort();
      const run = { updated, abort: new AbortController(), first: prev?.first ?? [] };
      FAST.set(vault, run);
      const pending = stillOpening(d);
      if (!pending.length) return;
      void loadBodies(api, d.folders, pending, updated, (page) => setData((x) => (x ? mergeBodies(x, page.memories) : x)), {
        signal: run.abort.signal,
        first: () => run.first,
      })
        .then(() => {
          // Every body is in: a full copy for offline reading, when this device keeps one.
          if (!run.abort.signal.aborted && offlineWanted()) void api.get<ops.ServerVault>("vault").then((raw) => saveOfflineCopy(raw)).catch(() => undefined);
        })
        .catch(() => undefined);
    },
    [api, vault],
  );

  /** Opens the vault: everything at once for most vaults, heads first for a large one. */
  const openVault = useCallback(async (): Promise<ops.VaultData> => {
    const usage = await api.get<ops.VaultData["usage"]>("usage").catch(() => null);
    if (!usage || !wantsFastUnlock(usage.memories)) {
      FAST.get(vault)?.abort.abort();
      FAST.delete(vault);
      // Changes that wait on this device are laid over what the node sent.
      return lay(await ops.loadVault(api, vault, keepCopy));
    }
    const before = LAST.get(vault);
    const beforeUpdated = FAST.get(vault)?.updated;
    const fast = await loadVaultFast(api, vault);
    let d = fast.data;
    // Bodies already open and unchanged since are kept: a reload does not fetch them again.
    if (before && beforeUpdated) d = mergeBodies(d, before.memories.filter((m) => !m.pending && beforeUpdated.get(m.id) === fast.updated.get(m.id)));
    startBodies(d, fast.updated);
    return lay(d);
  }, [api, vault, startBodies, lay]);

  /** A memory the owner opens comes first in the bodies queue. */
  const needBodies = useCallback(
    (ids: string[]) => {
      const run = FAST.get(vault);
      if (run) run.first = [...ids, ...run.first.filter((id) => !ids.includes(id))].slice(0, 200);
    },
    [vault],
  );

  const reload = useCallback(async () => {
    try {
      setData(await openVault());
      setError(null);
    } catch (err) {
      setError(errorText(err));
    }
  }, [openVault]);
  useEffect(() => {
    reloadLate.current = () => void reload();
  }, [reload]);

  useEffect(() => {
    let alive = true;
    openVault()
      .then((d) => {
        if (!alive) return;
        setData(d);
        pinVaultKey(d.boxPublic);
        // Captures sealed on this device while it was offline go to the inbox now.
        void flushCaptures(api)
          .then((n) => (n > 0 ? openVault().then((x) => alive && setData(x)) : undefined))
          .catch(() => undefined);
      })
      .catch((err) => alive && setError(errorText(err)));
    const sync = () => setTab(tabFromHash());
    window.addEventListener("hashchange", sync);
    return () => {
      alive = false;
      window.removeEventListener("hashchange", sync);
    };
    // Opened once per vault; openVault is stable for it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, vault]);

  // While bodies are still coming in, what needs whole memories waits: the AI self, live sync, Telegram, backups, the weekly brief and search by meaning.
  const settled = data && !data.opening ? data : null;

  // The encrypted size comes from the server; refresh it whenever the contents change.
  const memories = data?.memories;
  useEffect(() => {
    if (!memories) return;
    let alive = true;
    api
      .get<ops.VaultData["usage"]>("usage")
      .then((usage) => alive && setData((d) => (d && (d.usage.bytes !== usage.bytes || d.usage.memories !== usage.memories) ? { ...d, usage } : d)))
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [api, memories]);

  // While the vault is open, sign this period's presence once: the proof of a real life is built from these.
  const hasSignKey = !!data?.signKey;
  useEffect(() => {
    if (!hasSignKey) return;
    let timer = 0;
    let alive = true;
    const beat = async () => {
      let wait = 60_000;
      try {
        const r = await sendPresence(api, vault);
        wait = Math.min(Math.max((r.periodSeconds * 1000) / 2, 2000), 60_000);
        if (r.recorded && alive) setData((d) => (d ? { ...d, presence: { ...d.presence, total: d.presence.total + 1 } } : d));
      } catch {
        // Offline or signed out: the next beat tries again.
      }
      if (alive) timer = window.setTimeout(beat, wait);
    };
    void beat();
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [api, vault, hasSignKey]);

  const [focus, setFocus] = useState<string | null>(null);
  const goTo = useCallback((t: TabId) => {
    setFocus(null);
    setMore(false);
    setTab(t);
    window.history.replaceState(null, "", `#${t}`);
  }, []);
  const openMemory = useCallback((id: string) => {
    setFocus(id);
    setTab("memories");
    window.history.replaceState(null, "", "#memories");
  }, []);

  // Everything readable in the vault, own memories and accepted shared folders, is understood on this device.
  const incoming = settled?.shares.incoming;
  const settledMemories = settled?.memories;
  const indexed = useMemo(
    () => [...(settledMemories ?? NO_MEMORIES), ...(incoming ?? []).filter((s) => s.acceptedAt).flatMap((s) => s.memories)],
    [settledMemories, incoming],
  );
  const semantic = useSemanticIndex(api, vault, indexed);
  const agent = useSelfAgent(api, vault, settled, semantic, updateData);
  useMatchFinisher(api, vault, settled?.box ?? null);
  useRoomTender(api, vault, settled, updateData);
  useIntroTender(api, vault, settled?.box ?? null);
  const liveSync = useLiveSync(api, vault, settled, setData);
  const telegram = useTelegramAgent(api, vault, settled, semantic, updateData, reload);
  // What agents, apps and other devices change shows up by itself; the read log refreshes on logTick.
  const logTick = useLiveVault(api, !!data, data?.memories.length ?? 0, reload);

  // Knowledge packs this vault follows: new versions are checked and taken in once per opening.
  const packsTried = useRef(false);
  useEffect(() => {
    if (!settled || packsTried.current || settled.follows.length === 0) return;
    packsTried.current = true;
    refreshPacks(api, settled, vault)
      .then((r) => (r.updated.length ? openVault().then((d) => setData(d)) : undefined))
      .catch(() => undefined);
  }, [api, vault, settled, openVault]);

  // A copy of the vault to the owner's own storage, once per opening, when the schedule says one is due.
  const backupTried = useRef(false);
  useEffect(() => {
    if (!settled || backupTried.current) return;
    backupTried.current = true;
    const s = settled.backups.settings;
    if (!s.targets.length || !backupDue(s.every, lastBackupAt(settled.backups))) return;
    runBackup(api, vault, settled)
      .then(() => openVault().then((d) => setData(d)))
      .catch(() => undefined);
  }, [api, vault, settled, openVault]);

  // The weekly brief, once per opening, when it is due and the owner wants it.
  const briefTried = useRef(false);
  useEffect(() => {
    if (!settled || briefTried.current) return;
    briefTried.current = true;
    if (!shouldMakeBrief(settled)) return;
    const model = settled.thinking.briefWithModel ? modelCaller(settled) : null;
    makeBrief(api, vault, settled, model)
      .then((r) => setData((d) => (d ? { ...d, folders: r.createdFolder ? [...d.folders, r.folder] : d.folders, memories: [r.memory, ...d.memories] } : d)))
      .catch(() => undefined);
  }, [api, vault, settled]);


  const ctx = useMemo<VaultCtx | null>(
    () =>
      data
        ? {
            api,
            vault,
            data,
            update: updateData,
            reload,
            needBodies,
            goTo,
            openMemory,
            focus,
            semantic,
            agent,
            liveSync,
            logTick,
            telegram,
            direct,
            lock: onLock,
            signOut: onSignOut,
          }
        : null,
    [api, vault, data, updateData, reload, needBodies, goTo, openMemory, focus, semantic, agent, liveSync, logTick, telegram, direct, onLock, onSignOut],
  );

  if (error && !data) {
    return (
      <div className="vault-gate">
        <Notice kind="error">Your vault could not be loaded: {error}</Notice>
        <div className="row">
          <button type="button" className="button" onClick={() => void reload()}>
            Try again
          </button>
          <button type="button" className="button button-ghost" onClick={onLock}>
            Lock
          </button>
        </div>
      </div>
    );
  }
  if (!ctx || !data) return <Spinner label="Decrypting your vault" />;

  const activeApps = data.apps.filter((a) => !a.revokedAt).length;
  const waitingRequests = data.access.filter((r) => r.state === "pending").length;
  const proofAsks = data.proofRequests.filter((r) => r.state === "waiting" && r.request).length;

  // What waits for the owner, per section: shown on the tab, and summed on More for sections not in the row.
  const waiting: Partial<Record<TabId, { n: number; label: string }>> = {
    legacy: { n: data.trusted.filter((x) => x.state === "open" && !x.kept).length, label: "A plan that names you is open for release" },
    capsules: {
      n: data.capsules.forMe.filter((c) => c.server.state === "open" && !c.server.openedAt).length + data.capsules.toConfirm.filter((t) => !t.server.confirmedAt && !t.server.unlockedAt).length,
      label: data.capsules.forMe.some((c) => c.server.state === "open" && !c.server.openedAt) ? "A time capsule for you can be opened" : "Someone asked you to confirm an event",
    },
    instructions: { n: data.instructions.forMe.filter((x) => !x.openedAt).length, label: "Something was passed on to you" },
    orgs: {
      n: data.orgs.filter((o) => !o.me.acceptedAt).length + data.orgs.filter((o) => o.me.acceptedAt && o.folders.some((f) => f.rekeyDue)).length,
      label: data.orgs.some((o) => !o.me.acceptedAt) ? "An organisation invited you" : "A folder of your organisation waits for a new key",
    },
    inbox: { n: data.proposals.length + waitingRequests, label: `${data.proposals.length + waitingRequests} waiting` },
    work: {
      n: data.drafts.filter((d) => d.state === "waiting").length + data.acts.filter((a) => a.state === "waiting").length,
      label: `${data.drafts.filter((d) => d.state === "waiting").length + data.acts.filter((a) => a.state === "waiting").length} waiting for you`,
    },
    agreements: { n: data.agreements.filter((a) => a.role === "to" && a.state === "proposed").length, label: "An agreement waits for your signature" },
    shared: { n: data.spaces.filter((s) => s.kind !== "team" && !s.me.acceptedAt).length, label: "A shared memory waits for you to accept it" },
    meet: { n: data.meets.filter((m) => m.role === "invitee" && m.state === "invited").length, label: "An invite is waiting" },
    proof: { n: proofAsks, label: proofAsks === 1 ? "An app asks for a proof" : `${proofAsks} apps ask for a proof` },
  };
  const badge = (id: TabId) => {
    const w = waiting[id];
    return w && w.n > 0 ? (
      <span className="tab-count" aria-label={w.label}>
        {w.n}
      </span>
    ) : null;
  };
  const inRow = new Set<TabId>([...MAIN_TABS, ...pins, tab]);
  const row = TABS.filter((t) => inRow.has(t.id)).sort((a, b) => Number(!MAIN_TABS.includes(a.id)) - Number(!MAIN_TABS.includes(b.id)) || MAIN_TABS.indexOf(a.id) - MAIN_TABS.indexOf(b.id));
  const moreCount = TABS.filter((t) => !inRow.has(t.id)).reduce((n, t) => n + (waiting[t.id]?.n ?? 0), 0);

  return (
    <Ctx.Provider value={ctx}>
      <div className="dashboard">
        <div className="dashboard-bar">
          <div>
            <h1 className="dashboard-title">Your vault</h1>
            <div className="dashboard-stats">
              <span>{plural(data.memories.length, "memory", "memories")}</span>
              <span>{plural(data.folders.length, "folder")}</span>
              <span>{plural(activeApps, "connected app")}</span>
              <span>{formatBytes(data.usage.bytes)} encrypted</span>
              {direct.connected > 0 || direct.waiting.length > 0 ? (
                <span className="direct-sign" data-testid="direct-sign" data-connected={direct.connected} data-waiting={direct.waiting.length}>
                  <button type="button" className="text-button" onClick={() => goTo("devices")}>
                    {[
                      direct.connected > 0 ? `${plural(direct.connected, "device")} connected directly` : null,
                      direct.waiting.length > 0 ? `${plural(direct.waiting.length, "change")} waiting on this device` : null,
                    ]
                      .filter(Boolean)
                      .join(", ")}
                  </button>
                </span>
              ) : null}
            </div>
          </div>
          <button type="button" className="button button-small" onClick={onLock}>
            Lock vault
          </button>
        </div>

        {data.unreadable > 0 ? (
          <Notice kind="error">
            {plural(data.unreadable, "item")} in your vault could not be decrypted with your key. They are left untouched on the server.
          </Notice>
        ) : null}
        {error ? <Notice kind="error">{error}</Notice> : null}
        {data.legacy.plan?.missed && tab !== "legacy" ? (
          <Notice>
            While you were away your legacy plan reached {data.legacy.plan.missed.stage >= 3 ? "the end of its period" : "a warning stage"}. Coming back counted as a check-in.{" "}
            <button type="button" className="text-button" onClick={() => goTo("legacy")}>
              See Legacy
            </button>
          </Notice>
        ) : null}

        {launch ? <TelegramPanel launch={launch} /> : null}

        {fresh?.holderTried ? <HolderWelcome holder={data.holder} onOpen={() => goTo("holder")} /> : null}

        <PhraseReminder phrase={fresh?.phrase ?? null} />

        {guideOpen(data) && !launch ? <Guide /> : null}

        <div className="tabs tabs-main" role="tablist" aria-label="Vault sections">
          {row.map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              id={`tab-${t.id}`}
              className="tab"
              aria-selected={!more && tab === t.id}
              aria-controls={`panel-${t.id}`}
              data-pinned={pins.includes(t.id) ? "true" : undefined}
              onClick={() => goTo(t.id)}
            >
              {t.label}
              {badge(t.id)}
            </button>
          ))}
          <button type="button" className="tab tab-more" aria-expanded={more} aria-controls="vault-more" onClick={() => setMore((m) => !m)} data-testid="tab-more">
            More
            {moreCount > 0 ? (
              <span className="tab-count" aria-label={`${moreCount} waiting in More`}>
                {moreCount}
              </span>
            ) : null}
          </button>
        </div>

        {more ? (
          <nav id="vault-more" className="vault-more" aria-label="More sections">
            <p className="small muted vault-more-lead">
              Every part of your vault, in four groups. Pin the ones you use often and they stay in the row above on this device.
            </p>
            <div className="tabs" role="presentation">
              {TAB_GROUPS.map((g) => (
                <div key={g.label} className="tab-group" role="presentation">
                  <span className="tab-group-label" aria-hidden="true">
                    {g.label}
                  </span>
                  <div className="tab-group-tabs" role="presentation" data-count={g.tabs.length}>
                    {g.tabs.map((t) => (
                      <span key={t.id} className="more-item" data-current={tab === t.id ? "true" : undefined}>
                        <button type="button" className="tab" onClick={() => goTo(t.id)} data-testid={`more-${t.id}`}>
                          {t.label}
                          {badge(t.id)}
                        </button>
                        {MAIN_TABS.includes(t.id) ? null : (
                          <button
                            type="button"
                            className="pin-button"
                            aria-pressed={pins.includes(t.id)}
                            aria-label={pins.includes(t.id) ? `Unpin ${t.label} from the row` : `Pin ${t.label} to the row`}
                            title={pins.includes(t.id) ? "Unpin from the row" : "Pin to the row"}
                            onClick={() => togglePin(t.id)}
                          >
                            {pins.includes(t.id) ? "Pinned" : "Pin"}
                          </button>
                        )}
                      </span>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </nav>
        ) : null}

        <div role="tabpanel" id={`panel-${tab}`} hidden={more} aria-labelledby={`tab-${tab}`} className="tab-panel">
          {data.opening ? (
            <p className="opening-line small muted" role="status" data-testid="opening">
              <span className="opening-bar" aria-hidden="true">
                <span style={{ width: `${Math.round(((data.opening.total - data.opening.left) / data.opening.total) * 100)}%` }} />
              </span>
              Opened in a moment from titles first. Bodies decrypting on this device: {(data.opening.total - data.opening.left).toLocaleString("en-US")} of{" "}
              {data.opening.total.toLocaleString("en-US")}. Search reads first lines until they are in.
            </p>
          ) : null}
          {tab === "memories" ? <MemoriesTab /> : null}
          {tab === "ask" ? <AskTab /> : null}
          {tab === "life" ? <LifeTab /> : null}
          {tab === "inbox" ? <InboxTab /> : null}
          {tab === "self" ? <SelfTab /> : null}
          {tab === "work" ? <WorkTab /> : null}
          {tab === "identity" ? <IdentityTab /> : null}
          {tab === "limits" ? <LimitsTab /> : null}
          {tab === "meet" ? <MeetTab /> : null}
          {tab === "match" ? <MatchTab /> : null}
          {tab === "rooms" ? <RoomsTab /> : null}
          {tab === "introductions" ? <IntroductionsTab /> : null}
          {tab === "agreements" ? <AgreementsTab /> : null}
          {tab === "review" ? <ReviewTab /> : null}
          {tab === "timeline" ? <TimelineTab /> : null}
          {tab === "profile" ? <ProfileTab /> : null}
          {tab === "folders" ? <FoldersTab /> : null}
          {tab === "apps" ? <AppsTab /> : null}
          {tab === "agents" ? <AgentsTab /> : null}
          {tab === "devices" ? <DevicesTab /> : null}
          {tab === "legacy" ? <LegacyTab /> : null}
          {tab === "recovery" ? <RecoveryTab /> : null}
          {tab === "capsules" ? <CapsulesTab /> : null}
          {tab === "instructions" ? <InstructionsTab /> : null}
          {tab === "orgs" ? <OrganisationsTab /> : null}
          {tab === "proof" ? <ProofTab /> : null}
          {tab === "emergency" ? <EmergencyTab /> : null}
          {tab === "packs" ? <PacksTab /> : null}
          {tab === "log" ? <LogTab /> : null}
          {tab === "import" ? <ImportTab /> : null}
          {tab === "sync" ? <SyncTab /> : null}
          {tab === "storage" ? <StorageTab /> : null}
          {tab === "holder" ? <HolderTab /> : null}
          {tab === "you" ? <YouTab /> : null}
          {tab === "shared" ? <SharedTab /> : null}
          {tab === "telegram" ? <TelegramTab /> : null}
          {tab === "settings" ? <SettingsTab onDeleted={onDeleted} /> : null}
        </div>
      </div>
    </Ctx.Provider>
  );
}

/** On a vault just made on the holder path: what the wallet unlocked, or why it is not linked yet. */
function HolderWelcome({ holder, onOpen }: { holder: ops.HolderView | null; onOpen(): void }) {
  if (holder?.linked && holder.tier) {
    return (
      <div className="holder-welcome" data-testid="holder-welcome">
        <Notice kind="success">
          Your wallet is linked as a {TIER_NAME[holder.tier]}.{" "}
          {holder.includedOn ? `${holder.answersPerDay} included AI answers a day are on, in Ask and your AI self.` : "The holder mark is on, and you can make a Sigil Pass."}{" "}
          <button type="button" className="text-button" onClick={onOpen}>
            See Holder
          </button>
        </Notice>
      </div>
    );
  }
  return (
    <div className="holder-welcome" data-testid="holder-welcome">
      <Notice>
        {holder?.linked
          ? "Your wallet is linked. Your tier follows its balance, read every day."
          : "Your wallet could not be linked as a holder just now. Your vault is ready, and you can link it under Holder."}{" "}
        <button type="button" className="text-button" onClick={onOpen}>
          See Holder
        </button>
      </Notice>
    </div>
  );
}
