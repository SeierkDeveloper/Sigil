"use client";

// Requests to see or delete a person's data, for the owner and admins. The
// search runs in this browser, a person reads what was found and chooses, and
// one signed answer does the rest and comes back as a receipt.

import { useEffect, useState } from "react";
import Link from "next/link";
import type { OrgRequestKind } from "@sigil/core";
import { DownloadIcon, PersonIcon, PlusIcon, SearchIcon } from "@/components/icons";
import { formatDateTime, plural } from "@/lib/format";
import * as requests from "../requestOps";
import type * as orgs from "../orgOps";
import { errorText, useVault } from "../context";
import { download, Notice } from "../ui";
import { list, nameOf, useAct } from "./orgShared";

const KIND_TEXT: Record<OrgRequestKind, string> = { see: "To see their data", delete: "To have their data deleted" };

function saveReceipt(a: requests.OrgAnswer["receipt"]) {
  download(requests.receiptFileName(a), JSON.stringify(a, null, 2));
}

function NewRequest({ org, onDone }: { org: orgs.OrgView; onDone(opened: string | null): void }) {
  const { api } = useVault();
  const { busy, error, act } = useAct();
  const [kind, setKind] = useState<OrgRequestKind>("see");
  const [name, setName] = useState("");
  const [also, setAlso] = useState("");
  return (
    <form
      className="org-fleet-form"
      aria-label="New data request"
      onSubmit={(e) => {
        e.preventDefault();
        void act("open", async () => onDone(await requests.openRequest(api, org, kind, { name, also: also.split("\n") })), { reload: false });
      }}
    >
      {error ? <Notice kind="error">{error}</Notice> : null}
      <fieldset className="org-picks org-picks-row">
        <legend className="field-label">What the person asks for</legend>
        {(["see", "delete"] as const).map((k) => (
          <label key={k} className="checkbox">
            <input type="radio" name={`request-kind-${org.id}`} checked={kind === k} onChange={() => setKind(k)} /> {KIND_TEXT[k]}
          </label>
        ))}
      </fieldset>
      <div className="grid grid-2">
        <div className="field">
          <label className="field-label" htmlFor={`request-name-${org.id}`}>
            The person&apos;s name
          </label>
          <input id={`request-name-${org.id}`} className="input" value={name} maxLength={200} onChange={(e) => setName(e.target.value)} required />
        </div>
        <div className="field">
          <label className="field-label" htmlFor={`request-also-${org.id}`}>
            Other ways they are written, one per line
          </label>
          <textarea id={`request-also-${org.id}`} className="textarea" rows={3} value={also} onChange={(e) => setAlso(e.target.value)} placeholder="An email address, a phone number, a former name" />
        </div>
      </div>
      <p className="small muted">The name is sealed in your browser to the owner and admins. The node learns that there is a request and whether it is to see or to delete, not whom it is about.</p>
      <div className="row">
        <button type="submit" className="button button-small button-primary" disabled={!!busy || name.trim().length < 2}>
          {busy ? "Sealing the name" : "Open the request"}
        </button>
        <button type="button" className="button button-small button-ghost" onClick={() => onDone(null)}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function Coverage({ search }: { search: requests.OrgSearch }) {
  const done = search.folders.filter((f) => f.searched);
  const not = search.folders.filter((f) => !f.searched);
  const unopened = search.folders.filter((f) => f.unopened);
  return (
    <div className="org-coverage" data-testid="org-request-coverage">
      <p className="small">
        <strong>Searched:</strong> {done.length ? list(done.map((f) => `${f.name} (${plural(f.memories, "memory", "memories")})`)) : "no folder"}.
      </p>
      {not.length ? (
        <Notice kind="error">
          <span data-testid="org-request-uncovered">
            Not searched: {list(not.map((f) => f.name))}. {[...new Set(not.map((f) => f.why))].join(" ")} The receipt says so.
          </span>
        </Notice>
      ) : null}
      {unopened.length ? (
        <Notice kind="error">
          {list(unopened.map((f) => `${plural(f.unopened, "memory", "memories")} in ${f.name}`))} did not open in your browser and {unopened.reduce((n, f) => n + f.unopened, 0) === 1 ? "was" : "were"} not searched. The receipt says so.
        </Notice>
      ) : null}
      <p className="small faint">
        Also not searched, by anyone here: pictures, the vaults of members and agents themselves, team spaces, and what was read or copied before. Another spelling of the name is found only if you wrote it in the request.
      </p>
    </div>
  );
}

function Hit({ hit, chosen, onChoose }: { hit: requests.OrgSearchHit; chosen: boolean; onChoose(): void }) {
  const [open, setOpen] = useState(false);
  return (
    <li className="list-row org-hit" data-testid="org-request-hit" data-strength={hit.match.strength}>
      <div className="list-row-main">
        <label className="checkbox">
          <input type="checkbox" checked={chosen} onChange={onChoose} />
          <span className="list-row-title">{hit.memory.title}</span>
        </label>
        <p className="list-row-meta">
          {hit.folder}, {formatDateTime(hit.memory.editedAt)}. {hit.match.strength === "exact" ? `Names "${hit.match.term}"` : `Matches "${hit.match.term}" only in part: it may be someone else`}
        </p>
        {open ? (
          <>
            <p className="space-memory-body">{hit.memory.body || "No text."}</p>
            {hit.memory.image ? <p className="small faint">A picture is kept with it.</p> : null}
          </>
        ) : (
          <p className="small muted org-hit-excerpt">{hit.match.excerpt}</p>
        )}
      </div>
      <div className="list-row-actions">
        <button type="button" className="button button-small button-ghost" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? "Show less" : "Read it whole"}
        </button>
      </div>
    </li>
  );
}

function OpenRequest({ org, origin, request, onAnswered }: { org: orgs.OrgView; origin: string; request: requests.OrgRequestView; onAnswered(a: requests.OrgAnswer): void }) {
  const { api, vault } = useVault();
  const { busy, error, act } = useAct();
  const [progress, setProgress] = useState<string | null>(null);
  const [search, setSearch] = useState<requests.OrgSearch | null>(null);
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [read, setRead] = useState(false);
  const erase = request.kind === "delete";
  const choose = (next: Set<string>) => {
    setChosen(next);
    // What was confirmed was the choice as it stood.
    setRead(false);
  };
  const exact = search?.hits.filter((x) => x.match.strength === "exact") ?? [];

  const run = () =>
    act(
      "search",
      async () => {
        setSearch(null);
        choose(new Set());
        try {
          setSearch(await requests.searchPerson(api, org, request, (n, of) => setProgress(`${n} of ${plural(of, "folder")}`)));
        } finally {
          setProgress(null);
        }
      },
      { reload: false },
    );

  return (
    <div className="org-request-work">
      {error ? <Notice kind="error">{error}</Notice> : null}
      {!request.person ? <p className="small">The name was sealed to those who were owner or admin when this request was opened, and not to your vault. One of them answers it, or withdraw it and open a new one.</p> : null}
      {request.person ? (
        <div className="row">
          <button type="button" className={`button button-small ${search ? "" : "button-primary"}`} disabled={!!busy} onClick={() => void run()}>
            <SearchIcon /> {busy === "search" ? `Searching${progress ? `, ${progress}` : ""}` : search ? "Search again" : "Search the folders"}
          </button>
          <button type="button" className="button button-small button-ghost" disabled={!!busy} onClick={() => void act("withdraw", () => requests.withdrawRequest(api, org.id, request.id))}>
            Withdraw the request
          </button>
        </div>
      ) : (
        <button type="button" className="button button-small button-ghost" disabled={!!busy} onClick={() => void act("withdraw", () => requests.withdrawRequest(api, org.id, request.id))}>
          Withdraw the request
        </button>
      )}
      {!search && request.person ? <p className="small faint">Your browser fetches every folder it can open and looks for the name in it. Each folder fetched is a line in the read log.</p> : null}
      {search ? (
        <>
          <Coverage search={search} />
          <p className="small" data-testid="org-request-found">
            {search.hits.length ? `${plural(search.hits.length, "memory", "memories")} found, ${exact.length} of them with the whole name or another way it is written.` : "Nothing was found. You can still answer, and the receipt says that nothing was found."}
          </p>
          {search.hits.length ? (
            <>
              <div className="row">
                {exact.length ? (
                  <button type="button" className="button button-small button-ghost" onClick={() => choose(new Set([...chosen, ...exact.map((x) => x.memory.id)]))}>
                    Choose the {exact.length} that name them
                  </button>
                ) : null}
                {chosen.size ? (
                  <button type="button" className="button button-small button-ghost" onClick={() => choose(new Set())}>
                    Choose none
                  </button>
                ) : null}
              </div>
              <ul className="list">
                {search.hits.map((x) => (
                  <Hit
                    key={x.memory.id}
                    hit={x}
                    chosen={chosen.has(x.memory.id)}
                    onChoose={() => {
                      const next = new Set(chosen);
                      if (!next.delete(x.memory.id)) next.add(x.memory.id);
                      choose(next);
                    }}
                  />
                ))}
              </ul>
            </>
          ) : null}
          <div className="org-due subpanel" data-testid="org-request-confirm">
            <p className="small">
              {erase
                ? chosen.size
                  ? `${plural(chosen.size, "memory", "memories")} will be deleted for everyone in ${org.name}: from the database, from the node's nightly copies, and with them the sealed text of tasks that named them. All of them go or none does. This cannot be undone.`
                  : "Nothing is chosen, so nothing will be deleted. The receipt will say so."
                : chosen.size
                  ? `Your browser makes one file with ${plural(chosen.size, "memory", "memories")} for the person. Nothing is changed or deleted. If a memory is also about someone else, that goes along with it.`
                  : "Nothing is chosen, so the file for the person will say that nothing was handed over."}
            </p>
            <label className="checkbox">
              <input type="checkbox" checked={read} onChange={(e) => setRead(e.target.checked)} /> I looked through what was found, and this is my choice
            </label>
            <button
              type="button"
              className={`button button-small ${erase && chosen.size ? "button-danger" : "button-primary"}`}
              disabled={!!busy || !read}
              onClick={() => void act("answer", async () => onAnswered(await requests.answerRequest(api, vault, org, origin, request, search, chosen)))}
            >
              {busy === "answer" ? "Signing the answer" : erase && chosen.size ? `Delete ${plural(chosen.size, "memory", "memories")} and make the receipt` : erase ? "Make the receipt" : "Make the file and the receipt"}
            </button>
          </div>
        </>
      ) : null}
    </div>
  );
}

function Answered({ answer }: { answer: requests.OrgAnswer }) {
  const n = answer.receipt.body.chosen;
  const { file } = answer;
  return (
    <div className="org-due subpanel" data-testid="org-request-answered">
      <p className="small">
        {file
          ? `The file for the person is ready, with ${plural(n, "memory", "memories")}. It exists only in this browser: save it now, with the receipt, and hand over both.`
          : `${n ? `${plural(n, "memory", "memories")} deleted` : "Nothing was deleted"}${answer.tasks ? `, with the sealed text of ${plural(answer.tasks, "task")}` : ""}. Hand the receipt to the person.`}{" "}
        They check it without an account at <Link href="/verify#proof">Verify</Link>, once its hour is sealed.
      </p>
      <div className="row">
        {file ? (
          <button type="button" className="button button-small button-primary" onClick={() => download(file.name, file.html, "text/html")}>
            <DownloadIcon /> Save the file
          </button>
        ) : null}
        <button type="button" className={`button button-small ${file ? "" : "button-primary"}`} onClick={() => saveReceipt(answer.receipt)}>
          <DownloadIcon /> Save the receipt
        </button>
      </div>
    </div>
  );
}

function RequestCard({ org, origin, request }: { org: orgs.OrgView; origin: string; request: requests.OrgRequestView }) {
  const { api } = useVault();
  const { busy, error, act } = useAct();
  const [answer, setAnswer] = useState<requests.OrgAnswer | null>(null);
  const [forgetting, setForgetting] = useState(false);
  const open = request.state === "open";
  const receipt = request.receipt;
  return (
    <li className="org-folder" data-testid="org-request" data-state={request.state} data-kind={request.kind}>
      <div className="org-folder-head">
        <p className="org-folder-name">
          <PersonIcon /> {request.person?.name ?? (request.forgotten ? "Name deleted" : "Name not kept")}
        </p>
        <span className="badge">{open ? "Open" : request.state === "done" ? "Answered" : "Withdrawn"}</span>
      </div>
      <p className="small muted">
        {KIND_TEXT[request.kind]}. Opened by {nameOf(org, request.openedBy)}, {formatDateTime(request.openedAt)}.
        {request.person?.also.length ? ` Also written ${list(request.person.also)}.` : ""}
        {request.state === "done" ? ` ${plural(request.chosen ?? 0, "memory", "memories")} ${request.kind === "see" ? "handed over" : "deleted"}, ${formatDateTime(request.closedAt ?? request.openedAt)}.` : ""}
      </p>
      {error ? <Notice kind="error">{error}</Notice> : null}
      {answer ? <Answered answer={answer} /> : null}
      {open && !answer ? <OpenRequest org={org} origin={origin} request={request} onAnswered={setAnswer} /> : null}
      {receipt && !answer ? (
        <div className="row org-folder-actions">
          <button type="button" className="button button-small" onClick={() => saveReceipt(receipt)}>
            <DownloadIcon /> Save the receipt
          </button>
          {!forgetting ? (
            <button type="button" className="button button-small button-ghost" onClick={() => setForgetting(true)}>
              Delete the name
            </button>
          ) : null}
        </div>
      ) : null}
      {forgetting && !request.forgotten ? (
        <div className="org-fleet-form">
          <p className="small">Delete the name kept with this request? The receipt the person holds still checks, but nobody here can save it again.</p>
          <div className="row">
            <button type="button" className="button button-small button-danger" disabled={!!busy} onClick={() => void act("forget", () => requests.forgetRequest(api, org.id, request.id))}>
              Delete the name
            </button>
            <button type="button" className="button button-small button-ghost" onClick={() => setForgetting(false)}>
              Keep it
            </button>
          </div>
        </div>
      ) : null}
    </li>
  );
}

export function DataRequests({ org }: { org: orgs.OrgView }) {
  const { api, data } = useVault();
  const [state, setState] = useState<{ origin: string; requests: requests.OrgRequestView[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [making, setMaking] = useState(false);
  const [opened, setOpened] = useState<string | null>(null);
  const box = data.box;

  // The vault is loaded again after every step, and org with it, so the list follows.
  useEffect(() => {
    let alive = true;
    requests
      .loadRequests(api, box, org)
      .then((next) => alive && (setState(next), setError(null)))
      .catch((err) => alive && setError(errorText(err)));
    return () => {
      alive = false;
    };
  }, [api, box, org, opened]);

  return (
    <section className="org-fleets" aria-label={`Data requests of ${org.name}`}>
      <p className="small muted">
        When a person asks what {org.name} holds about them, or wants it deleted, answer from here. The node cannot look for anyone, so your browser searches the folders you open. You choose what is meant, one step does it, and a signed
        receipt says what was done and which folders it covers.
      </p>
      {error ? <Notice kind="error">{error}</Notice> : null}
      {state && state.requests.length === 0 && !making ? <p className="small faint">No requests yet.</p> : null}
      {making ? (
        <NewRequest
          org={org}
          onDone={(id) => {
            setMaking(false);
            if (id) setOpened(id);
          }}
        />
      ) : (
        <button type="button" className="button button-small" onClick={() => setMaking(true)}>
          <PlusIcon /> New request
        </button>
      )}
      {state?.requests.length ? (
        <ul className="org-folders">
          {state.requests.map((r) => (
            <RequestCard key={r.id} org={org} origin={state.origin} request={r} />
          ))}
        </ul>
      ) : null}
    </section>
  );
}
