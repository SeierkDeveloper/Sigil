// `npm run seed:org`: writes a database file with an organisation at work, and
// prints the owner's recovery phrase and an agent's key. Two people, four
// agents, a fleet with budgets, handoffs, a read stopped by a budget, a paused
// agent and two open data requests. Every name in it is made up. The file goes
// to SIGIL_SEED_FILE (default web/.data-seed/sigil.db). Start a node on it with
// SIGIL_DATA_DIR=web/.data-seed and a port other than the usual one.

import { it } from "vitest";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { OrgAgent } from "@sigil/core";
import { harness, readerFor, signedUp } from "../test/helpers";
import * as ops from "../src/vault/ops";
import * as agents from "../src/vault/agentOps";
import * as orgs from "../src/vault/orgOps";
import * as fleets from "../src/vault/fleetOps";
import * as requests from "../src/vault/requestOps";

type Person = Awaited<ReturnType<typeof signedUp>>;

it("writes an organisation at work to a file", async () => {
  const file = path.resolve(process.env.SIGIL_SEED_FILE ?? path.join(import.meta.dirname, "../.data-seed/sigil.db"));
  mkdirSync(path.dirname(file), { recursive: true });
  for (const f of [file, `${file}-wal`, `${file}-shm`]) if (existsSync(f)) rmSync(f);
  const h = harness();
  const owner = await signedUp(h);
  const colleague = await signedUp(h);
  const load = (p: Person) => ops.loadVault(p.b.api, p.vault);
  const orgOf = async (p: Person) => (await load(p)).orgs[0];

  const orgId = await orgs.createOrg(owner.b.api, owner.data, "Fernhill Press", "Robin");
  await orgs.invitePerson(owner.b.api, await orgOf(owner), ops.vaultCode(colleague.data)!.code, "Alex", "member");
  await orgs.acceptOrg(colleague.b.api, orgId);

  const folder = async (name: string, agent: "write" | "read" | "none") => orgs.createFolder(owner.b.api, await orgOf(owner), name, { member: "write", reader: "read", agent });
  const catalogue = await folder("Catalogue", "write");
  const suppliers = await folder("Suppliers", "read");
  const readers = await folder("Letters from readers", "read");
  await folder("Board", "none");

  const org = await orgOf(owner);
  const write = (id: string, title: string, body: string, tags: string[] = []) => orgs.saveMemory(owner.b.api, org, id, { title, body, tags });
  const spring = await write(catalogue, "Spring list", "Six titles for spring. The field guide leads, the two novels follow in May, the poetry comes last.", ["spring"]);
  await write(catalogue, "Field guide, status", "Text is final. The maps on pages 40 to 52 wait for corrections.", ["spring", "maps"]);
  await write(catalogue, "House style", "Short sentences. Place names as the people who live there write them. No exclamation marks.");
  await write(suppliers, "Paper for the field guide", "Uncoated, 120 grams, ordered in rolls. Delivery takes three weeks from the order.", ["paper"]);
  await write(suppliers, "Binding", "Sewn, so the guide lies open on a table. The binder needs the sheets ten days before.");
  await write(readers, "Letter about the map on page 44", "Juniper Vale wrote in March: the footpath by the mill has moved, and the map still shows the old one. Answer to juniper.vale@example.org.");
  await write(readers, "Reading evening", "Forty chairs. Juniper Vale and Tobias Fenn read from their letters. Tobias asked for a seat near the door.");
  await write(readers, "Prize draw, spring", "Winners: Tobias Fenn, Juniper Vale, Imre Holt. Books were sent in April.");

  const rules = { remember: true, recall: true, forget: false, handoff: true };
  const agent = async (p: Person, name: string) => {
    const made = await agents.createAgent(p.b.api, p.vault, { name, kind: "other", read: [], write: [], rules });
    const data = await load(p);
    await orgs.addAgent(p.b.api, p.vault, data.orgs[0], data.apps.find((a) => a.id === made.appId)!);
    const reader = readerFor(h, made.appKey);
    return {
      key: made.appKey,
      id: (await orgOf(p)).members.find((m) => m.appId === made.appId)!.id,
      org: new OrgAgent(reader.appSecret, (method, path, body) => reader.request(method, path, body), () => name),
    };
  };
  const research = await agent(owner, "Research");
  const writer = await agent(owner, "Writer");
  const proof = await agent(owner, "Proofreader");
  const archive = await agent(colleague, "Archive");

  const fleet = await fleets.saveFleet(owner.b.api, await orgOf(owner), { name: "Spring list", agents: [research.id, writer.id, proof.id], folders: [catalogue, suppliers] });
  await fleets.setBudget(owner.b.api, orgId, { kind: "agents" }, { reads: 40, writes: 10 });
  await fleets.setBudget(owner.b.api, orgId, { kind: "agent", id: proof.id }, { reads: 3, writes: 2 });
  await fleets.setBudget(owner.b.api, orgId, { kind: "fleet", id: fleet.id }, { reads: 90, writes: 20 });

  const found = await research.org.search("paper");
  await research.org.read(found.slice(0, 2).map((m) => m.id));
  const note = await research.org.write({ title: "Order dates for the field guide", body: "Paper takes three weeks and the binder needs the sheets ten days before. Order by the first week of February.", folder: "Catalogue", tags: ["spring"] });
  await research.org.handOff({ to: "Writer", task: "Write the page about the field guide for the spring list. The dates are in the note, the order of the titles in the list.", memories: [note.id, spring.id] });
  const [task] = (await writer.org.handoffs()).waiting;
  await writer.org.answer(task.id, true);
  await writer.org.read(task.memories.map((m) => m.id));
  const page = await writer.org.write({ title: "Field guide, page for the spring list", body: "A guide to carry in a coat pocket and open on a table. Sewn, with twelve new maps.", folder: "Catalogue", tags: ["spring"] });
  await writer.org.handOff({ to: "Proofreader", task: "Read the page against the house style before Friday.", memories: [page.id] });
  // Two listings and one memory are its three reads; the next one is refused.
  await proof.org.search("house style");
  await proof.org.read([page.id]);
  await proof.org.read([spring.id]).catch(() => undefined);
  await fleets.pauseAgent(owner.b.api, orgId, archive.id, true);
  await archive.org.search("letters").catch(() => undefined);

  await requests.openRequest(owner.b.api, await orgOf(owner), "see", { name: "Juniper Vale", also: ["juniper.vale@example.org"] });
  await requests.openRequest(owner.b.api, await orgOf(owner), "delete", { name: "Tobias Fenn", also: [] });

  h.db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  process.stdout.write(`\nWrote the organisation to ${file}\n\nRecovery phrase of its owner:\n${owner.phrase}\n\nKey of its agent Research:\n${research.key}\n`);
});
