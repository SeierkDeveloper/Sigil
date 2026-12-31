// The roadmap and the changelog say what is built, and stages 03, A self that
// acts, 04, Proofs that show nothing, and 05, The network of selves, are done:
// every part of them live, nothing left as still to build, and no wording from
// before the registry was on chain.
// Stage 06, Recovery and inheritance, is done too: recovery through people
// you trust, the legacy self that speaks in your voice, time capsules and the
// last instruction set are all live, with nothing left to build.
// Stage 07, Memory for organisations, is done too: the company memory with
// roles, agent fleets, and requests about a person's data are all live.

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { releases } from "../src/lib/changelog";
import { stages } from "../src/lib/roadmap";

const ROOT = path.resolve(import.meta.dirname, "../..");

describe("the roadmap", () => {
  const acts = stages.find((s) => s.title === "A self that acts")!;

  it("shows stage 03, A self that acts, as done in full", () => {
    expect(stages.indexOf(acts)).toBe(2);
    expect(acts.horizon).toBe("built");
    expect(acts.items).toEqual([]);
    expect(acts.done).toBe("27 Nov");
    expect(acts.built).toHaveLength(6);
    const all = acts.built!.join("\n");
    expect(all).toContain("Runs your inbox and calendar end to end");
    expect(all).toContain("Negotiates times, prices and terms within ranges you set, and stops to ask at the edge of them");
    expect(all).toContain("through the connector");
  });

  it("says the registry is live on chain, not that it waits to be deployed", () => {
    const text = JSON.stringify(stages);
    expect(text).not.toMatch(/once this site's registry is deployed/i);
    expect(acts.built!.join("\n")).toContain("the registry of selves live on chain");
  });

  it("marks done only stages with nothing left to build, and leaves the rest as they were", () => {
    for (const s of stages) if (s.done) expect(s.items).toEqual([]);
    expect(stages).toHaveLength(10);
    expect(stages[0]).toMatchObject({ title: "Ask your whole life", horizon: "built", done: "5 Dec" });
    expect(stages[4]).toMatchObject({ title: "The network of selves", horizon: "built", done: "11 Dec" });
    expect(stages[4].built).toHaveLength(4);
    expect(stages[4].built![0]).toMatch(/^Private matching: two selves compare lists and each sees only what both hold/);
    expect(stages[4].built![1]).toMatch(/^Sealed reputation: built only from signed agreements and the other side's verdict, kept or broken/);
    expect(stages[4].built![1]).toContain("(live 8 Dec)");
    expect(stages[4].built![2]).toMatch(/^Encrypted rooms: many selves meet at once, every message encrypted on the device that writes it and signed by its vault/);
    expect(stages[4].built![2]).toContain("(live 11 Dec)");
    // The last part, moved from the list to built: the stage is done with every part live.
    expect(stages[4].built![3]).toMatch(/^Introductions your self makes for you, ranked by fit, sent only with your yes: /);
    expect(stages[4].built![3]).toContain("(live 11 Dec)");
    expect(stages[4].built![3]).toContain("a no never shown to the one who asked");
    expect(stages[4].items).toEqual([]);
    const text = stages[4].built!.join("\n");
    expect(text).not.toMatch(/\baudit(ed)?\b|\bsafe\b|\btrusted\b|\bguarantee|\banon/i);
    expect(text).not.toMatch(/[\u2013\u2014]/);
    expect(stages.slice(8).every((s) => s.horizon === "later" || s.horizon === "vision")).toBe(true);
  });

  it("shows stage 06, Recovery and inheritance, as done with all four parts live", () => {
    const recovery = stages[5];
    expect(recovery).toMatchObject({ title: "Recovery and inheritance", horizon: "built", done: "17 Dec" });
    expect(recovery.items).toEqual([]);
    expect(recovery.built).toHaveLength(4);
    expect(recovery.built![0]).toBe("Recovery through people you trust: any three of five bring your vault back, none of them can open it alone (live 13 Dec)");
    expect(recovery.built![1]).toMatch(/^Your legacy self speaks in your voice and style to the people you chose, from what you left for them: /);
    expect(recovery.built![1]).toContain("sealed to that person alone");
    expect(recovery.built![1]).toContain("every answer sealed into your read log");
    expect(recovery.built![1]).toContain("(live 15 Dec)");
    expect(recovery.built![2]).toMatch(/^Time capsules: memories and messages that open on a date, at an age or on an event you define, /);
    expect(recovery.built![2]).toContain("for yourself or for people you choose");
    expect(recovery.built![2]).toContain("held back by the node until the day comes");
    expect(recovery.built![2]).toContain("opened only when the people you asked confirm");
    expect(recovery.built![2]).toContain("every opening sealed into your read log");
    expect(recovery.built![2]).toContain("(live 16 Dec)");
    // The last part, moved from the list to built: the stage is done with every part live.
    expect(recovery.built![3]).toMatch(/^A last instruction set: what is deleted, what is kept, what is passed on, carried out by the network: /);
    expect(recovery.built![3]).toContain("decided per folder or memory and signed by your vault");
    expect(recovery.built![3]).toContain("carried out by the node when your legacy plan is released and only as you signed it");
    expect(recovery.built![3]).toContain("sealed in your browser to each person's vault key");
    expect(recovery.built![3]).toContain("every deletion and hand-over sealed into your read log");
    expect(recovery.built![3]).toContain("(live 17 Dec)");
    const text = recovery.built!.join("\n");
    expect(text).not.toMatch(/\baudit(ed)?\b|\bsafe\b|\btrusted\b|\bguarantee|\banon/i);
    expect(text).not.toMatch(/[\u2013\u2014]/);
  });

  it("shows stage 07, Memory for organisations, as done with all three parts live", () => {
    const orgs = stages[6];
    expect(orgs).toMatchObject({ title: "Memory for organisations", horizon: "built", done: "22 Dec" });
    expect(orgs.items).toEqual([]);
    expect(orgs.built).toHaveLength(3);
    expect(orgs.built![0]).toMatch(/^A company memory with roles, where every read by a person or an agent is sealed: /);
    expect(orgs.built![0]).toContain("an owner, admins, members, read-only members and agents");
    expect(orgs.built![0]).toContain("sealed in the browser only to the roles that may read it");
    expect(orgs.built![0]).toContain("every folder listed and every memory opened written to the organisation's read log and sealed with the hour");
    expect(orgs.built![0]).toContain("a new key for whatever a removed member could read");
    expect(orgs.built![0]).toContain("(live 19 Dec)");
    // The last two parts, moved from the list to built: the stage is done with every part live.
    expect(orgs.built![1]).toMatch(/^Agent fleets that share one memory, with handoffs, budgets and a full audit trail: /);
    expect(orgs.built![1]).toContain("sealed to the agent that gets them and signed by the one that sends them");
    expect(orgs.built![1]).toContain("counted by the node before it answers");
    expect(orgs.built![1]).toContain("every read, write, handoff, refusal and pause sealed with the hour");
    expect(orgs.built![1]).toContain("(live 22 Dec)");
    expect(orgs.built![2]).toMatch(/^Requests to see or delete a person's data answered from the vault in one step, with a sealed receipt: /);
    expect(orgs.built![2]).toContain("read and chosen by you");
    expect(orgs.built![2]).toContain("whole or not at all");
    expect(orgs.built![2]).toContain("the person can check without an account");
    expect(orgs.built![2]).toContain("(live 22 Dec)");
    // "A full audit trail" is the roadmap's own name for the log; nothing says that anything was audited.
    const text = orgs.built!.join("\n").replace("a full audit trail", "");
    expect(text).not.toMatch(/\baudit(ed)?\b|\bsafe\b|\btrusted\b|\bguarantee|\banon/i);
    expect(text).not.toMatch(/[\u2013\u2014]/);
  });

  it("shows stage 08, Everywhere you are, in progress with direct sync between your own devices and live memory built", () => {
    expect(stages.filter((s) => s.horizon === "now").map((s) => s.title)).toEqual(["Everywhere you are"]);
    const here = stages[7];
    expect(here).toMatchObject({ title: "Everywhere you are", horizon: "now" });
    expect(here.done).toBeUndefined();
    expect(here.built).toHaveLength(2);
    expect(here.built![0]).toMatch(/^Your own devices sync directly with each other: /);
    expect(here.built![0]).toContain("on the same network");
    expect(here.built![0]).toContain("a sealed note it cannot read or change");
    expect(here.built![0]).toContain("the version that did not win is kept");
    expect(here.built![0]).toContain("(live 25 Dec)");
    expect(here.built![1]).toMatch(/^Live memory: agents and apps hear of a change wherever they run, /);
    expect(here.built![1]).toContain("an instruction the node cannot read");
    expect(here.built![1]).toContain("in a chain the node counts and ends");
    expect(here.built![1]).toContain("(live 31 Dec)");
    expect(here.items[0]).toBe("Native apps for phones, computers and watches");
    expect(here.items).toHaveLength(3);
    const text = here.built!.join("\n");
    expect(text).not.toMatch(/\baudit(ed)?\b|\bsafe\b|\btrusted\b|\bguarantee|\banon|no server|works anywhere|peer to peer/i);
    expect(text).not.toMatch(/[\u2013\u2014]/);
  });

  it("shows stage 04, Proofs that show nothing, as done with all five parts live", () => {
    const proofs = stages[3];
    expect(proofs).toMatchObject({ title: "Proofs that show nothing", horizon: "built", done: "2 Dec" });
    expect(proofs.items).toEqual([]);
    expect(proofs.built).toHaveLength(5);
    expect(proofs.built![0]).toContain("zero-knowledge proof made in your browser");
    expect(proofs.built![0]).toContain("(live 28 Nov)");
    expect(proofs.built![1]).toMatch(/^Apps ask a question and receive a proof as the answer, never the data/);
    expect(proofs.built![1]).toContain("(live 30 Nov)");
    expect(proofs.built![2]).toMatch(/^History length, proved without revealing the first sealed hour: /);
    expect(proofs.built![2]).toContain("(live 1 Dec)");
    expect(proofs.built![3]).toMatch(/^A continuous life from years of sealed history, with no biometrics and no document scan: /);
    expect(proofs.built![3]).toContain("never your first");
    expect(proofs.built![3]).toContain("(live 1 Dec)");
    // The last part, moved from the list to built.
    expect(proofs.built![4]).toMatch(/^Privacy scores shared between owners as proofs, so you learn how an app behaves without anyone sharing a log/);
    expect(proofs.built![4]).toContain("(live 2 Dec)");
    const text = proofs.built!.join("\n");
    expect(text).not.toMatch(/\baudit(ed)?\b|\bsafe\b|\btrusted\b|\bguarantee|zero-knowledge proof of (your )?history|zero-knowledge proof of (a|the|your) score/i);
    expect(text).not.toMatch(/[\u2013\u2014]/);
  });

  it("shows the done mark as an engraved SVG, not a symbol", () => {
    const page = readFileSync(path.join(ROOT, "web/src/app/roadmap/page.tsx"), "utf8");
    expect(page).toContain("Done, every part live since");
    expect(page).toContain("<svg");
  });
});

describe("the changelog", () => {
  const plain = (r: (typeof releases)[number]) => {
    const text = [r.title, r.summary, ...r.items].join("\n");
    expect(text).not.toMatch(/\bphase\b|\bstage\b/i);
    expect(text).not.toMatch(/\baudit(ed)?\b|\bsafe\b|\btrusted\b|\bguarantee|\banon|\bsamples?\b|\bdemo\b|real money|%|telegram/i);
    expect(text).not.toMatch(/[\u2013\u2014\u2190-\u21ff\u2713\u2714]/);
    expect(text).not.toMatch(/\bGDPR\b|\bcompliant\b|\bcompliance\b/i);
    expect(r.title).not.toContain(":");
    return text;
  };

  it("leads with live memory, claiming only what the node and the connector do and saying where it ends", () => {
    const [r] = releases;
    expect(r).toMatchObject({ date: "2026-12-31", area: "Agents", title: "Live memory wakes the right agent when something changes" });
    const text = plain(r);
    for (const part of [
      "never what it says",
      "Only you make or change a rule",
      "never gives an agent more than it has",
      "The node cannot read or write one",
      "a burst of edits is one wake",
      "up to 20 times a day",
      "It is told nothing about a folder it cannot read",
      "a chain ends after six wakes in a row",
      "each stopped chain with the reason is a line in your read log",
      "One that falls further behind is told so",
      "comes only from your own command line or file, with no shell",
      "sigil-connector 0.12.0",
      "sigil-memory 0.7.0",
      "once that person says yes",
      // Where it ends, said plainly.
      "only where its connector or your app is running",
      "does not make a model immune",
      "after that the agent has its own rights again",
      "it could hold a wake back",
      "Protected folders wake no one",
      "Rules do not move with a vault",
    ]) {
      expect(text, part).toContain(part);
    }
    // Never more than is true.
    expect(text).not.toMatch(/real time|instantly|impossible|cannot be tricked|never lose/i);
  });

  it("then direct sync between your own devices, claiming only what it does and saying where it ends", () => {
    const [, r] = releases;
    expect(r).toMatchObject({ date: "2026-12-25", area: "Devices", title: "Your devices sync directly with each other" });
    const text = plain(r);
    for (const part of [
      "The first part of Everywhere you are",
      "on the same network",
      "a sealed note it cannot read or change",
      "so Sigil cannot add a device of its own",
      "names in it the certificate of the connection",
      "No outside server takes part",
      "Nothing leaves the two devices",
      "is written once",
      "an older version sent again is not taken as new",
      "the other is kept as a version you can read, use or discard",
      "A change and a deletion, the change stays",
      "more than five minutes ahead",
      // Where it ends, said plainly.
      "On different networks, or on a network or with a VPN that keeps devices apart, it does not",
      "Both must have reached Sigil once",
      "A removed device that stayed offline still holds the vault key",
      "a device that has not heard of the removal would still exchange with it",
      "does not sign it out",
      "What it already holds cannot be taken back",
      "Folders are made, renamed and shared through Sigil only",
      "A private window keeps nothing",
      "needs the offline copy turned on",
      "not yet between two physical devices",
    ]) {
      expect(text, part).toContain(part);
    }
    // Never more than is true.
    expect(text).not.toMatch(/no server\b|without a server|works anywhere|works everywhere|peer to peer|serverless|never lose/i);
  });

  it("then agent fleets, the second part of Memory for organisations, claiming only what the node can count and saying where it ends", () => {
    const [, , r] = releases;
    expect(r).toMatchObject({ date: "2026-12-22", area: "Agents", title: "Agent fleets with budgets and handoffs" });
    const text = plain(r);
    for (const part of [
      "The second part of Memory for organisations",
      "opens those folders and no other",
      "that folder gets a new key",
      "in the same step that serves or writes",
      "is refused whole",
      "Only the owner and admins set budgets",
      "does not start its day again",
      "It names memories and carries none",
      "accepts or declines, once",
      "holds from the next request",
      "narrowed to one agent or one fleet",
      "sigil-connector 0.11.0",
      "sigil-memory 0.6.0",
      // Where it ends, said plainly.
      "It cannot count tokens or cost",
      "what an agent does with a memory it already has",
      "A member can always read as themself",
      "The node is relied on to enforce budgets and pauses",
    ]) {
      expect(text, part).toContain(part);
    }
  });

  it("then requests about a person's data, the last part of Memory for organisations, claiming only what the node does and saying where it ends", () => {
    const [, , , r] = releases;
    expect(r).toMatchObject({ date: "2026-12-22", area: "Vault", title: "Requests about a person's data" });
    const text = plain(r);
    for (const part of [
      "The third and last part of Memory for organisations, which is now complete",
      "the search runs in the browser of whoever answers",
      "the node never sees it",
      "nothing is chosen for you",
      "listed as not searched, there and in the receipt",
      "the copies the node makes each night",
      "Everything on the list goes or nothing does",
      "carries the text out once",
      "The receipt holds no memory",
      "signed out",
      // Where it ends, said plainly.
      "not nicknames, pictures or a person described without a name",
      "not the members' own vaults",
      "does not reach what someone already read or copied",
      "not that the organisation holds nothing more",
    ]) {
      expect(text, part).toContain(part);
    }
  });

  it("then one memory across the AI sites, claiming only what the extension does and saying where it ends", () => {
    const [, , , , r] = releases;
    expect(r).toMatchObject({ date: "2026-12-20", area: "Extension", title: "One memory, every AI you use" });
    const text = [r.title, r.summary, ...r.items].join("\n");
    expect(text).not.toMatch(/\bphase\b|\bstage\b/i);
    expect(text).not.toMatch(/\baudit(ed)?\b|\bsafe\b|\btrusted\b|\bguarantee|\banon|\bsamples?\b|\bdemo\b|real money|%|telegram/i);
    expect(text).not.toMatch(/[\u2013\u2014\u2190-\u21ff\u2713\u2714]/);
    expect(r.title).not.toContain(":");
    for (const part of [
      "ChatGPT, Claude, Gemini, Grok and Perplexity",
      "The Sigil extension 0.5.0",
      "No button",
      "nothing, what you write, or what you write and the answers",
      "one pause for all of them, and Don't save this chat on the page",
      "A site that is switched off is not read",
      "Nothing becomes a memory until you keep it",
      "where you read, change or delete them before you send",
      "the extension shows it and can never widen it",
      "written to your read log before the node answers, with the name of the AI, and sealed with the hour",
      "Nothing in the clear leaves the browser except what you yourself send to the AI site",
      "The page script holds no key and reaches no server",
      "saves nothing by itself until you turn a site on",
    ]) {
      expect(text, part).toContain(part);
    }
    // Where it ends is said in the entry itself.
    for (const limit of ["found by their words, not yet by meaning", "30 suggestions an hour", "says that it could not read the answers", "not inside X"]) expect(text, limit).toContain(limit);
    // It is an update to the extension, not a part of the roadmap.
    expect(text).not.toMatch(/\bpart of\b|roadmap/i);
  });

  it("then a company memory with roles, the first part of Memory for organisations, claiming only what it does and saying where it ends", () => {
    const [, , , , , r] = releases;
    expect(r).toMatchObject({ date: "2026-12-19", area: "Vault", title: "A company memory with roles" });
    const text = [r.title, r.summary, ...r.items].join("\n");
    expect(text).toContain("The first part of Memory for organisations");
    expect(text).not.toMatch(/\bphase\b|\bstage\b/i);
    expect(text).not.toMatch(/\baudit(ed)?\b|\bsafe\b|\btrusted\b|\bguarantee|\banon|\bsamples?\b|\bdemo\b|real money|%|telegram/i);
    expect(text).not.toMatch(/[\u2013\u2014\u2190-\u21ff\u2713\u2714]/);
    expect(r.title).not.toContain(":");
    for (const part of [
      "as an admin, a member or read-only",
      "Only the owner names an admin or deletes the organisation",
      "An agent never gets more than the vault it belongs to",
      "sealed to each member who may read it and to nobody else",
      "The node holds sealed boxes and ciphertext, and no key",
      "a tag made with the organisation key (HMAC-SHA256)",
      "no title and no memory",
      "the node writes each one to the organisation's read log before it answers",
      "the same Merkle tree as every vault's own read log",
      "counted again from the line and followed to the root of its hour",
      "Everyone else sees what they and their own agents read",
      "The node accepts a removal only whole, with every new key, or changes nothing",
      "marked until the owner or an admin gives them new keys",
      // Where it ends, said plainly.
      "The connector's own tools do not list organisations yet",
      "the log relies on the node writing it",
      "it cannot see what someone does with a memory after opening it",
      "not what a removed member already read or copied",
      "is not part of a vault bundle",
      "The owner's role cannot be handed to someone else yet",
    ]) {
      expect(text).toContain(part);
    }
  });

  it("then last instructions, the last part of Recovery and inheritance, claiming only what the node does and saying where it ends", () => {
    const [, , , , , , r] = releases;
    expect(r).toMatchObject({ date: "2026-12-17", area: "Legacy", title: "Last instructions" });
    const text = [r.title, r.summary, ...r.items].join("\n");
    expect(text).toContain("The fourth and last part of Recovery and inheritance, which is now complete");
    expect(text).not.toMatch(/\bphase\b|\bstage\b/i);
    expect(text).not.toMatch(/\baudit(ed)?\b|\bsafe\b|\btrusted\b|\bguarantee|\banon|\bsamples?\b|\bdemo\b|real money|%|telegram/i);
    expect(text).not.toMatch(/[\u2013\u2014\u2190-\u21ff\u2713\u2714]/);
    expect(r.title).not.toContain(":");
    // Each of the three says what the node does, and deletion is not sold as reaching further than the node.
    for (const part of [
      "whether it is deleted, kept or passed on to people you name",
      "only what you signed",
      "A decision on a memory wins over the decision on its folder",
      "whatever you do not decide about is kept as it is",
      "A preview shows what the set comes to before you sign",
      "signs it with your vault's signing key (Ed25519)",
      "is not carried out in any part",
      "the rows with the ciphertext of every memory in the folder",
      "every copy of that key wrapped for an app or sealed for another vault",
      "overwrites deleted content with zeros",
      "sealed in your browser to each person's vault key",
      "as it stands on the day",
      "a copy made when you signed",
      "keeps each box back until the day and cannot open it",
      "the whole period without a sign of you",
      "change the set or take it back any time before",
      "an older signed set cannot be put back",
      "told nothing before the day",
      "written to your read log and sealed with it",
      "Deleting cannot be undone",
      "reaches the node's database only",
      "could hand a person their box before the day",
    ]) {
      expect(text).toContain(part);
    }
    expect(text).not.toMatch(/unbreakable|impossible|cannot be broken|forever|unrecoverable|beyond recovery|blockchain|on chain|smart contract/i);
  });

  it("then time capsules, the third part of Recovery and inheritance, claiming only what they do and saying what each lock relies on", () => {
    const [, , , , , , , r] = releases;
    expect(r).toMatchObject({ date: "2026-12-16", area: "Legacy", title: "Time capsules" });
    const text = [r.title, r.summary, ...r.items].join("\n");
    expect(text).toContain("The third part of Recovery and inheritance");
    expect(text).not.toMatch(/\bphase\b|\bstage\b/i);
    expect(text).not.toMatch(/\baudit(ed)?\b|\bsafe\b|\btrusted\b|\bguarantee|\banon|\bsamples?\b|\bdemo\b|real money|%|telegram/i);
    expect(text).not.toMatch(/[\u2013\u2014\u2190-\u21ff\u2713\u2714]/);
    expect(r.title).not.toContain(":");
    // Each way of opening says what holds the lock, and the date lock is not sold as more than the node's clock.
    for (const part of [
      "on a date, at an age or on an event you define",
      "for yourself or for people you choose",
      "you included",
      "AES-256-GCM",
      "no key, so a capsule to yourself is closed to you too",
      "until its own clock passes the date",
      "The node cannot open the box",
      "the node's clock and the node keeping the box back, nothing stronger",
      "Sigil checks nobody's age",
      "Shamir's secret sharing",
      "no box of the whole key exists anywhere",
      "nobody can open it, the node included",
      "the whole period without a sign of you",
      "SHA-256 commitment",
      "written to your read log and sealed with it",
      "only the capsule key gives",
      "need a Sigil vault",
    ]) {
      expect(text).toContain(part);
    }
    expect(text).not.toMatch(/unbreakable|impossible|cannot be broken|forever|time.?lock encryption|blockchain|on chain/i);
  });

  it("then the legacy self that speaks in your voice, the second part of Recovery and inheritance, claiming only what it does", () => {
    const [, , , , , , , , r] = releases;
    expect(r).toMatchObject({ date: "2026-12-15", area: "Legacy", title: "Your legacy self speaks in your voice" });
    const text = [r.title, r.summary, ...r.items].join("\n");
    expect(text).toContain("The second part of Recovery and inheritance");
    expect(text).not.toMatch(/\bphase\b|\bstage\b/i);
    expect(text).not.toMatch(/\baudit(ed)?\b|\bsafe\b|\btrusted\b|\bguarantee|\banon|\bsamples?\b|\bdemo\b|real money|%|telegram/i);
    expect(text).not.toMatch(/[\u2013\u2014\u2190-\u21ff\u2713\u2714]/);
    expect(r.title).not.toContain(":");
    // It says what it is and where it stops: an AI, after the release only, facts from what was left, the provider sees what is asked.
    for (const part of [
      "sealed into that person's bundle and nobody else's",
      "with no model",
      "never from a folder they do not receive",
      "the whole period without a sign of you",
      "never what is true",
      "it says it is an AI speaking in your voice",
      "sealed to your vault key and written to your read log",
      "It is an AI and not you, and it can be wrong",
      "to the model provider",
    ]) {
      expect(text).toContain(part);
    }
    expect(text).not.toMatch(/is you\b(?! it says)|brings? you back|lives? on|immortal|forever/i);
  });

  it("then recovery through people you trust, the first part of Recovery and inheritance, claiming only what it does", () => {
    const [, , , , , , , , , r] = releases;
    expect(r).toMatchObject({ date: "2026-12-13", area: "Vault", title: "Recovery through people you trust" });
    const text = [r.title, r.summary, ...r.items].join("\n");
    expect(text).toContain("The first part of Recovery and inheritance");
    expect(text).not.toMatch(/\bphase\b|\bstage\b/i);
    expect(text).not.toMatch(/\baudit(ed)?\b|\bsafe\b|\btrusted\b|\bguarantee|\banon|\bsample\b|\bdemo\b|real money|%|telegram/i);
    expect(text).not.toMatch(/[\u2013\u2014\u2190-\u21ff\u2713\u2714]/);
    expect(r.title).not.toContain(":");
    for (const part of ["Any three bring your vault back", "Two hold nothing that opens it", "Shamir's secret sharing over GF(256)", "never one person alone", "scrypt", "SHA-256 commitment", "/vault/recover", "With two it gets nothing", "dealt again with a new secret", "read log"]) {
      expect(text).toContain(part);
    }
  });

  it("then the seal signatures hardened after Mortise's review, claiming only what changed", () => {
    const [, , , , , , , , , , r] = releases;
    expect(r).toMatchObject({ date: "2026-12-13", area: "Seals", title: "Seal signatures hardened after Mortise's review" });
    const text = [r.title, r.summary, ...r.items].join("\n");
    expect(text).not.toMatch(/\bphase\b|\bstage\b/i);
    expect(text).not.toMatch(/\baudit(ed)?\b|\bsafe\b|\btrusted\b|\bguarantee|\banon|\bsample\b|\bdemo\b|real money|%|telegram/i);
    expect(text).not.toMatch(/[\u2013\u2014\u2190-\u21ff\u2713\u2714]/);
    expect(r.title).not.toContain(":");
    for (const part of ["Mortise", "anchored", "signs nothing", "signatures=on", "96-byte message", "README", "run.mjs seal-signature"]) expect(text).toContain(part);
  });

  it("then post-quantum seal signatures, claiming only what they do", () => {
    const [, , , , , , , , , , , r] = releases;
    expect(r).toMatchObject({ date: "2026-12-13", area: "Seals", title: "Every seal signed with a post-quantum key" });
    const text = [r.title, r.summary, ...r.items].join("\n");
    expect(text).not.toMatch(/\bphase\b|\bstage\b/i);
    expect(text).not.toMatch(/\baudit(ed)?\b|\bsafe\b|\btrusted\b|\bguarantee|\banon|\bsample\b|\bdemo\b|real money|%|telegram/i);
    expect(text).not.toMatch(/[\u2013\u2014\u2190-\u21ff\u2713\u2714]/);
    expect(r.title).not.toContain(":");
    for (const part of ["SLH-DSA", "Mortise", "96 bytes", "sealOf(hour)", "0x69f2f5a002ACF42e49c2e3A785576ba1c4A6A4b3", "SigilSeal contract is unchanged"]) expect(text).toContain(part);
  });

  it("then Moth, a model choice next to the others, claiming only what it does", () => {
    const [, , , , , , , , , , , , r] = releases;
    expect(r).toMatchObject({ date: "2026-12-12", area: "AI self", title: "Moth, private models below list price" });
    const text = [r.title, r.summary, ...r.items].join("\n");
    expect(text).not.toMatch(/\bphase\b|\bstage\b/i);
    expect(text).not.toMatch(/\baudit(ed)?\b|\bsafe\b|\btrusted\b|\bguarantee|\banon|\bsample\b|\bdemo\b|real money|%|telegram/i);
    expect(text).not.toMatch(/[\u2013\u2014\u2190-\u21ff\u2713\u2714]/);
    expect(r.title).not.toContain(":");
    for (const part of ["Moth key", "what it cost", "never through Sigil's server"]) expect(text).toContain(part);
  });

  it("then introductions, the last part of the network of selves, claiming only what they do", () => {
    const [, , , , , , , , , , , , , r] = releases;
    expect(r).toMatchObject({ date: "2026-12-11", area: "AI self", title: "Introductions your self makes for you, sent only with your yes" });
    const text = [r.title, r.summary, ...r.items].join("\n");
    expect(text).toContain("The last part of the network of selves");
    expect(text).not.toMatch(/\bphase\b|\bstage\b/i);
    expect(text).not.toMatch(/\baudit(ed)?\b|\bsafe\b|\btrusted\b|\bguarantee|\banon|\bsample\b|\bdemo\b|real money|%|telegram/i);
    expect(text).not.toMatch(/[\u2013\u2014\u2190-\u21ff\u2713\u2714]/);
    expect(r.title).not.toContain(":");
    for (const part of ["turned introductions on", "never a name", "only with your yes", "never shown to the one who asked", "encrypted room", "read log"]) expect(text).toContain(part);
  });

  it("then encrypted rooms, claiming only what they do", () => {
    const [, , , , , , , , , , , , , , r] = releases;
    expect(r).toMatchObject({ date: "2026-12-11", area: "AI self", title: "Encrypted rooms, where many selves meet at once" });
    const text = [r.title, r.summary, ...r.items].join("\n");
    expect(text).not.toMatch(/\bphase\b|\bstage\b/i);
    expect(text).not.toMatch(/\baudit(ed)?\b|\bsafe\b|\btrusted\b|\bguarantee|\banon|\bsample\b|\bdemo\b|real money|%|telegram/i);
    expect(text).not.toMatch(/[\u2013\u2014\u2190-\u21ff\u2713\u2714]/);
    expect(r.title).not.toContain(":");
    for (const part of ["signed by the writer's vault key", "joins, leaves or is removed", "Rooms folder", "read log"]) expect(text).toContain(part);
  });

  it("then sealed reputation, claiming only what it does", () => {
    const [, , , , , , , , , , , , , , , r] = releases;
    expect(r).toMatchObject({ date: "2026-12-08", area: "AI self", title: "Sealed reputation, built only from agreements kept and broken" });
    const text = [r.title, r.summary, ...r.items].join("\n");
    expect(text).not.toMatch(/\bphase\b|\bstage\b/i);
    expect(text).not.toMatch(/\baudit(ed)?\b|\bsafe\b|\btrusted\b|\bguarantee|\banon|\bsample\b|\bdemo\b|real money|%|telegram/i);
    expect(text).not.toMatch(/[\u2013\u2014\u2190-\u21ff\u2713\u2714]/);
    expect(r.title).not.toContain(":");
  });

  it("then Kept v3, claiming only what it does", () => {
    const [, , , , , , , , , , , , , , , , v3] = releases;
    expect(v3).toMatchObject({ date: "2026-12-07", area: "Kept", title: "Kept v3, for projects and traders" });
    const text = [v3.title, v3.summary, ...v3.items].join("\n");
    expect(text).not.toMatch(/\bphase\b|\bstage\b/i);
    expect(text).not.toMatch(/\baudit(ed)?\b|\bsafe\b|\btrusted\b|\bguarantee|\banon|\bsample\b|\bdemo\b|real money|%|telegram/i);
    expect(text).not.toMatch(/[\u2013\u2014\u2190-\u21ff\u2713\u2714]/);
    for (const part of ["Sell test", "Contract X-ray", "Insider map", "Block-by-block alerts", "Proof of clean supply", "Kept Bond", "Verified from block one", "Threat radar", "The Kept registry"]) expect(text).toContain(part);
  });

  it("then private matching and locked liquidity, claiming only what they do", () => {
    const [, , , , , , , , , , , , , , , , , m, k] = releases;
    expect(m).toMatchObject({ date: "2026-12-06", area: "AI self", title: "Private matching, two selves see only what they share" });
    expect(k).toMatchObject({ date: "2026-12-06", area: "Kept", title: "Kept checks locked liquidity from the pool itself" });
    for (const r of [m, k]) {
      const text = [r.title, r.summary, ...r.items].join("\n");
      expect(text).not.toMatch(/\bphase\b|\bstage\b/i);
      expect(text).not.toMatch(/\baudit(ed)?\b|\bsafe\b|\btrusted\b|\bguarantee|\banon|\bsample\b|\bdemo\b|real money|%|telegram/i);
      expect(text).not.toMatch(/[\u2013\u2014\u2190-\u21ff\u2713\u2714]/);
      expect(r.title).not.toContain(":");
    }
    expect([m.summary, ...m.items].join("\n")).toContain("private set intersection on ristretto255");
    expect(k.items.join("\n")).toContain("Tidewell's LP Locker");
  });

  it("keeps Life, briefs and the local mode, claiming only what it does", () => {
    const r = releases.find((x) => x.date === "2026-12-05")!;
    expect(r).toMatchObject({ date: "2026-12-05", area: "Vault" });
    const text = [r.title, r.summary, ...r.items].join("\n");
    expect(text).toContain("people, projects and places");
    expect(text).toContain("brief before every meeting");
    expect(text).toContain("Your own machine");
    expect(text).toContain("1.6 seconds");
    // Never called a phase or a stage in release copy.
    expect(text).not.toMatch(/\bphase\b|\bstage\b/i);
    expect(text).not.toMatch(/\baudit(ed)?\b|\bsafe\b|\btrusted\b|\bguarantee|\banon|\bsample\b|\bdemo\b|real money|%|telegram/i);
    expect(text).not.toMatch(/[\u2013\u2014\u2190-\u21ff\u2713\u2714]/);
    expect(r.title).not.toContain(":");
  });

  it("keeps Kept for apps, claiming only what it does", () => {
    const r = releases.find((x) => x.title === "Kept for apps, Kept where people trade")!;
    expect(r).toMatchObject({ date: "2026-12-04", area: "Kept", title: "Kept for apps, Kept where people trade" });
    const text = [r.title, r.summary, ...r.items].join("\n");
    expect(text).toContain("extension 0.3.0");
    expect(text).toContain("FOMO");
    expect(text).toContain("/kept/embed.js");
    expect(text).toContain("GET /api/kept/status");
    expect(text).toContain("withdraw an approved promise");
    expect(text).toContain("the pages you visit are never sent");
    expect(text).not.toMatch(/\baudit(ed)?\b|\bsafe\b|\btrusted\b|\bguarantee|\banon|\bsample\b|\bdemo\b|real money|%|telegram/i);
    expect(text).not.toMatch(/[\u2013\u2014\u2190-\u21ff\u2713\u2714]/);
    expect(r.title).not.toContain(":");
  });

  it("keeps Kept v2, claiming only what it does", () => {
    const r = releases.find((x) => x.title === "Kept v2, from verified to watched")!;
    expect(r).toMatchObject({ date: "2026-12-03", area: "Kept", title: "Kept v2, from verified to watched" });
    const text = [r.title, r.summary, ...r.items].join("\n");
    expect(text).toContain("Official links");
    expect(text).toContain("signed in the team's browser");
    expect(text).toContain("Team wallets");
    expect(text).toContain("Follow a verified token, with no account");
    expect(text).toContain("A Kept card each month");
    expect(text).toContain("Team wallets found on the chain");
    expect(text).toContain("Liquidity watch");
    expect(text).toContain("Copy watch");
    expect(text).toContain("never sends the sites you visit");
    expect(text).not.toMatch(/\baudit(ed)?\b|\bsafe\b|\btrusted\b|\bguarantee|\banon|\bsample\b|\bdemo\b|real money|%|telegram/i);
    expect(text).not.toMatch(/[\u2013\u2014\u2190-\u21ff\u2713\u2714]/);
    expect(r.title).not.toContain(":");
  });

  it("keeps the last part of stage 04, app scores shared by owners as proofs, claiming only what it does", () => {
    const r = releases.find((x) => x.title === "App scores, shared by owners as proofs")!;
    expect(r).toMatchObject({ date: "2026-12-02", area: "Proof", title: "App scores, shared by owners as proofs" });
    const text = [r.title, r.summary, ...r.items].join("\n");
    expect(text).toContain("last part of stage 04");
    expect(text).toContain("nobody shares a log");
    expect(text).toContain("refuses one that differs");
    expect(text).toContain("One vault counts once for each app");
    expect(text).toContain("These are not zero-knowledge proofs");
    expect(text).toContain("app_scores tool of the connector (0.10.0)");
    expect(text).toContain("sigil-memory 0.5.0");
    expect(text).toContain("Open standard 1.11.0");
    expect(text).not.toMatch(/\baudit(ed)?\b|\bsafe\b|\btrusted\b|\bguarantee|\banon|\bsample\b|\bdemo\b|real money|%/i);
    expect(text).not.toMatch(/[\u2013\u2014\u2190-\u21ff\u2713\u2714]/);
    expect(text).not.toContain("$" + "SIGIL");
    expect(r.title).not.toContain(":");
  });

  it("keeps memory for any app, kept in each person's own vault, claiming only what it does", () => {
    const r = releases.find((x) => x.title === "Memory for any app, kept in each person's own vault")!;
    expect(r).toMatchObject({ date: "2026-12-02", area: "SDK", title: "Memory for any app, kept in each person's own vault" });
    const text = [r.title, r.summary, ...r.items].join("\n");
    expect(text).toContain("sigil-memory 0.4.0 on npm");
    expect(text).toContain("the question is never sent");
    expect(text).toContain("forget deletes only in the app's own folder");
    expect(text).not.toMatch(/\baudit(ed)?\b|\bsafe\b|\btrusted\b|\bguarantee|gone forever|%/i);
    expect(text).not.toMatch(/[\u2013\u2014\u2190-\u21ff\u2713\u2714]/);
  });

  it("has the third and fourth parts of stage 04, sealed history without the first hour, claiming only what it does", () => {
    const r = releases.find((x) => x.title === "Your sealed history, proved without your first hour")!;
    expect(r).toMatchObject({ date: "2026-12-01", area: "Proof", title: "Your sealed history, proved without your first hour" });
    const text = [r.title, r.summary, ...r.items].join("\n");
    expect(text).toContain("third and fourth parts of stage 04");
    expect(text).toContain("the latest one, so nothing says how much further back you go");
    expect(text).toContain("These are not zero-knowledge proofs");
    expect(text).toContain("It shows the vault was kept, not who kept it");
    expect(text).toContain("request_proof tool of the connector (0.9.0)");
    expect(text).toContain("SDK (0.3.0)");
    expect(text).toContain("Open standard 1.10.0");
    expect(text).not.toMatch(/\baudit(ed)?\b|\bsafe\b|\btrusted\b|\bguarantee|gone forever|%/i);
    expect(text).not.toMatch(/[\u2013\u2014\u2190-\u21ff\u2713\u2714]/);
    expect(text).not.toContain("$" + "SIGIL");
    expect(r.title).not.toContain(":");
  });

  it("keeps the second part of stage 04, apps that ask for a proof, in the site's words, claiming only what it does", () => {
    const r = releases.find((x) => x.title === "Apps ask, you answer with a proof")!;
    expect(r).toMatchObject({ date: "2026-11-30", area: "Proof", title: "Apps ask, you answer with a proof" });
    const text = [r.title, r.summary, ...r.items].join("\n");
    expect(text).toContain("second part of stage 04");
    expect(text).toContain("never the data");
    expect(text).toContain("request_proof");
    expect(text).toContain("Checked for another request or another app, it fails");
    expect(text).toContain("An expired request cannot be answered");
    expect(text).toContain("not that anyone else checked it");
    expect(text).toContain("Open standard 1.9.0");
    expect(text).not.toMatch(/\baudit(ed)?\b|\bsafe\b|\btrusted\b|\bguarantee|%/i);
    expect(text).not.toMatch(/[\u2013\u2014\u2190-\u21ff\u2713\u2714]/);
    expect(text).not.toContain("$" + "SIGIL");
    expect(r.title).not.toContain(":");
  });

  it("keeps QHooks launches in Kept, in the site's words, claiming only what it does", () => {
    const r = releases.find((x) => x.title === "Tokens launched on QHooks, in Sigil Kept")!;
    expect(r).toMatchObject({ date: "2026-11-30", area: "Kept", title: "Tokens launched on QHooks, in Sigil Kept" });
    const text = [r.title, r.summary, ...r.items].join("\n");
    expect(text).toContain("launch transaction holds the launch event");
    expect(text).toContain("It is not a verdict on the token");
    expect(text).not.toMatch(/\baudit(ed)?\b|\bsafe\b|\btrusted\b|\bpartner(ship)?\b|\bguarantee|%/i);
    expect(text).not.toMatch(/[\u2013\u2014\u2190-\u21ff\u2713\u2714]/);
    expect(r.title).not.toContain(":");
  });

  it("keeps the living art, in the site's words, claiming only what it does", () => {
    const r = releases.find((x) => x.title === "The art on the site now grows with Sigil")!;
    expect(r).toMatchObject({ date: "2026-11-30", area: "Site", title: "The art on the site now grows with Sigil" });
    const text = [r.title, r.summary, ...r.items].join("\n");
    expect(text).toContain("ever quite full");
    expect(text).toContain("/api/growth");
    expect(text).not.toMatch(/\baudit(ed)?\b|\bsafe\b|\btrusted\b|\bguarantee|%/i);
    expect(text).not.toMatch(/[\u2013\u2014\u2190-\u21ff\u2713\u2714]/);
    expect(r.title).not.toContain(":");
  });

  it("keeps the Telegram bot, in the site's words, claiming only what it does", () => {
    const r = releases.find((x) => x.title === "Your AI self in Telegram")!;
    expect(r).toMatchObject({ date: "2026-11-29", area: "Telegram", title: "Your AI self in Telegram" });
    const text = [r.title, r.summary, ...r.items].join("\n");
    expect(text).toContain("never holds your vault key");
    expect(text).toContain("Telegram bot chats are not end-to-end encrypted");
    expect(text).toContain("the server cannot say yes for you");
    expect(text).not.toMatch(/\baudit(ed)?\b|\bsafe\b|%/i);
    expect(text).not.toMatch(/[\u2013\u2014\u2190-\u21ff\u2713\u2714]/);
  });

  it("keeps the first minute on the vault page, in the site's words, claiming only what it does", () => {
    const r = releases.find((x) => x.title === "Ask before you sign up, and see your tier in one signature")!;
    expect(r).toMatchObject({ date: "2026-11-29", area: "Vault", title: "Ask before you sign up, and see your tier in one signature" });
    const text = [r.title, r.summary, ...r.items].join("\n");
    expect(text).toContain("found without a model");
    expect(text).toContain("without another signature");
    expect(text).not.toMatch(/\baudit(ed)?\b|\bsafe\b|\btrusted\b|\bsample\b|\bdemo\b|\bexample\b|%/i);
    expect(text).not.toMatch(/[\u2013\u2014\u2190-\u21ff\u2713\u2714]/);
    expect(r.title).not.toContain(":");
  });

  it("keeps Sigil Kept, in the site's words, claiming only what it does", () => {
    const r = releases.find((x) => x.title === "Sigil Kept, a public record for every active token on Robinhood Chain")!;
    expect(r).toMatchObject({ date: "2026-11-29", area: "Kept", title: "Sigil Kept, a public record for every active token on Robinhood Chain" });
    const text = [r.title, r.summary, ...r.items].join("\n");
    expect(text).toContain("the claim is verified at once");
    expect(text).not.toMatch(/\baudit(ed)?\b|\bsafe\b|\btrusted\b|\bscam\b|%/i);
    expect(text).not.toMatch(/[\u2013\u2014\u2190-\u21ff\u2713\u2714]/);
    expect(r.title).not.toContain(":");
  });

  it("keeps the first part of stage 04, in the site's words, claiming only what it does", () => {
    const r = releases.find((x) => x.title === "Prove a fact, hide the value")!;
    expect(r).toMatchObject({ date: "2026-11-28", area: "Proof", title: "Prove a fact, hide the value" });
    const text = [r.title, r.summary, ...r.items].join("\n");
    expect(text).toContain("first part of stage 04");
    expect(text).toContain("not that anyone else checked it");
    expect(text).toContain("they are not deployed");
    expect(text).not.toMatch(/\baudit(ed)?\b|\bsafe\b|%/i);
    expect(text).not.toMatch(/[\u2013\u2014\u2190-\u21ff\u2713\u2714]/);
  });

  it("keeps the Oak Sapling Review fixes, in the site's words", () => {
    const fix = releases.find((x) => x.title === "Every finding of the Oak Sapling Review fixed")!;
    expect(fix).toMatchObject({ date: "2026-11-28", area: "Trust" });
    const fixText = [fix.title, fix.summary, ...fix.items].join("\n");
    expect(fixText).toContain("0x02Ad8D5D05c15460e9c4B663280a2B4e386Fa3EE");
    expect(fixText).not.toMatch(/\baudit(ed)?\b|\bsafe\b|%/i);
    expect(fixText).not.toMatch(/[\u2013\u2014]/);
  });

  it("keeps the release of stage 03, in the site's words and without a fee split", () => {
    const r = releases.find((x) => x.title === "A self that acts: your inbox, your calendar and your negotiations")!;
    expect(r).toMatchObject({ date: "2026-11-27", area: "AI self", title: "A self that acts: your inbox, your calendar and your negotiations" });
    const text = [r.title, r.summary, ...r.items].join("\n");
    expect(text).toContain("Stage 03 of the roadmap is done");
    expect(text).toContain("check_action");
    expect(text).toContain("SIGIL_GOOGLE_CLIENT_ID");
    expect(text).not.toMatch(/\baudit(ed)?\b|\bsafe\b|%/i);
    expect(text).not.toMatch(/[\u2013\u2014]/);
  });

  it("is newest first", () => {
    const dates = releases.map((x) => x.date);
    expect([...dates].sort().reverse()).toEqual(dates);
  });
});
