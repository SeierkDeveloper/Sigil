"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { DEFAULT_ORG_ACCESS, ORG_READ_STEPS, ORG_ROLE_LABELS, parseVaultCode, vaultFingerprint, type Memory, type OrgAccess, type OrgFolderAccess, type OrgRole } from "@sigil/core";
import { AgentIcon, CheckIcon, FolderIcon, KeyIcon, PersonIcon, PlusIcon, SealIcon, TeamIcon } from "@/components/icons";
import { formatDateTime, plural, shortHash } from "@/lib/format";
import * as orgs from "../orgOps";
import { fleetOf } from "../fleetOps";
import { errorText, useVault } from "../context";
import { Empty, Fingerprint, Notice } from "../ui";
import { Fleets } from "./OrgFleets";
import { DataRequests } from "./OrgRequests";
import { list, useAct } from "./orgShared";

const ACCESS_TEXT: Record<OrgAccess, string> = { none: "No access", read: "Read", write: "Read and write" };

/** A budget as the read log keeps it, in words. */
function budgetWords(subject: string | null): string {
  const m = /reads=(\w+);writes=(\w+)$/.exec(subject ?? "");
  if (!m) return "the one every agent has";
  const say = (n: string, one: string) => (n === "none" ? `no limit of ${one}s` : plural(Number(n), one));
  return `${say(m[1], "read")} and ${say(m[2], "write")} a day`;
}

function ruleText(a: OrgFolderAccess): string {
  const say = (who: string, v: OrgAccess) => (v === "write" ? `${who} read and write` : v === "read" ? `${who} read` : `${who} have no access`);
  return `${say("Members", a.member)}. ${say("Read-only members", a.reader)}. ${say("Agents", a.agent)}.`;
}

export function OrganisationsTab() {
  const { api, data, reload } = useVault();
  const [making, setMaking] = useState(false);
  const [name, setName] = useState("");
  const [me, setMe] = useState("");
  const [about, setAbout] = useState("");
  const { busy, error, act } = useAct();

  // Fresh from the node whenever the tab opens: an invitation or a change by an admin may have come since the vault was unlocked.
  useEffect(() => {
    void reload().catch(() => undefined);
  }, [reload]);

  const invited = data.orgs.filter((o) => !o.me.acceptedAt);
  const mine = data.orgs.filter((o) => o.me.acceptedAt);

  return (
    <div className="orgs">
      <div className="panel-header">
        <h2 className="panel-title">Organisations</h2>
        {!making ? (
          <button type="button" className="button button-small" onClick={() => setMaking(true)}>
            <PlusIcon /> New organisation
          </button>
        ) : null}
      </div>
      <p className="small muted screen-help">
        One memory for a company. People and agents join with a role, each folder says what each role may do, and every time the node serves a folder&apos;s titles or a memory to anyone, it is written to the
        organisation&apos;s read log and sealed with the hour.
      </p>
      {error ? <Notice kind="error">{error}</Notice> : null}

      {making ? (
        <form
          className="subpanel"
          aria-label="New organisation"
          onSubmit={(e) => {
            e.preventDefault();
            void act("make", async () => {
              await orgs.createOrg(api, data, name, me, about);
              setMaking(false);
              setName("");
              setAbout("");
            });
          }}
        >
          <div className="grid grid-2">
            <div className="field">
              <label className="field-label" htmlFor="org-name">
                Name of the organisation
              </label>
              <input id="org-name" className="input" value={name} maxLength={120} onChange={(e) => setName(e.target.value)} placeholder="For example Northwind" required />
            </div>
            <div className="field">
              <label className="field-label" htmlFor="org-me">
                Your name in it
              </label>
              <input id="org-me" className="input" value={me} maxLength={80} onChange={(e) => setMe(e.target.value)} placeholder="For example Sam" required />
            </div>
          </div>
          <div className="field">
            <label className="field-label" htmlFor="org-about">
              A line about it (optional)
            </label>
            <input id="org-about" className="input" value={about} maxLength={400} onChange={(e) => setAbout(e.target.value)} />
          </div>
          <p className="small muted">Your browser makes the organisation&apos;s key and seals it to your vault. You are its owner. The node receives the name encrypted.</p>
          <div className="row">
            <button type="submit" className="button button-small button-primary" disabled={!!busy || !name.trim() || !me.trim()}>
              {busy === "make" ? "Making its key" : "Make the organisation"}
            </button>
            <button type="button" className="button button-small button-ghost" onClick={() => setMaking(false)}>
              Cancel
            </button>
          </div>
        </form>
      ) : null}

      {invited.length ? (
        <section aria-labelledby="org-invited-title">
          <h3 id="org-invited-title" className="settings-heading">
            Invitations <span className="small faint">{invited.length}</span>
          </h3>
          <ul className="space-list">
            {invited.map((o) => (
              <Invitation key={o.id} org={o} />
            ))}
          </ul>
        </section>
      ) : null}

      {mine.length === 0 && invited.length === 0 && !making ? (
        <Empty
          icon={<TeamIcon />}
          title="You are not in an organisation yet"
          action={
            <button type="button" className="button button-primary" onClick={() => setMaking(true)}>
              Make an organisation
            </button>
          }
        >
          Make one and invite people by their vault code, or hand your vault code to the owner of one. Your code is under Folders.
        </Empty>
      ) : null}

      <ul className="space-list org-list">
        {mine.map((o) => (
          <OrgCard key={o.id} org={o} />
        ))}
      </ul>
    </div>
  );
}

function Invitation({ org }: { org: orgs.OrgView }) {
  const { api } = useVault();
  const { busy, error, act } = useAct();
  const owner = org.members.find((m) => m.role === "owner");
  return (
    <li className="space-card subpanel" data-state="invited" data-testid="org-invitation">
      <p className="space-title">
        <TeamIcon /> {org.name}
      </p>
      <p className="small muted">
        You were invited as {ORG_ROLE_LABELS[org.me.role].toLowerCase()}
        {owner ? `. Its owner is ${owner.label}` : ""}. Nothing of it is served to you until you accept.
      </p>
      {owner ? (
        <p className="small muted">
          Owner&apos;s vault: <Fingerprint value={vaultFingerprint(owner.publicKey)} />
        </p>
      ) : null}
      {error ? <Notice kind="error">{error}</Notice> : null}
      <div className="row">
        <button type="button" className="button button-small button-primary" disabled={!!busy} onClick={() => void act("accept", () => orgs.acceptOrg(api, org.id))}>
          {busy === "accept" ? "Accepting" : "Accept"}
        </button>
        <button type="button" className="button button-small button-ghost" disabled={!!busy} onClick={() => void act("decline", () => orgs.leaveOrg(api, org.id))}>
          Decline
        </button>
      </div>
    </li>
  );
}

type Section = "folders" | "people" | "fleets" | "requests" | "log";

function OrgCard({ org }: { org: orgs.OrgView }) {
  const { api } = useVault();
  const [section, setSection] = useState<Section>("folders");
  const [titles, setTitles] = useState<Map<string, string>>(new Map());
  const [message, setMessage] = useState<string | null>(null);
  const { busy, error, act } = useAct();
  const manager = orgs.manages(org);
  const due = org.folders.filter((f) => f.rekeyDue);
  const learn = useCallback((items: { id: string; title: string }[]) => setTitles((was) => new Map([...was, ...items.map((m) => [m.id, m.title] as const)])), []);
  const people = org.members.filter((m) => m.kind === "vault").length;
  const agents = org.members.length - people;

  return (
    <li className="space-card subpanel org-card" data-state="member" data-role={org.me.role} data-testid="org-card">
      <div className="space-head">
        <p className="space-title">
          <TeamIcon /> {org.name}
        </p>
        <span className="badge badge-strong" data-testid="org-my-role">
          {ORG_ROLE_LABELS[org.me.role]}
        </span>
      </div>
      {org.about ? <p className="small muted">{org.about}</p> : null}
      <p className="small faint">
        {plural(people, "person", "people")}, {plural(agents, "agent")}, {plural(org.folders.length, "folder")} {manager ? "in all" : "your role opens"}.
      </p>
      {org.untrusted.length ? (
        <Notice kind="error">
          {plural(org.untrusted.length, "member")} of this organisation {org.untrusted.length === 1 ? "does" : "do"} not carry a tag made with its key. Nothing is sealed to anyone until the owner or an admin removes
          them.
        </Notice>
      ) : null}
      {!org.fleetsTrusted ? <Notice kind="error">The fleets of this organisation do not carry a tag made with its key: the node&apos;s list is not the one an owner or admin made. Nothing is sealed to anyone while that is so.</Notice> : null}
      {error ? <Notice kind="error">{error}</Notice> : null}
      {message ? <Notice kind="success">{message}</Notice> : null}
      {manager && due.length ? (
        <div className="subpanel org-due" data-testid="org-rekey-due">
          <p className="small">
            Someone who could read {list(due.map((f) => `"${f.name}"`))} left on their own. The node stopped serving them at once, but they still hold the old {due.length === 1 ? "key" : "keys"}. Give{" "}
            {due.length === 1 ? "the folder a new key" : "the folders new keys"}: every memory in {due.length === 1 ? "it" : "them"} is encrypted again in your browser.
          </p>
          <button
            type="button"
            className="button button-small button-primary"
            disabled={!!busy}
            onClick={() =>
              void act("rekey", async () => {
                const r = await orgs.change(api, org, { rekey: due.map((f) => f.id) });
                setMessage(`${list(r.rekeyed.map((n) => `"${n}"`))} ${r.rekeyed.length === 1 ? "has a new key" : "have new keys"}. ${plural(r.memories, "memory", "memories")} encrypted again.`);
              })
            }
          >
            <KeyIcon /> {busy === "rekey" ? "Making new keys" : due.length === 1 ? "Give it a new key" : "Give them new keys"}
          </button>
        </div>
      ) : null}

      <div className="org-sections" role="group" aria-label={`Sections of ${org.name}`}>
        {(
          [
            ["folders", "Folders"],
            ["people", "People and agents"],
            ["fleets", "Fleets"],
            ...(manager ? [["requests", "Data requests"]] : []),
            ["log", "Who read what"],
          ] as [Section, string][]
        ).map(([id, label]) => (
          <button key={id} type="button" className="button button-small org-section-button" aria-pressed={section === id} onClick={() => setSection(id)}>
            {label}
          </button>
        ))}
      </div>

      {section === "folders" ? <Folders org={org} titles={titles} learn={learn} onMessage={setMessage} /> : null}
      {section === "people" ? <People org={org} onMessage={setMessage} /> : null}
      {section === "fleets" ? <Fleets org={org} titles={titles} onMessage={setMessage} /> : null}
      {section === "requests" && manager ? <DataRequests org={org} /> : null}
      {section === "log" ? <ReadLog org={org} titles={titles} /> : null}
    </li>
  );
}

// ---------------------------------------------------------------- folders

function AccessPicker({ idPrefix, value, onChange, disabled }: { idPrefix: string; value: OrgFolderAccess; onChange(next: OrgFolderAccess): void; disabled?: boolean }) {
  const pick = (key: keyof OrgFolderAccess, label: string, options: OrgAccess[]) => (
    <div className="field">
      <label className="field-label" htmlFor={`${idPrefix}-${key}`}>
        {label}
      </label>
      <select id={`${idPrefix}-${key}`} className="select select-small" value={value[key]} disabled={disabled} onChange={(e) => onChange({ ...value, [key]: e.target.value } as OrgFolderAccess)}>
        {options.map((o) => (
          <option key={o} value={o}>
            {ACCESS_TEXT[o]}
          </option>
        ))}
      </select>
    </div>
  );
  return (
    <div className="grid grid-3 org-access">
      {pick("member", "Members", ["write", "read", "none"])}
      {pick("reader", "Read-only members", ["read", "none"])}
      {pick("agent", "Agents", ["write", "read", "none"])}
    </div>
  );
}

function Folders({ org, titles, learn, onMessage }: { org: orgs.OrgView; titles: Map<string, string>; learn(items: { id: string; title: string }[]): void; onMessage(text: string | null): void }) {
  const { api } = useVault();
  const manager = orgs.manages(org);
  const [making, setMaking] = useState(false);
  const [name, setName] = useState("");
  const [access, setAccess] = useState<OrgFolderAccess>(DEFAULT_ORG_ACCESS);
  const { busy, error, act } = useAct();

  return (
    <section aria-label={`Folders of ${org.name}`}>
      {error ? <Notice kind="error">{error}</Notice> : null}
      {org.folders.length === 0 ? (
        <p className="small faint">{manager ? "No folders yet. Make the first one and say what each role may do in it." : "Your role opens no folder of this organisation yet."}</p>
      ) : null}
      <ul className="org-folders">
        {org.folders.map((f) => (
          <FolderCard key={f.id} org={org} folder={f} titles={titles} learn={learn} onMessage={onMessage} />
        ))}
      </ul>
      {manager ? (
        making ? (
          <form
            className="subpanel"
            aria-label="New folder"
            onSubmit={(e) => {
              e.preventDefault();
              void act("folder", async () => {
                await orgs.createFolder(api, org, name, access);
                setName("");
                setAccess(DEFAULT_ORG_ACCESS);
                setMaking(false);
              });
            }}
          >
            <div className="field">
              <label className="field-label" htmlFor={`org-folder-name-${org.id}`}>
                Name of the folder
              </label>
              <input id={`org-folder-name-${org.id}`} className="input" value={name} maxLength={120} onChange={(e) => setName(e.target.value)} placeholder="For example Contracts" required />
            </div>
            <AccessPicker idPrefix={`org-new-${org.id}`} value={access} onChange={setAccess} />
            <p className="small muted">
              The owner and admins always read and write. The folder gets its own key, sealed in your browser to each member whose role may read it and to nobody else. An agent never gets more than the vault it
              belongs to.
            </p>
            <div className="row">
              <button type="submit" className="button button-small button-primary" disabled={!!busy || !name.trim()}>
                {busy === "folder" ? "Making its key" : "Make the folder"}
              </button>
              <button type="button" className="button button-small button-ghost" onClick={() => setMaking(false)}>
                Cancel
              </button>
            </div>
          </form>
        ) : (
          <button type="button" className="button button-small" onClick={() => setMaking(true)}>
            <PlusIcon /> New folder
          </button>
        )
      ) : null}
    </section>
  );
}

function FolderCard({ org, folder, titles, learn, onMessage }: { org: orgs.OrgView; folder: orgs.OrgFolderView; titles: Map<string, string>; learn(items: { id: string; title: string }[]): void; onMessage(text: string | null): void }) {
  const { api } = useVault();
  const manager = orgs.manages(org);
  const [index, setIndex] = useState<orgs.OrgMemoryHead[] | null>(null);
  const [open, setOpen] = useState<Memory | null>(null);
  const [writing, setWriting] = useState(false);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [rule, setRule] = useState<OrgFolderAccess | null>(null);
  const [deleting, setDeleting] = useState(false);
  const { busy, error, act } = useAct();
  const label = (id: string | null) => org.members.find((m) => m.id === id)?.label ?? org.former.find((m) => m.id === id)?.label ?? "A former member";
  const lost = rule ? orgs.changePreview(org, { access: [{ folderId: folder.id, access: rule }] }) : [];
  const changed = rule && JSON.stringify(rule) !== JSON.stringify(folder.access);

  const list = async () => {
    const heads = await orgs.folderIndex(api, org, folder.id);
    setIndex(heads);
    learn(heads);
  };

  return (
    <li className="org-folder" data-testid="org-folder" data-access={folder.mine}>
      <div className="org-folder-head">
        <p className="org-folder-name">
          <FolderIcon /> {folder.name}
        </p>
        <span className="badge">{folder.mine === "write" ? "You read and write" : "You read"}</span>
      </div>
      <p className="small muted" data-testid="org-folder-rule">
        {plural(folder.count, "memory", "memories")}. {ruleText(folder.access)}
      </p>
      {!folder.folder ? <Notice kind="error">This folder&apos;s key did not open with your vault key.</Notice> : null}
      {!folder.ruleTrusted ? <Notice kind="error">This folder&apos;s rule does not carry a tag made with the organisation&apos;s key. Set the rule again before anything else is sealed.</Notice> : null}
      {error ? <Notice kind="error">{error}</Notice> : null}

      {index ? (
        <div className="org-folder-open" data-testid="org-folder-index">
          {index.length === 0 ? <p className="small faint">Nothing in this folder yet.</p> : null}
          <ul className="list space-memories">
            {index.map((m) => (
              <li key={m.id} className="list-row">
                <div className="list-row-main">
                  <button
                    type="button"
                    className="text-button list-row-title"
                    aria-expanded={open?.id === m.id}
                    disabled={!!busy}
                    onClick={() => (open?.id === m.id ? setOpen(null) : void act(`read-${m.id}`, async () => setOpen(await orgs.readMemory(api, org, folder.id, m.id)), { reload: false }))}
                  >
                    {m.title}
                  </button>
                  <p className="list-row-meta">
                    By {label(m.author)}, {formatDateTime(m.editedAt)}
                  </p>
                  {open?.id === m.id ? (
                    <p className="space-memory-body" data-testid="org-memory-body">
                      {open.body}
                    </p>
                  ) : null}
                </div>
                {folder.mine === "write" ? (
                  <div className="list-row-actions">
                    <button
                      type="button"
                      className="button button-small button-ghost"
                      disabled={!!busy}
                      onClick={() =>
                        void act(`del-${m.id}`, async () => {
                          await orgs.deleteMemory(api, org.id, folder.id, m.id);
                          setIndex((was) => was?.filter((x) => x.id !== m.id) ?? null);
                        })
                      }
                    >
                      Delete
                    </button>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
          <p className="small faint">Opening a title fetches that memory from the node, and the read is written to the organisation&apos;s read log with your name.</p>
        </div>
      ) : null}

      {writing ? (
        <form
          className="subpanel"
          aria-label={`Write to ${folder.name}`}
          onSubmit={(e) => {
            e.preventDefault();
            void act("write", async () => {
              const saved = await orgs.saveMemory(api, org, folder.id, { title, body });
              learn([saved]);
              setIndex((was) => (was ? [{ ...saved, author: org.me.id, updatedAt: saved.editedAt, snippet: saved.body.slice(0, 240) }, ...was] : was));
              setTitle("");
              setBody("");
              setWriting(false);
            });
          }}
        >
          <div className="field">
            <label className="field-label" htmlFor={`om-title-${folder.id}`}>
              Title
            </label>
            <input id={`om-title-${folder.id}`} className="input" value={title} maxLength={300} onChange={(e) => setTitle(e.target.value)} required />
          </div>
          <div className="field">
            <label className="field-label" htmlFor={`om-body-${folder.id}`}>
              Memory
            </label>
            <textarea id={`om-body-${folder.id}`} className="textarea" rows={4} value={body} onChange={(e) => setBody(e.target.value)} />
          </div>
          <div className="row">
            <button type="submit" className="button button-small button-primary" disabled={!!busy || !title.trim()}>
              {busy === "write" ? "Encrypting" : "Save to the folder"}
            </button>
            <button type="button" className="button button-small button-ghost" onClick={() => setWriting(false)}>
              Cancel
            </button>
          </div>
        </form>
      ) : null}

      {rule ? (
        <div className="subpanel" data-testid="org-folder-rule-editor">
          <AccessPicker idPrefix={`org-rule-${folder.id}`} value={rule} onChange={setRule} disabled={!!busy} />
          {lost.length ? (
            <p className="small" data-testid="org-rule-rekey">
              This takes the folder away from someone who holds its key. It gets a new key: your browser fetches its {plural(folder.count, "memory", "memories")}, encrypts {folder.count === 1 ? "it" : "them"}{" "}
              again and seals the new key to those who keep the folder.
            </p>
          ) : changed ? (
            <p className="small muted">Nobody loses the folder. Its key is sealed in your browser to those who newly may read it.</p>
          ) : null}
          <div className="row">
            <button
              type="button"
              className="button button-small button-primary"
              disabled={!!busy || !changed}
              onClick={() =>
                void act("rule", async () => {
                  const r = await orgs.change(api, org, { access: [{ folderId: folder.id, access: rule }] });
                  setRule(null);
                  onMessage(r.rekeyed.length ? `The rule of "${folder.name}" changed and the folder has a new key. ${plural(r.memories, "memory", "memories")} encrypted again.` : `The rule of "${folder.name}" changed.`);
                })
              }
            >
              {busy === "rule" ? (lost.length ? "Making a new key" : "Sealing") : "Save the rule"}
            </button>
            <button type="button" className="button button-small button-ghost" onClick={() => setRule(null)}>
              Cancel
            </button>
          </div>
        </div>
      ) : null}

      {deleting ? (
        <div className="subpanel">
          <p className="small">
            Delete &quot;{folder.name}&quot; with its {plural(folder.count, "memory", "memories")} for everyone? This cannot be undone.
          </p>
          <div className="row">
            <button type="button" className="button button-small button-danger" disabled={!!busy} onClick={() => void act("delete", () => orgs.deleteFolder(api, org.id, folder.id))}>
              Delete the folder
            </button>
            <button type="button" className="button button-small button-ghost" onClick={() => setDeleting(false)}>
              Keep it
            </button>
          </div>
        </div>
      ) : null}

      {!rule && !deleting && !writing ? (
        <div className="row org-folder-actions">
          <button type="button" className="button button-small" disabled={!!busy || !folder.folder} onClick={() => (index ? (setIndex(null), setOpen(null)) : void act("index", list, { reload: false }))}>
            {index ? "Close" : busy === "index" ? "Opening" : "Open the folder"}
          </button>
          {folder.mine === "write" && folder.folder ? (
            <button type="button" className="button button-small" onClick={() => setWriting(true)}>
              <PlusIcon /> Write a memory
            </button>
          ) : null}
          {manager ? (
            <>
              <button type="button" className="button button-small button-ghost" onClick={() => setRule(folder.access)}>
                Change the rule
              </button>
              <button type="button" className="button button-small button-ghost" onClick={() => setDeleting(true)}>
                Delete
              </button>
            </>
          ) : null}
        </div>
      ) : null}
      {!index && !rule && !deleting && !writing ? (
        <p className="small faint">
          Opening the folder lists its titles. That listing is written to the organisation&apos;s read log{titles.size ? "" : ", like every memory you open after it"}.
        </p>
      ) : null}
    </li>
  );
}

// ---------------------------------------------------------------- people and agents

function People({ org, onMessage }: { org: orgs.OrgView; onMessage(text: string | null): void }) {
  const { api, vault, data } = useVault();
  const manager = orgs.manages(org);
  const owner = org.me.role === "owner";
  const [adding, setAdding] = useState<null | "person" | "agent">(null);
  const [label, setLabel] = useState("");
  const [code, setCode] = useState("");
  const [role, setRole] = useState<OrgRole>("member");
  const [appId, setAppId] = useState("");
  const [pending, setPending] = useState<null | { input: orgs.OrgChangeInput; text: string; done: string; danger: boolean }>(null);
  const [leaving, setLeaving] = useState<null | "leave" | "delete">(null);
  const { busy, error, act } = useAct();
  const name = (id: string | null) => org.members.find((m) => m.id === id)?.label ?? "a former member";
  const fingerprint = useMemo(() => {
    try {
      return vaultFingerprint(parseVaultCode(code));
    } catch {
      return null;
    }
  }, [code]);
  const myAgents = data.agents.flatMap((a) => {
    const app = data.apps.find((x) => x.id === a.appId);
    return app && !app.revokedAt && !org.members.some((m) => m.appId === a.appId) ? [app] : [];
  });

  /** A change that takes a folder away from someone is shown first, with the folders that get new keys. */
  const propose = (input: orgs.OrgChangeInput, what: string, done: string, danger = false) => {
    const lost = orgs.changePreview(org, input);
    const rekey = lost.length
      ? ` ${list(lost.map((n) => `"${n}"`))} ${lost.length === 1 ? "gets a new key" : "get new keys"}: your browser fetches ${lost.length === 1 ? "it" : "them"}, encrypts every memory again and seals the new ${lost.length === 1 ? "key" : "keys"} to those who keep ${lost.length === 1 ? "the folder" : "the folders"}.`
      : "";
    if (!lost.length && !input.remove?.length) {
      void act("change", async () => {
        await orgs.change(api, org, input);
        onMessage(done);
      });
      return;
    }
    setPending({ input, text: `${what}${rekey}${input.remove?.length ? " The organisation's own key is made again too." : ""}`, done, danger });
  };

  return (
    <section aria-label={`People and agents of ${org.name}`}>
      {error ? <Notice kind="error">{error}</Notice> : null}
      <ul className="space-members" aria-label={`Members of ${org.name}`}>
        {org.members.map((m) => (
          <li key={m.id} className="space-member" data-kind={m.kind} data-trusted={m.trusted ? "true" : "false"} data-testid="org-member">
            <span className="space-member-name">
              {m.kind === "agent" ? <AgentIcon /> : <PersonIcon />} {m.label}
              {m.id === org.me.id ? " (you)" : ""}
            </span>
            <span className="space-member-meta">
              {ORG_ROLE_LABELS[m.role]}
              {m.kind === "vault" && !m.acceptedAt ? ", not accepted yet" : ""}
              {m.kind === "agent" && m.owner ? ` of ${name(m.owner)}` : ""}
              {fleetOf(org, m.id) ? `, in the fleet ${fleetOf(org, m.id)!.name}` : ""}
              {m.gone ? ", vault deleted" : ""}
            </span>
            <span className="space-member-actions">
              {manager && m.kind === "vault" && m.role !== "owner" && m.id !== org.me.id && (owner || m.role !== "admin") ? (
                <select
                  className="select select-small"
                  aria-label={`Role of ${m.label}`}
                  value={m.role}
                  disabled={!!busy || !!pending}
                  onChange={(e) => {
                    const next = e.target.value as OrgRole;
                    propose({ roles: [{ id: m.id, role: next }] }, `Make ${m.label} ${ORG_ROLE_LABELS[next].toLowerCase()}?`, `${m.label} is now ${ORG_ROLE_LABELS[next].toLowerCase()}.`);
                  }}
                >
                  {owner ? <option value="admin">Admin</option> : null}
                  <option value="member">Member</option>
                  <option value="reader">Read-only</option>
                </select>
              ) : null}
              {manager && m.role !== "owner" && m.id !== org.me.id && (owner || m.role !== "admin") ? (
                <button
                  type="button"
                  className="button button-small button-ghost"
                  disabled={!!busy || !!pending}
                  onClick={() => propose({ remove: [m.id] }, `Remove ${m.label}${m.kind === "vault" && org.members.some((a) => a.owner === m.id) ? " and their agents" : ""}?`, `${m.label} was removed.`, true)}
                >
                  Remove
                </button>
              ) : null}
              {!manager && m.kind === "agent" && m.owner === org.me.id && !fleetOf(org, m.id) ? (
                <button type="button" className="button button-small button-ghost" disabled={!!busy} onClick={() => void act("take-out", () => orgs.leaveOrg(api, org.id, m.id))}>
                  Take out
                </button>
              ) : null}
            </span>
          </li>
        ))}
      </ul>

      {pending ? (
        <div className="subpanel" data-testid="org-change-confirm">
          <p className="small">{pending.text}</p>
          <div className="row">
            <button
              type="button"
              className={`button button-small ${pending.danger ? "button-danger" : "button-primary"}`}
              disabled={!!busy}
              onClick={() =>
                void act("change", async () => {
                  const r = await orgs.change(api, org, pending.input);
                  setPending(null);
                  onMessage(r.rekeyed.length ? `${pending.done} ${list(r.rekeyed.map((n) => `"${n}"`))} ${r.rekeyed.length === 1 ? "has a new key" : "have new keys"}, with ${plural(r.memories, "memory", "memories")} encrypted again.` : pending.done);
                })
              }
            >
              {busy === "change" ? "Making new keys" : "Confirm"}
            </button>
            <button type="button" className="button button-small button-ghost" disabled={!!busy} onClick={() => setPending(null)}>
              Cancel
            </button>
          </div>
        </div>
      ) : null}

      {org.former.length ? (
        <p className="small faint" data-testid="org-former">
          No longer in it: {list(org.former.map((f) => f.label))}. They stay named in the read log.
        </p>
      ) : null}

      {adding === "person" ? (
        <form
          className="subpanel"
          aria-label="Invite a person"
          onSubmit={(e) => {
            e.preventDefault();
            void act("invite", async () => {
              await orgs.invitePerson(api, org, code, label, role);
              onMessage(`${label} was invited as ${ORG_ROLE_LABELS[role].toLowerCase()}. The keys their role opens are sealed to their vault and wait for their yes.`);
              setLabel("");
              setCode("");
              setAdding(null);
            });
          }}
        >
          <div className="grid grid-2">
            <div className="field">
              <label className="field-label" htmlFor={`org-inv-label-${org.id}`}>
                What the organisation calls them
              </label>
              <input id={`org-inv-label-${org.id}`} className="input" value={label} maxLength={80} onChange={(e) => setLabel(e.target.value)} required />
            </div>
            <div className="field">
              <label className="field-label" htmlFor={`org-inv-role-${org.id}`}>
                Role
              </label>
              <select id={`org-inv-role-${org.id}`} className="select" value={role} onChange={(e) => setRole(e.target.value as OrgRole)}>
                {owner ? <option value="admin">Admin: runs people, folders and rules</option> : null}
                <option value="member">Member: as each folder allows members</option>
                <option value="reader">Read-only: reads where a folder allows it</option>
              </select>
            </div>
          </div>
          <div className="field">
            <label className="field-label" htmlFor={`org-inv-code-${org.id}`}>
              Their vault code
            </label>
            <input id={`org-inv-code-${org.id}`} className="input input-mono" value={code} onChange={(e) => setCode(e.target.value)} placeholder="sigil_vault..." required />
          </div>
          {fingerprint ? (
            <p className="small muted">
              Compare this with them before you invite: <Fingerprint value={fingerprint} />
            </p>
          ) : null}
          <div className="row">
            <button type="submit" className="button button-small button-primary" disabled={!!busy || !label.trim() || !fingerprint}>
              {busy === "invite" ? "Sealing the keys" : `Invite ${label.trim() || "them"}`}
            </button>
            <button type="button" className="button button-small button-ghost" onClick={() => setAdding(null)}>
              Cancel
            </button>
          </div>
        </form>
      ) : null}

      {adding === "agent" ? (
        <form
          className="subpanel"
          aria-label="Add an agent"
          onSubmit={(e) => {
            e.preventDefault();
            const app = myAgents.find((a) => a.id === appId) ?? myAgents[0];
            if (!app) return;
            void act("agent", async () => {
              await orgs.addAgent(api, vault, org, app);
              onMessage(`${app.name} was added as an agent of yours. It opens the folders that allow agents and that you may read yourself.`);
              setAdding(null);
            });
          }}
        >
          {myAgents.length ? (
            <div className="field">
              <label className="field-label" htmlFor={`org-agent-${org.id}`}>
                One of your agents
              </label>
              <select id={`org-agent-${org.id}`} className="select" value={appId || myAgents[0].id} onChange={(e) => setAppId(e.target.value)}>
                {myAgents.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
            </div>
          ) : (
            <p className="small muted">You have no agent that is not in this organisation already. Agents are made under Agents.</p>
          )}
          <p className="small muted">The agent reads with its own app key. Each folder says whether agents read, write or stay out, a fleet can narrow that, and an agent never gets more than you have. Every read it makes is in the read log here and in your own.</p>
          <div className="row">
            <button type="submit" className="button button-small button-primary" disabled={!!busy || myAgents.length === 0}>
              {busy === "agent" ? "Sealing the keys" : "Add the agent"}
            </button>
            <button type="button" className="button button-small button-ghost" onClick={() => setAdding(null)}>
              Cancel
            </button>
          </div>
        </form>
      ) : null}

      {leaving ? (
        <div className="subpanel">
          <p className="small">
            {leaving === "delete"
              ? `Delete ${org.name} for everyone? Its folders, memories and read log are deleted on the node. Seals already made keep the fingerprints of its log lines. This cannot be undone.`
              : `Leave ${org.name}? The node stops serving you and your agents at once, and an owner or admin gives the folders you could read new keys.`}
          </p>
          <div className="row">
            <button type="button" className="button button-small button-danger" disabled={!!busy} onClick={() => void act("leave", () => (leaving === "delete" ? orgs.deleteOrg(api, org.id) : orgs.leaveOrg(api, org.id)))}>
              {leaving === "delete" ? "Delete the organisation" : "Leave"}
            </button>
            <button type="button" className="button button-small button-ghost" onClick={() => setLeaving(null)}>
              Stay
            </button>
          </div>
        </div>
      ) : null}

      {!adding && !pending && !leaving ? (
        <div className="row">
          {manager ? (
            <button type="button" className="button button-small" onClick={() => setAdding("person")}>
              <PlusIcon /> Invite a person
            </button>
          ) : null}
          <button type="button" className="button button-small" onClick={() => setAdding("agent")}>
            <AgentIcon /> Add an agent of yours
          </button>
          <button type="button" className="button button-small button-ghost" onClick={() => setLeaving(owner ? "delete" : "leave")}>
            {owner ? "Delete the organisation" : "Leave"}
          </button>
        </div>
      ) : null}
    </section>
  );
}

// ---------------------------------------------------------------- who read what

type Check = { state: "checking" } | orgs.OrgEntryCheck;

function ReadLog({ org, titles }: { org: orgs.OrgView; titles: Map<string, string> }) {
  const { api, logTick } = useVault();
  const [log, setLog] = useState<orgs.OrgLog | null>(null);
  const [member, setMember] = useState("");
  const [fleet, setFleet] = useState("");
  const [readsOnly, setReadsOnly] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [checks, setChecks] = useState<Record<string, Check>>({});
  const manager = orgs.manages(org);

  useEffect(() => {
    let alive = true;
    orgs
      .loadLog(api, org.id, { member: member || null, fleet: fleet || null, reads: readsOnly })
      .then((next) => alive && (setLog(next), setError(null)))
      .catch((err) => alive && setError(errorText(err)));
    return () => {
      alive = false;
    };
  }, [api, org.id, member, fleet, readsOnly, logTick, org.epoch]);

  const who = (id: string) => {
    const m = org.members.find((x) => x.id === id);
    if (m) return m.kind === "agent" ? `${m.label}, agent of ${org.members.find((x) => x.id === m.owner)?.label ?? "a member"}` : m.label;
    const f = org.former.find((x) => x.id === id);
    return f ? `${f.label} (no longer a member)` : "A former member";
  };
  const folderName = (id: string | null) => {
    const f = org.folders.find((x) => x.id === id);
    return f ? `"${f.name}"` : "a folder that is gone or closed to you";
  };
  const fleetName = (id: string | null) => {
    const f = org.fleets.find((x) => x.id === id);
    return f ? `"${f.name}"` : "that is gone";
  };
  /** Whom a budget or a pause is about. */
  const about = (e: orgs.OrgLogEntry): string => {
    const [kind, id] = (e.subject ?? "").split(":");
    if (kind === "agents") return "every agent without one of its own";
    return kind === "fleet" ? `the fleet ${fleetName(id)}` : who(id ?? "");
  };
  /** The other agent of a handoff: its subject is the task's id and that agent's. */
  const other = (e: orgs.OrgLogEntry) => who((e.subject ?? "").split(".")[1] ?? "");
  const what = (e: orgs.OrgLogEntry): string => {
    const f = folderName(e.folderId);
    const t = e.subject ? titles.get(e.subject) : undefined;
    switch (e.step) {
      case "index":
        return `listed the folder ${f} (${plural(e.count, "title")} served)`;
      case "read":
        return t ? `read "${t}" in ${f}` : `read a memory in ${f}`;
      case "rekey":
        return `fetched ${f} to give it a new key (${plural(e.count, "memory", "memories")} served)`;
      case "rekeyed":
        return `gave ${f} a new key; ${plural(e.count, "memory", "memories")} encrypted again`;
      case "wrote":
        return t ? `wrote "${t}" in ${f}` : `wrote ${plural(e.count, "memory", "memories")} in ${f}`;
      case "deleted":
        return `deleted ${plural(e.count, "memory", "memories")} in ${f}`;
      case "created":
        return "made the organisation";
      case "invited":
        return `added ${e.subject ? who(e.subject) : "a member"}`;
      case "joined":
        return "accepted the invitation";
      case "left":
        return e.subject && e.subject !== e.memberId ? `took ${who(e.subject)} out` : "left the organisation";
      case "removed":
        return `removed ${e.subject ? who(e.subject) : "a member"}`;
      case "role":
        return `changed the role of ${e.subject ? who(e.subject) : "a member"}`;
      case "folder":
        return `made the folder ${f}`;
      case "access":
        return `changed the rule of ${f}`;
      case "folder-deleted":
        return `deleted a folder with ${plural(e.count, "memory", "memories")}`;
      case "fleet":
        return `set up the fleet ${fleetName(e.fleetId)} with ${plural(e.count, "agent")}`;
      case "fleet-deleted":
        return "deleted a fleet";
      case "budget":
        return `set the budget of ${about(e)} to ${budgetWords(e.subject)}`;
      case "paused":
        return `paused ${about(e)}`;
      case "resumed":
        return `resumed ${about(e)}`;
      case "handoff":
        return `handed a task to ${other(e)}${e.count ? ` with ${plural(e.count, "memory", "memories")}` : ""}`;
      case "received":
        return `was given the task from ${other(e)}`;
      case "accepted":
        return `accepted the task from ${other(e)}`;
      case "declined":
        return `declined the task from ${other(e)}`;
      case "told":
        return `was told of ${plural(e.count, "change")}`;
      case "woken":
        return `was woken for ${plural(e.count, "change")} here`;
      case "refused": {
        const [by, why] = (e.subject ?? "").split(":");
        const where = e.folderId ? ` in ${f}` : "";
        if (why === "paused") return `was refused${where}: ${by === "fleet" ? "its fleet" : "the agent"} is paused`;
        return `was refused ${plural(e.count, why === "writes" ? "write" : "read")}${where}: over the budget of ${by === "fleet" ? "its fleet" : "the agent"} for the day`;
      }
      case "request":
        return "opened a request about a person's data";
      case "searched":
        return `searched ${f} for a data request (${plural(e.count, "memory", "memories")} served)`;
      case "exported":
        return `answered a request to see data: ${plural(e.count, "memory", "memories")} handed over, with a receipt`;
      case "erased":
        return `answered a request to delete data: ${plural(e.count, "memory", "memories")} deleted, with a receipt`;
      case "cleared":
        return `deleted ${plural(e.count, "handed-over task")} that named erased memories`;
      case "withdrawn":
        return "withdrew a data request";
      case "forgot":
        return "deleted the name kept with a data request";
      default:
        return "did something in the organisation";
    }
  };
  const filterable = manager ? [...org.members.map((m) => ({ id: m.id, label: who(m.id) })), ...org.former.map((f) => ({ id: f.id, label: `${f.label} (no longer a member)` }))] : org.members.filter((m) => m.id === org.me.id || m.owner === org.me.id).map((m) => ({ id: m.id, label: who(m.id) }));

  return (
    <section aria-label={`Read log of ${org.name}`} data-testid="org-log">
      <p className="small muted">
        {manager
          ? "Every time the node served a folder's titles or a memory of this organisation, to a person or to an agent, with who it was and when. Each hour the lines are sealed into one fingerprint with every other read on this node."
          : "What you and your agents read in this organisation. The owner and admins see these lines too, and everyone else's."}
      </p>
      <div className="row org-log-filters">
        <div className="field">
          <label className="field-label" htmlFor={`org-log-member-${org.id}`}>
            Show
          </label>
          <select id={`org-log-member-${org.id}`} className="select select-small" value={member} onChange={(e) => setMember(e.target.value)}>
            <option value="">{manager ? "Everyone" : "You and your agents"}</option>
            {filterable.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
          </select>
        </div>
        {org.fleets.length ? (
          <div className="field">
            <label className="field-label" htmlFor={`org-log-fleet-${org.id}`}>
              Fleet
            </label>
            <select id={`org-log-fleet-${org.id}`} className="select select-small" value={fleet} onChange={(e) => setFleet(e.target.value)}>
              <option value="">Any or none</option>
              {org.fleets.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.name}
                </option>
              ))}
            </select>
          </div>
        ) : null}
        <label className="check org-log-reads">
          <input type="checkbox" checked={readsOnly} onChange={(e) => setReadsOnly(e.target.checked)} /> Reads only
        </label>
      </div>
      {error ? <Notice kind="error">{error}</Notice> : null}
      {log && log.entries.length === 0 ? <p className="small faint">{readsOnly ? "Nothing was read yet." : "Nothing here yet."}</p> : null}
      <ul className="list org-log-list">
        {(log?.entries ?? []).map((e) => {
          const check = checks[e.id];
          const read = (ORG_READ_STEPS as readonly string[]).includes(e.step);
          return (
            <li key={e.id} className="list-row log-row" data-step={e.step} data-sealed={e.sealed ? "true" : "false"} data-testid="org-log-row">
              <div className="list-row-main">
                <p className="list-row-title org-log-line">
                  {e.actor === "agent" ? <AgentIcon /> : <PersonIcon />} {who(e.memberId)} {what(e)}
                </p>
                <p className="list-row-meta">
                  {formatDateTime(e.at)}
                  {read ? "" : e.step === "refused" ? ", nothing was served" : ", not a read"}
                </p>
                {check && !("state" in check) ? (
                  <p className="small org-log-check" data-testid="org-log-check">
                    {check.leafMatches && check.inSeal ? (
                      <>
                        <CheckIcon /> This line is in its hour&apos;s seal: its fingerprint, counted again in your browser, leads to the root <code>{shortHash(check.root ?? "")}</code>
                        {check.anchorTx ? (
                          <>
                            , anchored on chain in <code>{shortHash(check.anchorTx)}</code>
                          </>
                        ) : (
                          ", which this node keeps and has not anchored on chain yet"
                        )}
                        .
                      </>
                    ) : check.inSeal === null ? (
                      "Its hour is not sealed yet."
                    ) : (
                      "This line does not match the seal. The node's log was changed after it was sealed."
                    )}
                  </p>
                ) : null}
              </div>
              <div className="list-row-actions">
                <span className="badge">{e.sealed ? "Sealed" : "Waiting for seal"}</span>
                {e.sealed ? (
                  <button
                    type="button"
                    className="button button-small button-ghost"
                    disabled={!!check && "state" in check}
                    onClick={() => {
                      setChecks((c) => ({ ...c, [e.id]: { state: "checking" } }));
                      orgs
                        .checkEntry(api, org.id, e)
                        .then((r) => setChecks((c) => ({ ...c, [e.id]: r })))
                        .catch((err) => {
                          setError(errorText(err));
                          setChecks((c) => {
                            const { [e.id]: _gone, ...rest } = c;
                            return rest;
                          });
                        });
                    }}
                  >
                    <SealIcon /> {check && "state" in check ? "Checking" : "Verify"}
                  </button>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
      <p className="small faint">
        A line is written when the node serves ciphertext. It cannot see what a member does with a memory after opening it, and the names of memories here come from folders you opened in this session.
      </p>
    </section>
  );
}
