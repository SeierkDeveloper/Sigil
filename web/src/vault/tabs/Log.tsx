"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { aiSiteName, CHAIN_STOP_TEXT, isAiSite, parseLiveStep, WAKE_DROP_TEXT, type AiSite, type LiveStep } from "@sigil/core";
import { SealIcon } from "@/components/icons";
import { formatDateTime, formatSealPeriod, formatTime, plural, shortHash } from "@/lib/format";
import * as ops from "../ops";
import * as holderOps from "../holderOps";
import { openAskNote } from "../selfOps";
import { openLegacyAskNote } from "../legacyOps";
import { parseCapsuleStep } from "../capsuleOps";
import { parseInstructionStep } from "../instructionOps";
import { errorText, useVault } from "../context";
import { Empty, Notice, Spinner } from "../ui";

type Verify = { state: "checking" } | ops.VerifyResult;

/** Live memory: being told of changes, being woken, and why a chain or a wake did not go on. */
function liveWords(s: LiveStep | null, count: number): string {
  if (!s) return "A step of live memory";
  switch (s.step) {
    case "told":
      return `Was told of ${plural(count, "change")}, without what they say`;
    case "woke":
      return s.depth > 1 ? `Was woken by the work of another agent, for ${plural(count, "change")} (wake ${s.depth} in a row)` : `Was woken, for ${plural(count, "change")}`;
    case "done":
      return "Finished the work it was woken for";
    case "failed":
      return "The work it was woken for failed";
    case "held":
      return "A wake waits until 00:00 UTC: the rule reached its daily ceiling";
    case "stopped":
      return `A chain was stopped here: ${CHAIN_STOP_TEXT[s.why]}`;
    case "dropped":
      return `A wake was let go: ${WAKE_DROP_TEXT[s.why]}`;
    case "paused":
      return "You paused it: its key opens nothing and its connections were closed";
    case "resumed":
      return "You resumed it";
  }
}

const RECOVERY_STEPS: Record<string, string> = {
  dealt: "You dealt the pieces of your recovery secret to the people you trust",
  "dealt-again": "You dealt the pieces again with a new recovery secret; the pieces from before fit nothing",
  ended: "You ended recovery through people; every piece was deleted",
  removed: "A person was taken out of your recovery and holds a piece of nothing",
  asked: "A device asked to recover your vault, and a first trusted person answered",
  yes: "A trusted person sent their piece, sealed to the device that asked",
  cancelled: "You closed a recovery request; what had come back for it was deleted",
  withdrawn: "The device that asked took its recovery request back",
  opened: "Your vault was opened with the rebuilt recovery secret",
  named: "Someone named you as a trusted person and dealt you a piece of their recovery",
  released: "A piece you held for someone's recovery was taken back",
  gave: "You sent your piece of someone's recovery, sealed to their new device",
};

const CAPSULE_STEPS: Record<string, string> = {
  sealed: "You sealed a time capsule",
  "thrown-away": "You threw a time capsule away; everything sealed for it was deleted",
  "date-came": "The day of a time capsule came: it can be opened now",
  "legacy-released": "Your legacy plan was released: a time capsule that waited for it can be opened now",
  "confirmed-enough": "Enough people confirmed the event: the time capsule can be opened now",
  confirmed: "A person you asked confirmed the event of a time capsule",
  opened: "A time capsule you sealed was opened by a person it was for",
};

const INSTRUCTION_STEPS: Record<string, string> = {
  written: "You signed your last instructions",
  changed: "You changed your last instructions and signed them again",
  revoked: "You took your last instructions back; the signed set and every hand-over were deleted",
  cleared: "You cleared your last instructions after they were carried out",
  "carried-out": "Your legacy plan was released: your last instructions were carried out",
  refused: "Your legacy plan was released, but your last instructions were not carried out: the set on the node did not carry your vault's signature",
  kept: "Your last instructions: what you chose to keep was left as it is",
  opened: "A person opened what your last instructions passed on to them",
  read: "A person read a folder your last instructions passed on to them",
};

const LEGACY_STEPS: Record<string, string> = {
  made: "You made a legacy plan",
  changed: "You sealed your legacy plan again, with a new legacy key",
  cancelled: "You cancelled your legacy plan",
  "invite-answered": "A person you invited answered with their vault",
  "check-in": "You checked in",
  "warning-first": "Your legacy plan reached its first warning",
  "warning-last": "Your legacy plan reached its last warning",
  "release-open": "Your legacy plan's period ended: trusted people may ask for a release",
  request: "A trusted person asked for a release",
  "share-passed": "A trusted person passed their share to another",
  released: "Your legacy plan was released",
  opened: "A trusted person combined the shares and opened their bundle",
  read: "A trusted person read the folders you left them",
};

/** Where the immune system caught something, as the log names it. */
const IMMUNE_WHERE: Record<string, string> = {
  quarantine: "and held them for your review",
  self: "and kept them from your AI self",
  link: "and kept them from an ask link",
  public: "and kept them from your public AI self",
  session: "and kept them from a session",
  meet: "and kept them from a meet",
  legacy: "and kept them from legacy mode",
  connector: "and kept them from a connected app",
  proposal: "in a suggestion to your inbox",
};

/** The AI site a read was for, when the browser extension named one. */
function siteOfNote(note: string | undefined): AiSite | null {
  const site = note?.startsWith("site:") ? note.slice(5) : null;
  return isAiSite(site) ? site : null;
}

export function LogTab() {
  const { api, data, goTo, logTick } = useVault();
  const [log, setLog] = useState<ops.LogData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [app, setApp] = useState("all");
  const [checks, setChecks] = useState<Record<string, Verify>>({});
  const [copied, setCopied] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [shown, setShown] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      setLog(await ops.loadLog(api));
      setError(null);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setRefreshing(false);
    }
  }, [api]);

  // New lines (an agent reading, an app searching) arrive by themselves while the vault is open.
  const seenTick = useRef(logTick);
  useEffect(() => {
    if (logTick === seenTick.current) return;
    seenTick.current = logTick;
    ops
      .loadLog(api)
      .then((l) => setLog(l))
      .catch(() => undefined);
  }, [api, logTick]);

  useEffect(() => {
    let alive = true;
    ops
      .loadLog(api)
      .then((l) => alive && setLog(l))
      .catch((err) => alive && setError(errorText(err)));
    return () => {
      alive = false;
    };
  }, [api]);

  const appName = useMemo(
    () =>
      new Map([
        ...data.apps.map((a) => [a.id, a.name] as const),
        ...data.shares.outgoing.map((s) => [s.id, s.label] as const),
        ...data.askLinks.map((l) => [l.id, `Ask link "${l.label}"`] as const),
        ...(data.publicSelf ? [[data.publicSelf.id, `Your public AI self @${data.publicSelf.handle}`] as const] : []),
        ...data.meets.map((m) => [m.id, `Your AI self with ${m.record?.label ?? m.peerName}`] as const),
        ["self", "Your AI self"] as const,
        ["vault", "Your vault"] as const,
        ...data.agreements.map((a) => [a.id, `The agreement "${a.doc?.title ?? "untitled"}"`] as const),
        ...data.packs.map((p) => [p.id, `Your pack "${p.title}"`] as const),
        ...data.follows.map((f) => [f.id, `The pack "${f.title}"`] as const),
        ...(data.emergency.card ? [[data.emergency.card.id, "Your emergency card"] as const] : []),
        ...data.captureKeys.map((k) => [k.id, `Capture key "${k.name}"`] as const),
      ]),
    [data.apps, data.shares.outgoing, data.askLinks, data.publicSelf, data.meets, data.agreements, data.packs, data.follows, data.emergency.card, data.captureKeys],
  );
  const people = useMemo(() => new Map((data.legacy.record?.people ?? []).map((p) => [p.id, p.label] as const)), [data.legacy.record]);
  const capsulePeople = useMemo(
    () =>
      new Map(
        data.capsules.mine.flatMap((c) => [
          ...(c.record?.recipients ?? []).map((p) => [p.id, p.self ? "You" : p.label] as const),
          ...(c.record?.confirmers ?? []).map((p) => [p.id, p.label] as const),
        ]),
      ),
    [data.capsules.mine],
  );
  const instructionRecord = data.instructions.mine?.record ?? null;
  const instructionPeople = useMemo(() => new Map((instructionRecord?.heirs ?? []).map((p) => [p.id, p.label] as const)), [instructionRecord]);
  const instructionNames = useMemo(() => new Map((instructionRecord?.rules ?? []).map((r) => [r.id, r] as const)), [instructionRecord]);
  const capsuleTitle = useMemo(() => new Map(data.capsules.mine.flatMap((c) => (c.record ? [[c.id, c.record.title] as const] : []))), [data.capsules.mine]);
  const whoDid = (e: ops.LogEntryView) => {
    if (e.kind === "legacy" && e.memoryId?.startsWith("capsule-")) return capsulePeople.get(e.appId) ?? "Time capsules";
    if (e.kind === "legacy" && e.memoryId?.startsWith("instructions-")) return e.appId === "instructions" ? "You" : (instructionPeople.get(e.appId) ?? (e.appId === data.instructions.mine?.id ? "The node" : "Last instructions"));
    if (e.kind === "legacy" && e.memoryId?.startsWith("recovery-")) return "Recovery through people";
    if (e.kind === "legacy") return e.appId === "legacy" || e.appId === data.legacy.plan?.id ? "Your legacy plan" : (people.get(e.appId) ?? "A trusted person from an earlier plan");
    if (e.kind === "device") return "Your devices";
    if (e.kind === "emergency") return appName.get(e.appId) ?? "An earlier emergency card";
    if (e.kind === "agreement") return appName.get(e.appId) ?? "An agreement you removed";
    if (e.kind === "pack") return appName.get(e.appId) ?? "A pack";
    if (e.kind === "capture") return appName.get(e.appId) ?? "A capture key";
    if (e.kind === "node") return e.appId === "vault" ? "Your vault" : `The node ${e.appId}`;
    if (e.kind === "backup") return e.appId === "vault" ? "Your vault, on a device" : (appName.get(e.appId) ?? "A connector");
    if (e.kind === "meet" && e.memoryId?.startsWith("intro-")) return "Your self's introductions";
    return (
      appName.get(e.appId) ??
      (e.kind === "shared" ? "A vault you no longer share with" : e.kind === "ask" ? "A deleted ask link" : e.kind === "public" ? "A public AI self you deleted" : e.kind === "meet" ? "A conversation you removed" : "Removed app")
    );
  };
  const spaceName = (ref: string | null) => {
    const id = ref?.replace(/^[a-z]+-/, "");
    return data.spaces.find((x) => x.id === id)?.name ?? "a team space";
  };
  const title = useMemo(() => new Map(data.memories.map((m) => [m.id, m.title])), [data.memories]);

  if (!log && error) return <Notice kind="error">The read log could not be loaded: {error}</Notice>;
  if (!log) return <Spinner label="Loading the read log" />;

  // Presence is counted under Proof; listing one line per hour here would bury everything else.
  const shownEntries = log.entries.filter((e) => e.kind !== "presence");
  const entries = app === "all" ? shownEntries : shownEntries.filter((e) => e.appId === app);
  const appsInLog = [...new Set(shownEntries.map((e) => e.appId))];

  const describe = (e: ops.LogEntryView) => {
    const step = e.memoryId ?? "";
    if (e.kind === "legacy" && step.startsWith("recovery-")) {
      const text = RECOVERY_STEPS[step.slice(9)] ?? "A step of recovery through people";
      return step === "recovery-yes" && e.count ? `${text} (${e.count} so far)` : text;
    }
    if (e.kind === "legacy" && step.startsWith("capsule-")) {
      const c = parseCapsuleStep(step);
      const title = c ? capsuleTitle.get(c.capsuleId) : undefined;
      const mine = capsulePeople.get(e.appId) === "You";
      const text = c?.step === "opened" && mine ? "You opened a time capsule you sealed for yourself" : ((c && CAPSULE_STEPS[c.step]) ?? "A step of a time capsule");
      return `${text}${c?.step === "confirmed" && e.count ? ` (${e.count} so far)` : ""}${title ? `: "${title}"` : ""}`;
    }
    if (e.kind === "legacy" && step.startsWith("instructions-")) {
      const i = parseInstructionStep(step);
      if (!i) return "A step of your last instructions";
      const about = i.ref ? instructionNames.get(i.ref) : undefined;
      const what = about ? `${about.kind === "folder" ? "the folder" : "the memory"} "${about.name}"` : "a folder or memory";
      if (i.step === "deleted") return about?.kind === "memory" ? `Your last instructions: ${what} was deleted` : `Your last instructions: ${what} was deleted with ${plural(e.count, "memory", "memories")}, and every copy of its key the node held`;
      if (i.step === "emptied") return `Your last instructions: ${plural(e.count, "memory", "memories")} in ${what} ${e.count === 1 ? "was" : "were"} deleted; the folder stays`;
      if (i.step === "passed") return `Your last instructions: a hand-over was released to ${(i.ref && instructionPeople.get(i.ref)) ?? "a person you named"}`;
      if (i.step === "read") return `${INSTRUCTION_STEPS.read} (${plural(e.count, "memory", "memories")})`;
      if (i.step === "written" || i.step === "changed" || i.step === "carried-out") return `${INSTRUCTION_STEPS[i.step]} (${plural(e.count, "decision")})`;
      return INSTRUCTION_STEPS[i.step] ?? "A step of your last instructions";
    }
    if (e.kind === "legacy") {
      if (step.startsWith("ask-")) return `Your AI self answered a question in legacy mode${e.count ? `, from ${plural(e.count, "memory", "memories")}` : ""}`;
      return LEGACY_STEPS[step] ?? "A step of your legacy plan";
    }
    if (e.kind === "device") {
      if (step.startsWith("added-")) return "A device was added by code and received your vault, sealed to its own key";
      if (step.startsWith("signed-in-")) return "A device you added opened your vault for the first time";
      if (step.startsWith("revoked-")) return "A device was revoked: its key slot and sessions were removed";
      if (step.startsWith("direct-on-")) return "A device turned direct sync on: it may now exchange changes with your other devices";
      if (step.startsWith("direct-off-")) return "A device was removed from direct sync";
      return "A device step";
    }
    if (e.kind === "remember") {
      const t = e.memoryId ? title.get(e.memoryId) : undefined;
      return t ? `Remembered "${t}"` : "Remembered a memory that has since been changed or deleted";
    }
    if (e.kind === "forget") return "Forgot a memory, for good";
    if (e.kind === "handoff" && step.startsWith("live-")) return liveWords(parseLiveStep(step), e.count);
    if (e.kind === "handoff") return step.startsWith("left-") ? "Left a handoff note" : "Picked up a handoff note";
    if (e.kind === "space" && step.startsWith("org-")) {
      // What one of your agents did in an organisation. The organisation's own read log holds the same step.
      const m = /^org-([a-z-]+?)-([A-Za-z0-9_-]{8,64})$/.exec(step);
      const org = m ? data.orgs.find((o) => o.id === m[2])?.name : undefined;
      const name = org ? `the organisation ${org}` : "an organisation";
      if (m?.[1] === "index") return `Listed a folder of ${name} (${plural(e.count, "title")})`;
      if (m?.[1] === "read") return `Read a memory of ${name}`;
      if (m?.[1] === "wrote") return `Wrote ${plural(e.count, "memory", "memories")} to ${name}`;
      if (m?.[1] === "deleted") return `Deleted ${plural(e.count, "memory", "memories")} from ${name}`;
      if (m?.[1] === "joined") return `Was added to ${name} as an agent`;
      if (m?.[1] === "handoff") return `Handed a task to another agent of ${name}${e.count ? `, with ${plural(e.count, "memory", "memories")}` : ""}`;
      if (m?.[1] === "received") return `Was given a task in ${name}`;
      if (m?.[1] === "accepted" || m?.[1] === "declined") return `${m[1] === "accepted" ? "Accepted" : "Declined"} a task in ${name}`;
      if (m?.[1] === "refused") return `Was refused by ${name}: over a budget, or paused`;
      return `Used ${name}`;
    }
    if (e.kind === "space") {
      const name = spaceName(step);
      if (step.startsWith("read-")) return `Read the space ${name} (${plural(e.count, "memory", "memories")})`;
      if (step.startsWith("wrote-")) return `Wrote ${plural(e.count, "memory", "memories")} to the space ${name}`;
      if (step.startsWith("forgot-")) return `Deleted ${plural(e.count, "memory", "memories")} from the space ${name}`;
      if (step.startsWith("joined-")) return `Joined the space ${name}`;
      if (step.startsWith("removed-")) return `Was removed from the space ${name}`;
      if (step.startsWith("left-")) return `Left the space ${name}; what was written there stays`;
      if (step.startsWith("heir-")) return `Became a member of ${name} as an heir, when a member's legacy plan released`;
      return `Used the space ${name}`;
    }
    if (e.kind === "protected") {
      const t = e.memoryId ? title.get(e.memoryId) : undefined;
      if (!e.memoryId) return `Looked through a protected folder (${plural(e.count, "memory", "memories")}), after your yes`;
      return t ? `Read "${t}" in a protected folder, after your yes` : "Read a memory in a protected folder, after your yes";
    }
    if (e.kind === "approval") return step.startsWith("approved-") ? "You allowed one read of a protected folder" : "You said no to reading a protected folder";
    if (e.kind === "public") return `Your public AI self answered a visitor${e.count ? `, from ${plural(e.count, "public note")}` : ""}`;
    if (e.kind === "meet" && step.startsWith("intro-")) {
      if (step === "intro-on") return "You turned introductions on: your card can be compared, blinded";
      if (step === "intro-off") return "You turned introductions off: nothing open with your card is kept";
      if (step === "intro-card") return "You changed your introduction card; earlier comparisons were dropped";
      if (step === "intro-asked") return "Your self asked one vault in the pool to compare cards, blinded and without your name";
      if (step === "intro-answered") return "Your self answered a comparison, blinded; it was not told who asked, and nothing that names you was sent";
      if (step === "intro-compared") return "Your self counted a comparison on this device; the fit stays here";
      if (step === "intro-dismissed") return "You put a suggestion aside; the other side is never told";
      if (step === "intro-sent") return "An introduction was sent with a yes";
      if (step === "intro-declined") return "You said no to an introduction; the one who asked is not told";
      if (step === "intro-withdrawn") return "An introduction was taken back before it was answered";
      if (step === "intro-connected") return "Both said yes: the two vaults were introduced";
      if (step === "intro-room") return "An encrypted room was opened for an introduction";
      if (step === "intro-closed") return "An introduction you sent did not go ahead";
      if (step === "intro-expired") return "An introduction to you ran out without an answer";
      return "A step of an introduction";
    }
    if (e.kind === "meet" && step.startsWith("room-")) {
      if (step === "room-opened") return "You opened an encrypted room";
      if (step === "room-invited") return "A vault was invited to an encrypted room";
      if (step === "room-accepted") return "An invite to a room was accepted: the vault that invited lets them in";
      if (step === "room-declined") return "An invite to a room was declined";
      if (step === "room-withdrawn") return "An invite to a room was taken back";
      if (step === "room-joined") return `${e.count > 1 ? `${e.count} vaults` : "A vault"} joined a room: its key was changed, so nothing from before is theirs to read`;
      if (step === "room-left") return "A member left a room: its key changes before the next message";
      if (step === "room-removed") return "The host removed a member from a room and its key was changed";
      if (step === "room-rotated") return "A room's key was changed after a member left";
      if (step === "room-said") return "A message was written in a room, encrypted between the members";
      if (step === "room-closed") return "A room was closed by its host; every member keeps what they could read";
      if (step === "room-kept") return "You kept a room's transcript as a memory in your vault";
      return "A step of an encrypted room";
    }
    if (e.kind === "meet" && step.startsWith("match-")) {
      if (step === "match-invited") return "A private match was started; both lists stay blinded";
      if (step === "match-answered") return "The other side said yes and sent its blinded list";
      if (step === "match-done") return "The match finished: each side sees only what both hold";
      if (step === "match-declined") return "The match was declined";
      if (step === "match-stopped") return "The match was stopped";
      return "A step of a private match";
    }
    if (e.kind === "meet") {
      if (step === "invited") return "An invite for two AI selves to talk";
      if (step === "accepted") return "The invite was accepted: the AI selves may talk";
      if (step === "declined") return "The invite was declined";
      if (step === "stopped") return "The conversation was stopped";
      if (step === "done") return `The conversation ended after ${plural(e.count, "turn")}`;
      if (step.startsWith("turn-")) return `Turn ${step.slice(5)} of the conversation, encrypted between the two vaults`;
      if (step.startsWith("used-")) return `Your AI self used ${plural(e.count, "memory", "memories")} for turn ${step.slice(5)}`;
      return "A step of a conversation between AI selves";
    }
    if (e.kind === "identity") {
      if (step === "key-made") return "Your AI self's key was made on your device";
      if (step === "statement-signed") return "A new identity statement was signed by your vault and the self's key";
      if (step === "statement-withdrawn") return "The identity statement was withdrawn";
      if (step === "rules-saved") return "The self wallet's rules were saved, encrypted";
      return "A step of your AI self's identity";
    }
    if (e.kind === "work") {
      const what = (k: string) => (k === "plan" ? "a plan" : k === "answer" ? "an answer" : "a reply");
      if (step.startsWith("drafted-")) return `Your AI self drafted ${what(step.slice(8))}, waiting for you`;
      if (step.startsWith("approved-")) return `You approved ${what(step.slice(9))}`;
      if (step.startsWith("discarded-")) return `You discarded ${what(step.slice(10))}`;
      if (step.startsWith("act-")) {
        const [, area, state] = step.split("-");
        const where = area === "calendar" ? "an invite" : area === "negotiation" ? "a negotiation" : "mail";
        if (state === "allowed") return `Your AI self took a step with ${where} on its own, within your limits`;
        if (state === "waiting") return `A step with ${where} waits for you in Work`;
        if (state === "refused") return `A step with ${where} was refused by your never-touch list`;
        if (state === "approved") return `You approved a step with ${where}`;
        if (state === "declined") return `You declined a step with ${where}`;
        if (state === "done") return `A step with ${where} was carried out; its receipt is sealed`;
        return `A step of your AI self with ${where}`;
      }
      if (step === "learned") return "Your edit became a note under How I write";
      if (step === "lesson-edited") return "You changed a note under How I write";
      if (step === "lesson-deleted") return "You deleted a note under How I write";
      return "A step of your AI self's work";
    }
    if (e.kind === "disclose") {
      if (step.startsWith("asked-")) return "Asked you a question, to be answered with a proof under Proof";
      if (step.startsWith("answered-")) return "Received your answer to its question: a proof, never the value";
      if (step.startsWith("denied-")) return "You said no to its question for a proof";
      return "A proof of a fact was made: its signed statement is sealed with this hour";
    }
    if (e.kind === "emergency") {
      if (step === "opened") return "Your emergency card was opened";
      if (step === "published") return "Your emergency card was published";
      if (step === "changed") return "Your emergency card was changed";
      if (step === "reissued") return "A new code was issued for your emergency card; the old one opens nothing";
      if (step === "revoked") return "Your emergency card was taken down";
      return "A step of your emergency card";
    }
    if (e.kind === "agreement") {
      if (step.startsWith("proposed-")) return "An agreement was sent for signing";
      if (step.startsWith("declined-")) return "An agreement was declined";
      if (step.startsWith("withdrawn-")) return "An agreement was withdrawn";
      if (step.startsWith("verdict-")) return "A verdict on a signed agreement was given, kept or broken: it is sealed with this hour and joins a reputation";
      return "An agreement was signed by both: its fingerprint is sealed with this hour";
    }
    if (e.kind === "pack") {
      if (step.startsWith("published-")) return `Version ${step.slice(10)} of the pack was published (${plural(e.count, "memory", "memories")})`;
      if (step.startsWith("followed-")) return `You followed the pack, at version ${step.slice(9)}`;
      if (step.startsWith("updated-")) return `Version ${step.slice(8)} of the pack was taken in, checked against its publisher`;
      if (step.startsWith("unfollowed-")) return "You stopped following the pack";
      if (step === "withdrawn") return "The pack was taken down";
      return "A step of a knowledge pack";
    }
    if (e.kind === "backup") return `A copy of the vault was stored in ${plural(e.count, "place")}, bundle ${step.slice(0, 18)}...`;
    if (e.kind === "node") {
      if (step.startsWith("restored-")) return "The vault was restored on this node from a bundle";
      if (step.startsWith("move-signed-")) return "You signed a move of the vault to another node";
      if (step.startsWith("move-cancelled-")) return "You cancelled a move to another node";
      if (step.startsWith("bundle-sent-")) return "The new node fetched the vault's bundle for the move";
      if (step.startsWith("arrived-")) return "The vault arrived here from another node, signed by your key";
      if (step.startsWith("confirmed-")) return "The old node confirmed the move and sends your links on";
      if (step.startsWith("moved-")) return "The vault moved to another node; links are sent on there";
      return "A step of where your vault lives";
    }
    if (e.kind === "capture") {
      if (step === "key-made") return "A capture key was made";
      if (step === "key-revoked") return "A capture key was revoked";
      return "Sent something to your inbox";
    }
    if (e.kind === "session") {
      if (step.startsWith("booked-")) return "A visitor booked a session with your public AI self";
      if (step.startsWith("turn-")) return `Your public AI self answered in a session${e.count ? `, from ${plural(e.count, "public note")}` : ""}`;
      if (step.startsWith("ended-")) return "You ended a session";
      if (step.startsWith("blocked-")) return "You ended a session and blocked its visitor";
      return "A step of a session";
    }
    if (e.kind === "injection") {
      const where = IMMUNE_WHERE[step.split("-")[0]] ?? "before a model saw them";
      return `Caught hidden instructions in ${plural(e.count, "memory", "memories")}, ${where}`;
    }
    if (e.kind === "sync") return step.startsWith("wrote-") ? `Wrote ${plural(e.count, "memory", "memories")} from live sync, in the background` : `Removed ${plural(e.count, "memory", "memories")} that are gone at the source`;
    if (e.kind === "propose") return "Suggested a memory to your inbox";
    if (e.kind === "ask") return `Your AI self answered a question${e.count ? `, from ${plural(e.count, "memory", "memories")}` : ""}`;
    if (e.kind === "shared") return `Opened a folder you share with them (${plural(e.count, "memory", "memories")})`;
    if (e.kind === "folders") return `Listed the ${plural(e.count, "folder")} it may read`;
    if (e.kind === "index") return `Searched the titles, tags and first lines of ${plural(e.count, "memory", "memories")}`;
    const t = e.memoryId ? title.get(e.memoryId) : undefined;
    return t ? `Read "${t}"` : "Read a memory that has since been deleted";
  };

  const sealsAt = (e: ops.LogEntryView) => new Date((e.hour + 1) * log.periodSeconds * 1000).toISOString();

  // The entry with its salt, as the public checker on the Verify page takes it.
  const copyEntry = async (e: ops.LogEntryView) => {
    const { id, appId, kind, memoryId, count, at, salt, hour } = e;
    try {
      await navigator.clipboard.writeText(JSON.stringify({ id, appId, kind, memoryId, count, at, salt, hour }, null, 2));
      setCopied(e.id);
      window.setTimeout(() => setCopied(null), 1600);
    } catch {
      // Clipboard access was refused; nothing to copy to.
    }
  };

  const verify = async (e: ops.LogEntryView) => {
    setChecks((c) => ({ ...c, [e.id]: { state: "checking" } }));
    const r = await ops.verifyEntry(api, e);
    setChecks((c) => ({ ...c, [e.id]: r }));
  };

  return (
    <div className="log">
      <div className="panel-header">
        <h2 className="panel-title">Read log</h2>
        <div className="row">
          {appsInLog.length > 1 ? (
            <>
              <label className="visually-hidden" htmlFor="log-app">
                App
              </label>
              <select id="log-app" className="select" value={app} onChange={(e) => setApp(e.target.value)}>
                <option value="all">All apps</option>
                {appsInLog.map((id) => (
                  <option key={id} value={id}>
                    {appName.get(id) ?? "Removed app or share"}
                  </option>
                ))}
              </select>
            </>
          ) : null}
          <button type="button" className="button button-small" onClick={() => void refresh()} disabled={refreshing}>
            {refreshing ? "Refreshing" : "Refresh"}
          </button>
          <button
            type="button"
            className="button button-small button-ghost"
            disabled={exporting}
            onClick={() => {
              setExporting(true);
              holderOps
                .exportLog(api)
                .then((blob) => {
                  const url = URL.createObjectURL(blob);
                  const a = document.createElement("a");
                  a.href = url;
                  a.download = `sigil-read-log-${new Date().toISOString().slice(0, 10)}.json`;
                  document.body.appendChild(a);
                  a.click();
                  a.remove();
                  setTimeout(() => URL.revokeObjectURL(url), 1000);
                })
                .catch((err) => setError(errorText(err)))
                .finally(() => setExporting(false));
            }}
          >
            {exporting ? "Saving" : "Save with proofs"}
          </button>
        </div>
      </div>
      <p className="small muted screen-help">Every time an app, a link or a person reads from your vault, a line is added here. Each hour the lines are sealed, so nobody can change or remove them later. Use it to check what an app really read.</p>

      <Notice>
        Every request a connected app or agent makes, every memory it suggests, every time another vault opens a folder you share, every read of a protected folder and
        your answer to it, every question your AI selves answer, every turn they take with another self, and every step of your legacy plan and your devices is written
        here. At the end of each hour all of it is sealed into one fingerprint you can verify in this browser. The hours your vault was open are sealed too
        and counted under Proof.{" "}
        {log.mode === "local" ? "Seals are kept by Sigil for now; publishing them on chain is planned." : "Seals are published on chain."}
      </Notice>
      {error ? <Notice kind="error">{error}</Notice> : null}

      {shownEntries.length === 0 ? (
        <Empty
          icon={<SealIcon />}
          title="No app has read your vault yet"
          action={
            <button type="button" className="button" onClick={() => goTo("apps")}>
              Connect an app
            </button>
          }
        >
          When a connected app lists folders, searches, reads or suggests a memory, or a vault you share with opens your folder, it shows up here
          with the time and what it saw.
        </Empty>
      ) : (
        <ul className="list" aria-label="Reads">
          {entries.map((e) => {
            const check = checks[e.id];
            return (
              <li key={e.id} className="list-row log-row" data-kind={e.kind} data-sealed={e.sealed ? "true" : "false"}>
                <div className="list-row-main">
                  <p className="list-row-title">{describe(e)}</p>
                  <p className="list-row-meta">
                    {whoDid(e)}
                    {siteOfNote(e.note) ? <span data-testid="log-site">, for a chat on {aiSiteName(siteOfNote(e.note)!)}</span> : null}, {formatDateTime(e.at)}.
                    {e.carried ? ` Came with the vault from ${e.carried.origin}${"root" in e.carried ? ", sealed there" : ", before its hour was sealed there"}.` : e.sealed ? null : ` Sealed after ${formatTime(sealsAt(e))}.`}
                  </p>
                  {(e.kind === "ask" || e.kind === "public" || (e.kind === "legacy" && e.memoryId?.startsWith("ask-"))) && e.note ? (
                    shown === e.id ? (
                      <AskNoteView entry={e} />
                    ) : (
                      <button type="button" className="text-button small" onClick={() => setShown(e.id)}>
                        Show the question and answer
                      </button>
                    )
                  ) : null}
                  {check && "ok" in check ? (
                    check.ok ? (
                      <p className="small log-verified" data-testid="verified">
                        Verified: part of the seal for {check.origin ? `an hour on ${check.origin}` : formatSealPeriod(check.hour, log.periodSeconds)}, root {shortHash(check.root, 8)}.{" "}
                        <button type="button" className="text-button" onClick={() => void copyEntry(e)}>
                          {copied === e.id ? "Copied" : "Copy entry"}
                        </button>
                      </p>
                    ) : (
                      <p className="small log-unverified">Not verified: {check.reason}</p>
                    )
                  ) : null}
                </div>
                <div className="list-row-actions">
                  <span className="badge">{e.carried ? ("root" in e.carried ? "Sealed elsewhere" : "Not sealed") : e.sealed ? "Sealed" : "Waiting for seal"}</span>
                  {e.sealed && (!e.carried || "root" in e.carried) ? (
                    <button type="button" className="button button-small" onClick={() => void verify(e)} disabled={!!check && "state" in check}>
                      {check && "state" in check ? "Checking" : "Verify"}
                    </button>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

/** The question and answer of one entry, opened with this vault's own key. The server holds them sealed. */
function AskNoteView({ entry }: { entry: ops.LogEntryView }) {
  const { data, openMemory } = useVault();
  const note = data.box ? (entry.kind === "legacy" ? openLegacyAskNote(data.box, data.legacy.plan?.id ?? "", entry) : openAskNote(data.box, entry)) : null;
  if (!note) return <p className="small log-unverified">This entry could not be opened with your vault key.</p>;
  return (
    <div className="ask-note" data-testid="ask-note">
      <dl className="ask-note-turns">
        <div>
          <dt>Asked</dt>
          <dd>{note.question}</dd>
        </div>
        <div>
          <dt>Answered</dt>
          <dd>{note.answer}</dd>
        </div>
      </dl>
      {note.citations.length ? (
        <p className="ask-note-from">
          From{" "}
          {note.citations.map((c, i) => (
            <span key={c.id}>
              {i ? ", " : ""}
              {c.id.startsWith("words-") ? (
                "what you wrote for them"
              ) : (
                <button type="button" className="text-button" onClick={() => openMemory(c.id)}>
                  {c.title}
                </button>
              )}
            </span>
          ))}
          .
        </p>
      ) : null}
      {note.voice ? <p className="small faint ask-note-voice">Answered in your voice, as your plan allows.</p> : null}
    </div>
  );
}
