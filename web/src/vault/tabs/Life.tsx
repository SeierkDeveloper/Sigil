"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { buildLifeMap, entityTimeline, isLocalModel, type Brief, type BriefItem, type LifeEntity, type LifeKind, type Meeting, type MemoryEntities } from "@sigil/core";
import { DeviceIcon } from "@/components/icons";
import { formatDate, formatDateTime, plural } from "@/lib/format";
import * as lifeOps from "../lifeMapOps";
import * as holderOps from "../holderOps";
import { errorText, useVault } from "../context";
import { Empty, Notice, PlateHead } from "../ui";

const SHOWN = 12;
const KIND_LABEL: Record<LifeKind, { one: string; many: string }> = {
  person: { one: "person", many: "people" },
  project: { one: "project", many: "projects" },
  place: { one: "place", many: "places" },
};

const monthLabel = (ym: string) => {
  const [y, m] = ym.split("-").map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString(undefined, { month: "long", year: "numeric" });
};

/** People, projects and places through time, and a brief before every meeting and decision. All of it worked out on this device. */
export function LifeTab() {
  const { data, vault } = useVault();
  const inputs = useMemo(() => lifeOps.lifeInputs(data), [data]);
  const [extra, setExtra] = useState<Map<string, MemoryEntities>>(() => new Map());
  const [extraTick, setExtraTick] = useState(0);
  useEffect(() => {
    let alive = true;
    void lifeOps.loadExtra(vault, inputs).then((x) => alive && (setExtra(x), setExtraTick((n) => n + 1)));
    return () => {
      alive = false;
    };
  }, [vault, inputs]);
  // Worked out again whenever the memories change: the map is always current.
  const map = useMemo(() => buildLifeMap(inputs, { extra }), [inputs, extra, extraTick]); // eslint-disable-line react-hooks/exhaustive-deps
  const [open, setOpen] = useState<LifeEntity | null>(null);

  return (
    <div className="life">
      <div className="panel-header">
        <h2 className="panel-title">Life</h2>
      </div>
      <p className="small muted screen-help">
        The people, projects and places in your memories, each with its own timeline, and a brief before every meeting and decision. Worked out on this device and
        kept current as your vault changes.
      </p>
      {data.opening ? (
        <Notice kind="info">Some memories are still opening on this device. The map grows as their full text comes in.</Notice>
      ) : null}

      <ComingUp />

      {open ? (
        <EntityView entity={open} map={map} onBack={() => setOpen(null)} onOpen={setOpen} />
      ) : inputs.length === 0 ? (
        <Empty title="No one here yet">Import mail, chats, notes or your calendar, and the people, projects and places in them show up here with their own timelines.</Empty>
      ) : (
        <>
          <Deeper inputs={inputs} extra={extra} onRead={() => setExtraTick((n) => n + 1)} />
          <EntityList number="02" kind="person" title="People" items={map.people} onOpen={setOpen} />
          <EntityList number="03" kind="project" title="Projects" items={map.projects} onOpen={setOpen} />
          <EntityList number="04" kind="place" title="Places" items={map.places} onOpen={setOpen} />
          <p className="small faint">
            Read from {plural(map.read, "memory", "memories")}. Protected folders, saved answers and briefs are left out. Something appears once it is in two memories
            or more.
          </p>
        </>
      )}
    </div>
  );
}

function EntityList({ number, kind, title, items, onOpen }: { number: string; kind: LifeKind; title: string; items: LifeEntity[]; onOpen(e: LifeEntity): void }) {
  const [all, setAll] = useState(false);
  const shown = all ? items : items.slice(0, SHOWN);
  return (
    <section className="subpanel plate" aria-labelledby={`life-${kind}`}>
      <PlateHead number={number} id={`life-${kind}`} title={title}>
        <span className="plate-state">{plural(items.length, KIND_LABEL[kind].one, KIND_LABEL[kind].many)}</span>
      </PlateHead>
      {items.length === 0 ? (
        <p className="small muted">None yet.</p>
      ) : (
        <ul className="life-list" data-testid={`life-${kind}`}>
          {shown.map((e) => (
            <li key={e.key}>
              <button type="button" className="life-row" onClick={() => onOpen(e)}>
                <span className="life-name">{e.name}</span>
                <span className="life-meta">
                  {plural(e.count, "memory", "memories")} · last {formatDate(e.last)}
                </span>
                {e.recent ? <span className="life-recent">{e.recent} lately</span> : null}
              </button>
            </li>
          ))}
        </ul>
      )}
      {items.length > SHOWN ? (
        <button type="button" className="button button-small button-ghost" onClick={() => setAll(!all)}>
          {all ? "Show fewer" : `Show all ${items.length}`}
        </button>
      ) : null}
    </section>
  );
}

function EntityView({ entity, map, onBack, onOpen }: { entity: LifeEntity; map: ReturnType<typeof buildLifeMap>; onBack(): void; onOpen(e: LifeEntity): void }) {
  const { data, openMemory } = useVault();
  const tl = useMemo(() => entityTimeline(entity, map, data.memories), [entity, map, data.memories]);
  const byId = useMemo(() => new Map(data.memories.map((m) => [m.id, m])), [data.memories]);
  const all = useMemo(() => [...map.people, ...map.projects, ...map.places], [map]);
  return (
    <section className="subpanel plate life-entity" aria-labelledby="life-entity">
      <PlateHead number="02" id="life-entity" title={entity.name} lead={`A ${KIND_LABEL[entity.kind].one} in ${plural(entity.count, "memory", "memories")}.`}>
        <button type="button" className="button button-small button-ghost" onClick={onBack}>
          All people, projects and places
        </button>
      </PlateHead>
      <p className="timeline-span">
        <span>First {formatDate(entity.first)}</span>
        <span>Last {formatDate(entity.last)}</span>
        <span>{entity.recent ? `${entity.recent} in the last 30 days` : "Nothing in the last 30 days"}</span>
      </p>
      {tl.around.length ? (
        <div className="field">
          <span className="field-label">Often with</span>
          <div className="chips">
            {tl.around.map((a) => (
              <button
                key={a.key}
                type="button"
                className="chip"
                onClick={() => {
                  const e = all.find((x) => x.key === a.key);
                  if (e) onOpen(e);
                }}
              >
                {a.name} <span className="faint">{a.shared}</span>
              </button>
            ))}
          </div>
        </div>
      ) : null}
      <ol className="life-months">
        {tl.months.map((month) => (
          <li key={month.month}>
            <h3 className="timeline-month-title">
              <span>{monthLabel(month.month)}</span> <span className="timeline-month-count">{plural(month.ids.length, "memory", "memories")}</span>
            </h3>
            <ul className="life-items">
              {month.ids.map((id) => {
                const m = byId.get(id);
                if (!m) return null;
                return (
                  <li key={id}>
                    <button type="button" className="life-item" onClick={() => openMemory(id)}>
                      <span className="life-item-title">{m.title}</span>
                      <span className="life-item-text">{m.body.replace(/\s+/g, " ").slice(0, 160)}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </li>
        ))}
      </ol>
    </section>
  );
}

/** The owner's own model reads what the rules cannot. Never the included answers: those are for questions. */
function Deeper({ inputs, extra, onRead }: { inputs: ReturnType<typeof lifeOps.lifeInputs>; extra: Map<string, MemoryEntities>; onRead(): void }) {
  const { api, vault, data } = useVault();
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<{ done: number; of: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);
  const left = useMemo(() => lifeOps.unread(inputs, extra).length, [inputs, extra, progress]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!data.model) return null;
  const local = isLocalModel(data.model);
  const run = async () => {
    setBusy(true);
    setError(null);
    abort.current = new AbortController();
    try {
      const caller = holderOps.answerCaller(data, api);
      if (!caller) throw new Error("Add a model under AI self first.");
      await lifeOps.readDeeper(vault, inputs, extra, caller, { signal: abort.current.signal, onProgress: (done, of) => (setProgress({ done, of }), onRead()) });
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="life-deeper">
      {error ? <Notice kind="error">{error}</Notice> : null}
      <p className="device-line">
        <DeviceIcon />
        <span>
          {left === 0
            ? `Your ${local ? "model on this machine" : "model"} has read every memory here.`
            : `Your ${local ? "model on this machine" : "model"} can read ${plural(Math.min(left, 400), "more memory", "more memories")} for names the rules miss.${local ? " Nothing leaves this computer." : " Billed to your key."}`}
          {busy && progress ? ` Reading ${progress.done} of ${progress.of}.` : ""}
        </span>
        {left > 0 ? (
          busy ? (
            <button type="button" className="button button-small button-ghost" onClick={() => abort.current?.abort()}>
              Stop
            </button>
          ) : (
            <button type="button" className="button button-small" onClick={() => void run()}>
              Read deeper
            </button>
          )
        ) : null}
      </p>
    </div>
  );
}

// ---------------------------------------------------------------- briefs

function ComingUp() {
  const { data } = useVault();
  const meetings = useMemo(() => lifeOps.comingUp(data), [data]);
  const [topic, setTopic] = useState("");
  const [decision, setDecision] = useState<string | null>(null);
  return (
    <section className="subpanel plate" aria-labelledby="life-briefs">
      <PlateHead number="01" id="life-briefs" title="Coming up" lead="A brief before every meeting and decision: what was promised, what changed, and what is still open.">
        <span className="plate-state">{meetings.length ? plural(meetings.length, "meeting") : "No meetings this week"}</span>
      </PlateHead>
      {meetings.length ? (
        <ul className="life-meetings" data-testid="meetings">
          {meetings.map((m) => (
            <MeetingRow key={m.id} meeting={m} />
          ))}
        </ul>
      ) : (
        <p className="small muted">Meetings in the next seven days show up here from your calendar (Sync, Google Calendar, or an import), each with a brief.</p>
      )}
      <form
        className="life-decision"
        onSubmit={(e) => {
          e.preventDefault();
          if (topic.trim()) setDecision(topic.trim());
        }}
      >
        <label className="field-label" htmlFor="life-decision">
          A decision you are weighing
        </label>
        <div className="row">
          <input
            id="life-decision"
            className="input"
            value={topic}
            onChange={(e) => setTopic(e.target.value)}
            placeholder="Should we move the Atlas launch to January?"
            maxLength={400}
          />
          <button type="submit" className="button" disabled={!topic.trim()}>
            Brief me
          </button>
        </div>
      </form>
      {decision ? <BriefPanel key={decision} input={{ kind: "decision", topic: decision }} /> : null}
    </section>
  );
}

function MeetingRow({ meeting }: { meeting: Meeting }) {
  const [open, setOpen] = useState(false);
  return (
    <li className="life-meeting">
      <div className="life-meeting-head">
        <span className="life-meeting-when">{formatDateTime(meeting.start)}</span>
        <span className="life-meeting-title">{meeting.title}</span>
        {meeting.guests.length ? <span className="life-meeting-guests">with {meeting.guests.slice(0, 4).join(", ")}{meeting.guests.length > 4 ? ` and ${meeting.guests.length - 4} more` : ""}</span> : null}
        {meeting.place ? <span className="life-meeting-place">{meeting.place}</span> : null}
        <button type="button" className="button button-small" onClick={() => setOpen(!open)} aria-expanded={open}>
          {open ? "Hide brief" : "Brief me"}
        </button>
      </div>
      {open ? <BriefPanel input={{ kind: "meeting", meeting }} /> : null}
    </li>
  );
}

function BriefPanel({ input }: { input: { kind: "meeting"; meeting: Meeting } | { kind: "decision"; topic: string } }) {
  const { api, vault, data, semantic, update, openMemory } = useVault();
  const [brief, setBrief] = useState<Brief | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [kept, setKept] = useState(false);
  const model = holderOps.answerCaller(data, api);
  const local = isLocalModel(data.model);

  useEffect(() => {
    let alive = true;
    lifeOps
      .briefFor(data, input, model, { embedQuery: semantic.embedQuery, vectors: semantic.vectors })
      .catch(() => lifeOps.briefFor(data, input, null, { vectors: semantic.vectors }))
      .then((b) => alive && setBrief(b))
      .catch((err) => alive && setError(errorText(err)))
      .finally(() => alive && setBusy(false));
    return () => {
      alive = false;
    };
    // Written once per opening; the data changing underneath does not rewrite it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const keep = async () => {
    if (!brief) return;
    try {
      const r = await lifeOps.saveBrief(api, vault, data, brief);
      update((d) => ({ ...d, folders: r.created ? [...d.folders, r.folder] : d.folders, memories: [r.memory, ...d.memories] }));
      setKept(true);
    } catch (err) {
      setError(errorText(err));
    }
  };

  if (busy) return <p className="small muted life-brief" role="status">Writing the brief from your memories...</p>;
  if (error) return <Notice kind="error">{error}</Notice>;
  if (!brief) return null;
  const empty = !brief.promised.length && !brief.changed.length && !brief.open.length;
  const num = new Map(brief.sources.map((s, i) => [s.id, i + 1]));
  const part = (label: string, items: BriefItem[]) =>
    items.length ? (
      <div className="life-brief-part">
        <h4 className="life-brief-label">{label}</h4>
        <ul>
          {items.map((it, i) => (
            <li key={i}>
              {it.text}{" "}
              {it.ids.map((id) => (
                <button key={id} type="button" className="cite" onClick={() => openMemory(id)} title={brief.sources.find((s) => s.id === id)?.title}>
                  [{num.get(id)}]
                </button>
              ))}
            </li>
          ))}
        </ul>
      </div>
    ) : null;
  return (
    <div className="life-brief" data-testid="brief">
      {empty ? (
        <p className="small muted">Your vault has nothing on this yet.</p>
      ) : (
        <>
          {part("Promised", brief.promised)}
          {part(brief.since ? `Changed since ${formatDate(brief.since)}` : "Changed lately", brief.changed)}
          {part("Still open", brief.open)}
        </>
      )}
      <p className="small faint">
        {brief.usedModel
          ? local
            ? "Written by the model on this machine. Nothing left it."
            : `Written by ${brief.model ?? "your model"} from ${plural(brief.sources.length, "memory", "memories")}. Every line links to the memories it came from.`
          : `The sentences from ${plural(brief.sources.length, "memory", "memories")} that promise, ask or changed. Add a model under AI self for a written brief.`}
      </p>
      {!empty ? (
        <button type="button" className="button button-small" onClick={() => void keep()} disabled={kept}>
          {kept ? "Kept in Briefs" : "Keep in Briefs"}
        </button>
      ) : null}
    </div>
  );
}
