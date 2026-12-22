// Requests to see or delete a person's data, through the real router and with
// the database in a file, so the nightly copies are real ones. The browser
// looks for the name, a person chooses, one signed answer is carried out whole
// and once, and the receipt checks without an account. The false ones are here
// too: an answer that claims a folder nobody fetched, a memory of another
// organisation, a count that is not so, a second deletion, a changed memory,
// and a copy that cannot be cleaned.

import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  canonicalJson,
  checkDataReceipt,
  dataFileHash,
  describeDataReceipt,
  orgMemoryHash,
  orgRequestItemsHash,
  OrgAgent,
  parseDataReceipt,
  sealForManagers,
  signDataReceipt,
  vaultSigningKey,
  type DataReceiptFolder,
  type OrgFolderAccess,
  type OrgRequestItem,
} from "@sigil/core";
import { count, harness, ORIGIN, readerFor, signedUp, type Harness } from "./helpers";
import * as ops from "../src/vault/ops";
import * as agents from "../src/vault/agentOps";
import * as orgs from "../src/vault/orgOps";
import * as fleets from "../src/vault/fleetOps";
import * as requests from "../src/vault/requestOps";
import { sealPending } from "../src/server/seal";
import { snapshotDir, takeSnapshot } from "../src/server/snapshots";

const PERSON = "Zdenka Quillfeather";
const OPEN: OrgFolderAccess = { member: "write", reader: "read", agent: "write" };
const BOARD: OrgFolderAccess = { member: "none", reader: "none", agent: "none" };

type Person = Awaited<ReturnType<typeof signedUp>>;

let h: Harness;
let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "sigil-requests-"));
  file = path.join(dir, "sigil.db");
  h = harness(ORIGIN, file);
});
afterEach(() => {
  h.db.close();
  rmSync(dir, { recursive: true, force: true });
});

const load = (p: Person) => ops.loadVault(p.b.api, p.vault);
const orgOf = async (p: Person, id?: string) => (await load(p)).orgs.find((o) => !id || o.id === id)!;
const status = async (p: Promise<unknown>) => p.then(() => 200, (e: { status?: number; code?: string; message: string }) => (e.status ? `${e.status} ${e.code}` : e.message));

async function office() {
  const sam = await signedUp(h);
  const ada = await signedUp(h);
  const mia = await signedUp(h);
  const orgId = await orgs.createOrg(sam.b.api, sam.data, "Northwind", "Sam");
  const code = (p: Person) => ops.vaultCode(p.data)!.code;
  await orgs.invitePerson(sam.b.api, await orgOf(sam), code(ada), "Ada", "admin");
  await orgs.invitePerson(sam.b.api, await orgOf(sam), code(mia), "Mia", "member");
  for (const p of [ada, mia]) await orgs.acceptOrg(p.b.api, orgId);
  const clients = await orgs.createFolder(sam.b.api, await orgOf(sam), "Clients", OPEN);
  const board = await orgs.createFolder(sam.b.api, await orgOf(sam), "Board", BOARD);
  const org = await orgOf(sam);
  const save = (folder: string, title: string, body: string) => orgs.saveMemory(sam.b.api, org, folder, { title, body });
  const card = await save(clients, `${PERSON}, contact`, "Rings on Tuesdays. Phone 070 555 01 23.");
  const mail = await save(clients, "Letter of March", "Wrote to zdenka@quill.example about paper.");
  const other = await save(clients, "Zdenka Holm", "Another client with the same first name.");
  const plain = await save(clients, "Opening hours", "Nine to five.");
  const minutes = await save(board, "Minutes", `Agreed to refund ${PERSON}.`);
  return { sam, ada, mia, orgId, clients, board, card, mail, other, plain, minutes };
}

const open = async (p: Person, kind: "see" | "delete", also = ["zdenka@quill.example"], orgId?: string) => {
  const org = await orgOf(p, orgId);
  const id = await requests.openRequest(p.b.api, org, kind, { name: PERSON, also });
  const data = await load(p);
  const list = await requests.loadRequests(p.b.api, data.box, org);
  return { org, origin: list.origin, request: list.requests.find((r) => r.id === id)! };
};

/** Every byte the node has on disk: the database, its log and every nightly copy. */
const onDisk = () => [dir, snapshotDir(file)].filter((d) => existsSync(d)).flatMap((d) => (readdirSync(d, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => readFileSync(path.join(d, e.name)).toString("latin1")))).join("\n");
const cipherOf = (id: string) => (h.db.prepare("SELECT body FROM org_memories WHERE id = ?").get(id) as { body: string }).body;

describe("a request to see a person's data", () => {
  it("is searched in the browser, handed over as one file, and leaves everything where it was", async () => {
    const t = await office();
    const { org, origin, request } = await open(t.ada, "see");
    expect(request).toMatchObject({ kind: "see", state: "open", person: { name: PERSON, also: ["zdenka@quill.example"] } });
    const found = await requests.searchPerson(t.ada.b.api, org, request);
    expect(found.hits.map((x) => [x.memory.title, x.match.strength])).toEqual(expect.arrayContaining([[`${PERSON}, contact`, "exact"], ["Letter of March", "exact"], ["Minutes", "exact"], ["Zdenka Holm", "possible"]]));
    expect(found.hits).toHaveLength(4);
    const chosen = new Set([t.card.id, t.mail.id, t.minutes.id]);
    const a = await requests.answerRequest(t.ada.b.api, t.ada.vault, org, origin, request, found, chosen);
    expect(a.file!.html).toContain("Rings on Tuesdays");
    expect(a.file!.html).not.toContain("Another client");
    expect(a.receipt.body.file).toBe(dataFileHash(a.file!.html));
    expect(count(h.db, "SELECT COUNT(*) AS n FROM org_memories")).toBe(5);
    // The receipt holds names and numbers and nothing out of a memory.
    const text = JSON.stringify(a.receipt);
    for (const secret of ["Tuesdays", "070 555", "refund", "Letter of March"]) expect(text).not.toContain(secret);
    expect(describeDataReceipt(a.receipt)).toMatchObject({ headline: `Northwind answered a request from ${PERSON} to see their data: 3 memories handed over`, notSearched: [] });
    // Neither the name nor a title reached the node.
    expect(h.sent.join("\n")).not.toContain("Quillfeather");
    expect(onDisk()).not.toContain("Quillfeather");
  });
});

describe("a request to delete a person's data", () => {
  it("removes the chosen memories, their ciphertext and the copies of it, and nothing else", async () => {
    const t = await office();
    takeSnapshot(h.db, snapshotDir(file), new Date("2026-12-20T03:00:00Z"));
    takeSnapshot(h.db, snapshotDir(file), new Date("2026-12-21T03:00:00Z"));
    const gone = [t.card, t.mail, t.minutes].map((m) => cipherOf(m.id));
    const kept = cipherOf(t.plain.id);
    expect(gone.every((c) => onDisk().includes(c.slice(20, 80)))).toBe(true);
    const { org, origin, request } = await open(t.sam, "delete");
    const found = await requests.searchPerson(t.sam.b.api, org, request);
    const a = await requests.answerRequest(t.sam.b.api, t.sam.vault, org, origin, request, found, new Set([t.card.id, t.mail.id, t.minutes.id]));
    expect(a.receipt.body).toMatchObject({ kind: "delete", chosen: 3, file: null });
    expect((h.db.prepare("SELECT id FROM org_memories ORDER BY id").all() as { id: string }[]).map((r) => r.id)).toEqual([t.other.id, t.plain.id].sort());
    const disk = onDisk();
    for (const c of gone) expect(disk).not.toContain(c.slice(20, 80));
    expect(disk).toContain(kept.slice(20, 80));
    for (const f of readdirSync(snapshotDir(file))) {
      const copy = new DatabaseSync(path.join(snapshotDir(file), f), { readOnly: true });
      expect((copy.prepare("SELECT COUNT(*) AS n FROM org_memories").get() as { n: number }).n).toBe(2);
      expect((copy.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check).toBe("ok");
      copy.close();
    }
    const steps = (await orgs.loadLog(t.sam.b.api, t.orgId)).entries.map((e) => e.step);
    expect(steps.slice(0, 6)).toEqual(["erased", "deleted", "deleted", "searched", "searched", "request"]);

    // Once: the same signed answer again, or a new one for the same request, does nothing.
    expect(await status(requests.answerRequest(t.sam.b.api, t.sam.vault, org, origin, request, found, new Set([t.other.id])))).toBe("409 closed");
    expect(count(h.db, "SELECT COUNT(*) AS n FROM org_memories")).toBe(2);
  });

  it("gives a receipt anyone checks without an account, against the hour's published root", async () => {
    const t = await office();
    const { org, origin, request } = await open(t.sam, "delete");
    const found = await requests.searchPerson(t.sam.b.api, org, request);
    const { receipt } = await requests.answerRequest(t.sam.b.api, t.sam.vault, org, origin, request, found, new Set([t.card.id]));
    const text = JSON.stringify(receipt, null, 2);
    const c = checkDataReceipt(parseDataReceipt(text));
    expect(c.checks.map((x) => [x.name, x.ok])).toEqual([["signature", true], ["names", true], ["line", true]]);
    const proof = () => h.raw("GET", `seals/${receipt.line.hour}/proof?leaf=${c.leaf}`);
    expect((await proof()).status).toBe(404);
    const [seal] = sealPending(h.db, Date.now() + 2 * 3600_000);
    const r = await proof();
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ hour: receipt.line.hour, root: seal.root });
    // Any change shows: the count, the name, a folder said to be searched, or a line of another request.
    const change = (fn: (x: typeof receipt) => void) => {
      const x = JSON.parse(text) as typeof receipt;
      fn(x);
      return checkDataReceipt(x).ok;
    };
    expect(change(() => undefined)).toBe(true);
    expect(change((x) => { x.body.chosen = 2; })).toBe(false);
    expect(change((x) => { x.details.person = "Someone Else"; })).toBe(false);
    expect(change((x) => { x.body.folders[1].searched = !x.body.folders[1].searched; })).toBe(false);
    expect(change((x) => { x.line.subject = `${request.id}.${"0".repeat(64)}`; })).toBe(false);
    // Kept sealed for the owner and admins until they delete the name.
    const again = (await requests.loadRequests(t.ada.b.api, (await load(t.ada)).box, await orgOf(t.ada))).requests[0];
    expect(canonicalJson(again.receipt)).toBe(canonicalJson(receipt));
    await requests.forgetRequest(t.ada.b.api, t.orgId, request.id);
    const bare = (await requests.loadRequests(t.sam.b.api, (await load(t.sam)).box, await orgOf(t.sam))).requests[0];
    expect(bare).toMatchObject({ forgotten: true, person: null, receipt: null, chosen: 1 });
    expect(checkDataReceipt(parseDataReceipt(text)).ok).toBe(true);
  });

  it("says which folders could not be searched, and never counts them as covered", async () => {
    const t = await office();
    h.db.prepare("DELETE FROM org_folder_keys WHERE folder_id = ? AND member_id = ?").run(t.board, (await orgOf(t.sam)).me.id);
    const { org, origin, request } = await open(t.sam, "delete");
    const found = await requests.searchPerson(t.sam.b.api, org, request);
    expect(found.folders.find((f) => f.id === t.board)).toMatchObject({ searched: false, why: "Its key did not open with your vault key." });
    const { receipt } = await requests.answerRequest(t.sam.b.api, t.sam.vault, org, origin, request, found, new Set([t.card.id]));
    expect(describeDataReceipt(receipt).notSearched).toHaveLength(1);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM org_memories WHERE id = ?", t.minutes.id)).toBe(1);
  });

  it("deletes whole or not at all: a memory changed since the search stops it", async () => {
    const t = await office();
    const { org, origin, request } = await open(t.sam, "delete");
    const found = await requests.searchPerson(t.sam.b.api, org, request);
    await orgs.saveMemory(t.mia.b.api, await orgOf(t.mia), t.clients, { title: "Letter of March", body: "Now about something else." }, t.mail.id);
    expect(await status(requests.answerRequest(t.sam.b.api, t.sam.vault, org, origin, request, found, new Set([t.card.id, t.mail.id])))).toBe("409 changed");
    expect(count(h.db, "SELECT COUNT(*) AS n FROM org_memories")).toBe(5);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM org_log WHERE step IN ('erased', 'deleted')")).toBe(0);
    // A new search opens the memory as it stands now, and the answer goes through.
    const fresh = await requests.searchPerson(t.sam.b.api, org, request);
    await requests.answerRequest(t.sam.b.api, t.sam.vault, org, origin, request, fresh, new Set([t.card.id]));
    expect(count(h.db, "SELECT COUNT(*) AS n FROM org_memories")).toBe(4);
  });

  it("deletes nothing when a nightly copy cannot be cleaned", async () => {
    const t = await office();
    const snap = takeSnapshot(h.db, snapshotDir(file), new Date("2026-12-21T03:00:00Z"))!;
    const { org, origin, request } = await open(t.sam, "delete");
    const found = await requests.searchPerson(t.sam.b.api, org, request);
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const copy = path.join(snapshotDir(file), readdirSync(snapshotDir(file))[0]);
    expect(snap).toBeTruthy();
    chmodSync(copy, 0o400);
    chmodSync(snapshotDir(file), 0o500);
    expect(await status(requests.answerRequest(t.sam.b.api, t.sam.vault, org, origin, request, found, new Set([t.card.id])))).toBe("503 copies");
    chmodSync(snapshotDir(file), 0o700);
    chmodSync(copy, 0o600);
    quiet.mockRestore();
    expect(count(h.db, "SELECT COUNT(*) AS n FROM org_memories WHERE id = ?", t.card.id)).toBe(1);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM org_requests WHERE state = 'open'")).toBe(1);
    await requests.answerRequest(t.sam.b.api, t.sam.vault, org, origin, request, found, new Set([t.card.id]));
    expect(count(h.db, "SELECT COUNT(*) AS n FROM org_memories WHERE id = ?", t.card.id)).toBe(0);
  });

  it("also deletes the sealed text of a task that was handed over with an erased memory", async () => {
    const t = await office();
    const add = async (name: string) => {
      const made = await agents.createAgent(t.sam.b.api, t.sam.vault, { name, kind: "other", read: [], write: [], rules: { remember: true, recall: true, forget: true, handoff: true } });
      const data = await load(t.sam);
      await orgs.addAgent(t.sam.b.api, t.sam.vault, data.orgs[0], data.apps.find((a) => a.id === made.appId)!);
      const reader = readerFor(h, made.appKey);
      return { id: (await orgOf(t.sam)).members.find((m) => m.appId === made.appId)!.id, agent: new OrgAgent(reader.appSecret, (m, p, b) => reader.request(m, p, b)) };
    };
    const one = await add("One");
    const two = await add("Two");
    await fleets.saveFleet(t.sam.b.api, await orgOf(t.sam), { name: "Desk", agents: [one.id, two.id], folders: [t.clients] });
    await one.agent.search("contact");
    await one.agent.handOff({ to: "Two", task: "Ring her", memories: [t.card.id] });
    await one.agent.handOff({ to: "Two", task: "Check the hours", memories: [t.plain.id] });
    const { org, origin, request } = await open(t.sam, "delete");
    const found = await requests.searchPerson(t.sam.b.api, org, request);
    const a = await requests.answerRequest(t.sam.b.api, t.sam.vault, org, origin, request, found, new Set([t.card.id]));
    expect(a.tasks).toBe(1);
    expect((await two.agent.handoffs()).waiting.map((w) => w.task)).toEqual(["Check the hours"]);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM org_handoffs WHERE sealed = ''")).toBe(1);
  });
});

describe("a false answer", () => {
  /** Signs whatever it is told to, as a modified browser of an owner or admin could. */
  async function forge(t: Awaited<ReturnType<typeof office>>, p: Person, r: Awaited<ReturnType<typeof open>>, over: { folders?: DataReceiptFolder[]; items?: OrgRequestItem[]; send?: OrgRequestItem[]; org?: string; body?: Record<string, unknown>; key?: Person } = {}) {
    const items = over.items ?? [];
    const signed = signDataReceipt(
      await vaultSigningKey((over.key ?? p).vault.raw),
      { requestId: r.request.id, orgId: r.org.id, origin: r.origin, kind: r.request.kind, by: r.org.me.id, openedAt: r.request.openedAt, signedAt: new Date().toISOString(), file: null, items: orgRequestItemsHash(items), folders: over.folders ?? [], ...over.body } as Parameters<typeof signDataReceipt>[1],
      { organisation: "Northwind", person: PERSON, by: "Sam", folders: [] },
    );
    const managers = r.org.members.filter((m) => m.kind === "vault" && (m.role === "owner" || m.role === "admin"));
    return status(p.b.api.post(`orgs/${over.org ?? r.org.id}/requests/${r.request.id}/answer`, { body: signed.body, signature: signed.signature, items: over.send ?? items, names: sealForManagers(r.org.id, r.request.id, managers, signed.details) }));
  }
  const none = (id: string): DataReceiptFolder => ({ id, searched: false, at: null, memories: 0, unopened: 0, found: 0, chosen: 0 });
  const itemOf = (m: { id: string; folderId: string }): OrgRequestItem => {
    const r = h.db.prepare("SELECT head, body FROM org_memories WHERE id = ?").get(m.id) as { head: string; body: string };
    return { folderId: m.folderId, id: m.id, hash: orgMemoryHash(r) };
  };

  it("is refused by the node, whatever it claims, and changes nothing", async () => {
    const t = await office();
    const r = await open(t.sam, "delete");
    const at = new Date().toISOString();
    // Folders nobody fetched.
    expect(await forge(t, t.sam, r, { folders: [{ ...none(t.clients), searched: true, at, memories: 4 }, none(t.board)] })).toBe("400 invalid");
    const served = await t.sam.b.api.post<{ at: string; memories: unknown[] }>(`orgs/${t.orgId}/requests/${r.request.id}/search`, { folderId: t.clients });
    const clients = { ...none(t.clients), searched: true, at: served.at, memories: 4, found: 1, chosen: 1 };
    // More memories than there were, another time, a folder left out, one added.
    expect(await forge(t, t.sam, r, { folders: [{ ...clients, memories: 9, found: 0, chosen: 0 }, none(t.board)] })).toBe("400 invalid");
    expect(await forge(t, t.sam, r, { folders: [{ ...clients, at, found: 0, chosen: 0 }, none(t.board)] })).toBe("400 invalid");
    expect(await forge(t, t.sam, r, { folders: [clients], items: [itemOf(t.card)] })).toBe("409 changed");
    expect(await forge(t, t.sam, r, { folders: [clients, none(t.board), none("made-up-folder")], items: [itemOf(t.card)] })).toBe("409 changed");
    // A count without the memories behind it, another list than the signed one, a memory that is not in that folder.
    expect(await forge(t, t.sam, r, { folders: [clients, none(t.board)] })).toBe("400 invalid");
    expect(await forge(t, t.sam, r, { folders: [clients, none(t.board)], items: [itemOf(t.card)], send: [itemOf(t.plain)] })).toBe("400 invalid");
    expect(await forge(t, t.sam, r, { folders: [clients, none(t.board)], items: [{ ...itemOf(t.minutes), folderId: t.clients }] })).toBe("409 changed");
    // In someone else's name, under another key, for another kind, time or site.
    expect(await forge(t, t.sam, r, { folders: [clients, none(t.board)], items: [itemOf(t.card)], key: t.ada })).toBe("400 bad_signature");
    for (const body of [{ by: (await orgOf(t.ada)).me.id }, { openedAt: "2020-01-01T00:00:00.000Z" }, { origin: "https://elsewhere.example" }, { kind: "see", file: "0".repeat(64) }, { requestId: "another-request" }]) {
      expect(await forge(t, t.sam, r, { folders: [clients, none(t.board)], items: [itemOf(t.card)], body })).toBe("400 invalid");
    }
    // What Ada was served does not stand for a search by Sam, and the other way round.
    const ada = { ...r, org: await orgOf(t.ada) };
    expect(await forge(t, t.ada, ada, { folders: [clients, none(t.board)], items: [itemOf(t.card)] })).toBe("400 invalid");
    expect(count(h.db, "SELECT COUNT(*) AS n FROM org_memories")).toBe(5);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM org_log WHERE step IN ('erased', 'deleted', 'exported')")).toBe(0);
    // The honest one passes.
    expect(await forge(t, t.sam, r, { folders: [clients, none(t.board)], items: [itemOf(t.card)] })).toBe(200);
  });

  it("does not reach across organisations, and a member who is not an admin gets nowhere", async () => {
    const t = await office();
    const hers = await orgs.createOrg(t.mia.b.api, t.mia.data, "Fabrikam", "Mia");
    const own = await orgs.createFolder(t.mia.b.api, await orgOf(t.mia, hers), "Hers", OPEN);
    const r = await open(t.mia, "delete", [], hers);
    const served = await t.mia.b.api.post<{ at: string }>(`orgs/${hers}/requests/${r.request.id}/search`, { folderId: own });
    // Sam's memory, named as if it were in Mia's folder, and Sam's folder under her request.
    expect(await forge(t, t.mia, r, { folders: [{ ...none(own), searched: true, at: served.at, memories: 0 }], items: [] , body: {} })).toBe(200);
    const q = await open(t.mia, "delete", [], hers);
    expect(await status(t.mia.b.api.post(`orgs/${hers}/requests/${q.request.id}/search`, { folderId: t.clients }))).toBe("404 no_folder");
    expect(await forge(t, t.mia, q, { folders: [{ ...none(own), searched: false }, { ...none(t.clients) }], items: [] })).toBe("409 changed");
    const sams = await open(t.sam, "delete");
    expect(await status(t.mia.b.api.post(`orgs/${hers}/requests/${sams.request.id}/search`, { folderId: own }))).toBe("404 no_request");
    // In Sam's organisation she is a member.
    const org = await orgOf(t.mia, t.orgId);
    expect(await status(requests.openRequest(t.mia.b.api, org, "delete", { name: PERSON, also: [] }))).toBe("403 role");
    for (const p of [`requests/${sams.request.id}/search`, `requests/${sams.request.id}/withdraw`, `requests/${sams.request.id}/forget`]) expect(await status(t.mia.b.api.post(`orgs/${t.orgId}/${p}`, { folderId: t.clients }))).toBe("403 role");
    expect(await status(t.mia.b.api.get(`orgs/${t.orgId}/requests`))).toBe("403 role");
    expect(await forge(t, t.mia, { ...sams, org }, { folders: [] })).toBe("403 role");
    expect(count(h.db, "SELECT COUNT(*) AS n FROM org_memories")).toBe(5);
  });

  it("is refused once the request was withdrawn, or the admin is no longer one", async () => {
    const t = await office();
    const r = await open(t.ada, "delete");
    const found = await requests.searchPerson(t.ada.b.api, r.org, r.request);
    await orgs.change(t.sam.b.api, await orgOf(t.sam), { roles: [{ id: r.org.me.id, role: "member" }] });
    expect(await status(requests.answerRequest(t.ada.b.api, t.ada.vault, r.org, r.origin, r.request, found, new Set([t.card.id])))).toBe("403 role");
    await requests.withdrawRequest(t.sam.b.api, t.orgId, r.request.id);
    expect(await status(requests.withdrawRequest(t.sam.b.api, t.orgId, r.request.id))).toBe("409 closed");
    expect(await status(t.sam.b.api.post(`orgs/${t.orgId}/requests/${r.request.id}/search`, { folderId: t.clients }))).toBe("409 closed");
    expect(count(h.db, "SELECT COUNT(*) AS n FROM org_memories")).toBe(5);
    expect((h.db.prepare("SELECT names FROM org_requests").get() as { names: string }).names).toBe("{}");
  });
});
