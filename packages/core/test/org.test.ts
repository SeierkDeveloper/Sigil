// Organisations: the two layers of keys, the tags that bind members and
// folder rules to the organisation key, who holds a folder's key under each
// role, what a change of people or rules asks for, and the leaf of a line in
// the organisation's read log.

import { describe, expect, it } from "vitest";
import {
  agentBoxPair,
  agentPublicKey,
  buildMemory,
  cleanOrgAccess,
  createOrg,
  DecryptError,
  decryptMemory,
  DEFAULT_ORG_ACCESS,
  encodeBoxPublicKey,
  encryptMemory,
  fromHex32,
  isOrgAccess,
  isOrgRole,
  leafHash,
  merkleProof,
  merkleRoot,
  newBoxKeyPair,
  newOrgFolder,
  openOrgFolder,
  openOrgFolderKey,
  openOrgKey,
  openOrgLabel,
  openOrgMeta,
  orgAccessFor,
  orgAccessTag,
  orgAccessText,
  orgChangePlan,
  orgKeyHolders,
  orgLogLeaf,
  orgLogLeafData,
  orgManages,
  orgMemberTag,
  randomBytes,
  rotateOrg,
  rotateOrgFolder,
  sealForOrgMember,
  sealOrgLabel,
  untrustedOrgMembers,
  verifyOrgAccessTag,
  verifyOrgMemberTag,
  verifyProof,
  hex32,
  type BoxKeyPair,
  type OrgFolderAccess,
  type OrgLogFields,
  type OrgMember,
  type OrgShape,
} from "../src/index";

const CANARY = "CANARY-org-core-3fa1";
const ORG = "org-northwind-0001";

const pub = (pair: BoxKeyPair) => encodeBoxPublicKey(pair.publicKey);
const person = (id: string, role: OrgMember["role"], pair = newBoxKeyPair()): OrgMember & { pair: BoxKeyPair } => ({ id, kind: "vault", publicKey: pub(pair), role, owner: null, pair });
const agentOf = (id: string, owner: string, secret = randomBytes(32)): OrgMember & { pair: BoxKeyPair } => ({ id, kind: "agent", publicKey: agentPublicKey(secret), role: "agent", owner, pair: agentBoxPair(secret) });
const bare = ({ pair: _pair, ...m }: OrgMember & { pair: BoxKeyPair }): OrgMember => m;

function team() {
  const sam = person("member-sam-0001", "owner");
  const ada = person("member-ada-0001", "admin");
  const mia = person("member-mia-0001", "member");
  const rob = person("member-rob-0001", "reader");
  const bot = agentOf("member-bot-0001", mia.id);
  const robBot = agentOf("member-rbt-0001", rob.id);
  return { sam, ada, mia, rob, bot, robBot, all: [sam, ada, mia, rob, bot, robBot] };
}

const OPEN: OrgFolderAccess = { member: "write", reader: "read", agent: "read" };
const STAFF: OrgFolderAccess = { member: "write", reader: "none", agent: "none" };
const BOARD: OrgFolderAccess = { member: "none", reader: "none", agent: "none" };

describe("roles and folder rules", () => {
  it("gives owners and admins every folder, and everyone else what the folder's rule says", () => {
    const t = team();
    const members = t.all.map(bare);
    const rows = (a: OrgFolderAccess) => Object.fromEntries(t.all.map((m) => [m.id.slice(7, 10), orgAccessFor(a, m, members)]));
    expect(rows(OPEN)).toEqual({ sam: "write", ada: "write", mia: "write", rob: "read", bot: "read", rbt: "read" });
    expect(rows(STAFF)).toEqual({ sam: "write", ada: "write", mia: "write", rob: "none", bot: "none", rbt: "none" });
    expect(rows(BOARD)).toEqual({ sam: "write", ada: "write", mia: "none", rob: "none", bot: "none", rbt: "none" });
  });

  it("never gives an agent more than the vault it belongs to", () => {
    const t = team();
    const members = t.all.map(bare);
    const agentsWrite: OrgFolderAccess = { member: "read", reader: "read", agent: "write" };
    // Agents may write, but Mia only reads, so her agent only reads; Rob's too.
    expect(orgAccessFor(agentsWrite, t.bot, members)).toBe("read");
    expect(orgAccessFor(agentsWrite, t.robBot, members)).toBe("read");
    // An agent whose vault is not a member opens nothing.
    expect(orgAccessFor(agentsWrite, { ...bare(t.bot), owner: "member-nobody-01" }, members)).toBe("none");
    expect(orgAccessFor(agentsWrite, { ...bare(t.bot), owner: null }, members)).toBe("none");
    // An agent entry cannot carry a person's role, and a person's entry cannot be an agent.
    expect(orgAccessFor(OPEN, { ...bare(t.bot), role: "admin" }, members)).toBe("none");
    expect(orgAccessFor(OPEN, { ...bare(t.mia), role: "agent" }, members)).toBe("none");
  });

  it("cleans a rule to exactly what a rule can say", () => {
    expect(cleanOrgAccess({ member: "write", reader: "write", agent: "admin", extra: 1 })).toEqual({ member: "write", reader: "none", agent: "none" });
    expect(cleanOrgAccess(null)).toEqual({ member: "none", reader: "none", agent: "none" });
    expect(isOrgAccess(DEFAULT_ORG_ACCESS)).toBe(true);
    expect(isOrgAccess({ member: "write", reader: "write", agent: "none" })).toBe(false);
    expect(isOrgAccess({ member: "write", reader: "read" })).toBe(false);
    expect(isOrgAccess({ member: "write", reader: "read", agent: "none", owner: "none" })).toBe(false);
    expect(orgAccessText(OPEN)).toBe("member=write;reader=read;agent=read");
    expect(isOrgRole("reader")).toBe(true);
    expect(isOrgRole("write")).toBe(false);
    expect([orgManages("owner"), orgManages("admin"), orgManages("member"), orgManages("reader"), orgManages("agent")]).toEqual([true, true, false, false, false]);
  });
});

describe("what a change asks for", () => {
  const shape = (members: OrgMember[], folders: OrgShape["folders"]): OrgShape => ({ members, folders });
  const FOLDERS = [
    { id: "folder-open-0001", access: OPEN },
    { id: "folder-staff-001", access: STAFF },
    { id: "folder-board-001", access: BOARD },
  ];

  it("names who holds each folder's key", () => {
    const t = team();
    const s = shape(t.all.map(bare), FOLDERS);
    expect(orgKeyHolders(s, "folder-open-0001")).toEqual(t.all.map((m) => m.id));
    expect(orgKeyHolders(s, "folder-staff-001")).toEqual([t.sam.id, t.ada.id, t.mia.id]);
    expect(orgKeyHolders(s, "folder-board-001")).toEqual([t.sam.id, t.ada.id]);
    expect(orgKeyHolders(s, "folder-none-0001")).toEqual([]);
  });

  it("asks for a new key for every folder a removed member could read, and for a new organisation key", () => {
    const t = team();
    const before = shape(t.all.map(bare), FOLDERS);
    // Mia goes, and her agent with her.
    const after = shape(before.members.filter((m) => m.id !== t.mia.id && m.id !== t.bot.id), FOLDERS);
    expect(orgChangePlan(before, after)).toEqual({ rotate: ["folder-open-0001", "folder-staff-001"], seal: [], rekeyOrg: true });
  });

  it("asks for a new key when a lower role or a narrower rule takes a folder away, and only then", () => {
    const t = team();
    const before = shape(t.all.map(bare), FOLDERS);
    // Mia becomes read-only: she loses the staff folder, keeps the open one. Her agent is not touched (it had no staff key).
    const demoted = shape(before.members.map((m) => (m.id === t.mia.id ? { ...m, role: "reader" as const } : m)), FOLDERS);
    expect(orgChangePlan(before, demoted)).toEqual({ rotate: ["folder-staff-001"], seal: [], rekeyOrg: false });
    // Rob becomes a member: he gains the staff folder, nobody loses anything, so its key is sealed to him and stays.
    const promoted = shape(before.members.map((m) => (m.id === t.rob.id ? { ...m, role: "member" as const } : m)), FOLDERS);
    expect(orgChangePlan(before, promoted)).toEqual({ rotate: [], seal: [{ folderId: "folder-staff-001", memberId: t.rob.id }], rekeyOrg: false });
    // The open folder closes to agents: both agents lose it.
    const closed = shape(before.members, FOLDERS.map((f) => (f.id === "folder-open-0001" ? { ...f, access: { ...OPEN, agent: "none" as const } } : f)));
    expect(orgChangePlan(before, closed)).toEqual({ rotate: ["folder-open-0001"], seal: [], rekeyOrg: false });
    // The board folder opens to members and their agents: sealed to Mia and her agent, no new key.
    const opened = shape(before.members, FOLDERS.map((f) => (f.id === "folder-board-001" ? { ...f, access: { member: "read" as const, reader: "none" as const, agent: "read" as const } } : f)));
    expect(orgChangePlan(before, opened)).toEqual({ rotate: [], seal: [{ folderId: "folder-board-001", memberId: t.mia.id }, { folderId: "folder-board-001", memberId: t.bot.id }], rekeyOrg: false });
    // A change from read to write moves no key at all.
    const wider = shape(before.members, FOLDERS.map((f) => (f.id === "folder-open-0001" ? { ...f, access: { ...OPEN, agent: "write" as const } } : f)));
    expect(orgChangePlan(before, wider)).toEqual({ rotate: [], seal: [], rekeyOrg: false });
    expect(orgChangePlan(before, before)).toEqual({ rotate: [], seal: [], rekeyOrg: false });
  });

  it("takes a vault's agents down with its role", () => {
    const t = team();
    const agentsWrite = [{ id: "folder-staff-001", access: { member: "write" as const, reader: "none" as const, agent: "write" as const } }];
    const before = shape(t.all.map(bare), agentsWrite);
    expect(orgKeyHolders(before, "folder-staff-001")).toEqual([t.sam.id, t.ada.id, t.mia.id, t.bot.id]);
    const demoted = shape(before.members.map((m) => (m.id === t.mia.id ? { ...m, role: "reader" as const } : m)), agentsWrite);
    // Mia loses the folder, and so does her agent: one new key covers both.
    expect(orgKeyHolders(demoted, "folder-staff-001")).toEqual([t.sam.id, t.ada.id]);
    expect(orgChangePlan(before, demoted).rotate).toEqual(["folder-staff-001"]);
  });
});

describe("the organisation key", () => {
  it("is sealed to the owner, opens the name, and refuses another member's box or another organisation", async () => {
    const t = team();
    const made = await createOrg(ORG, { name: `Northwind ${CANARY}`, about: "Paper and ink." }, bare(t.sam));
    expect(made.meta).not.toContain(CANARY);
    const { raw, epoch } = openOrgKey(t.sam.pair, ORG, t.sam.id, made.owner.sealedKey);
    expect(epoch).toBe(1);
    expect(await openOrgMeta(raw, ORG, made.meta)).toEqual({ name: `Northwind ${CANARY}`, about: "Paper and ink." });
    expect(() => openOrgKey(t.ada.pair, ORG, t.sam.id, made.owner.sealedKey)).toThrow(DecryptError);
    expect(() => openOrgKey(t.sam.pair, ORG, t.ada.id, made.owner.sealedKey)).toThrow(DecryptError);
    expect(() => openOrgKey(t.sam.pair, "org-other-000001", t.sam.id, made.owner.sealedKey)).toThrow(DecryptError);
    await expect(openOrgMeta(raw, "org-other-000001", made.meta)).rejects.toThrow();
    await expect(createOrg(ORG, { name: "x" }, bare(t.ada))).rejects.toThrow("made by a vault, as its owner");
    await expect(createOrg(ORG, { name: "x" }, { ...bare(t.bot), role: "owner" })).rejects.toThrow("made by a vault, as its owner");
  });

  it("names members under the organisation key", async () => {
    const raw = randomBytes(32);
    const label = await sealOrgLabel(raw, ORG, "member-mia-0001", `Mia ${CANARY}`);
    expect(label).not.toContain(CANARY);
    expect(await openOrgLabel(raw, ORG, "member-mia-0001", label)).toBe(`Mia ${CANARY}`);
    await expect(openOrgLabel(raw, ORG, "member-rob-0001", label)).rejects.toThrow();
    await expect(openOrgLabel(randomBytes(32), ORG, "member-mia-0001", label)).rejects.toThrow();
  });

  it("binds a member's key, role and owner in a tag only key holders can make", async () => {
    const t = team();
    const raw = randomBytes(32);
    const tagged = await Promise.all(t.all.map(async (m) => ({ ...bare(m), tag: await orgMemberTag(raw, ORG, m) })));
    expect(await untrustedOrgMembers(raw, ORG, tagged)).toEqual([]);
    const mia = tagged.find((m) => m.id === t.mia.id)!;
    // A node that raised a role, swapped a key or moved an agent to another vault is caught.
    expect(await verifyOrgMemberTag(raw, ORG, { ...mia, role: "admin" }, mia.tag)).toBe(false);
    expect(await verifyOrgMemberTag(raw, ORG, { ...mia, publicKey: pub(newBoxKeyPair()) }, mia.tag)).toBe(false);
    const bot = tagged.find((m) => m.id === t.bot.id)!;
    expect(await verifyOrgMemberTag(raw, ORG, { ...bot, owner: t.sam.id }, bot.tag)).toBe(false);
    expect(await verifyOrgMemberTag(raw, "org-other-000001", mia, mia.tag)).toBe(false);
    expect(await verifyOrgMemberTag(randomBytes(32), ORG, mia, mia.tag)).toBe(false);
    expect(await verifyOrgMemberTag(raw, ORG, mia, "0".repeat(64))).toBe(false);
    const planted = { ...bare(person("member-eve-0001", "admin")), tag: "f".repeat(64) };
    expect(await untrustedOrgMembers(raw, ORG, [...tagged, planted])).toEqual(["member-eve-0001"]);
  });

  it("binds a folder's rule in a tag too", async () => {
    const raw = randomBytes(32);
    const tag = await orgAccessTag(raw, ORG, "folder-staff-001", STAFF);
    expect(await verifyOrgAccessTag(raw, ORG, "folder-staff-001", STAFF, tag)).toBe(true);
    expect(await verifyOrgAccessTag(raw, ORG, "folder-staff-001", OPEN, tag)).toBe(false);
    expect(await verifyOrgAccessTag(raw, ORG, "folder-board-001", STAFF, tag)).toBe(false);
    expect(await verifyOrgAccessTag(randomBytes(32), ORG, "folder-staff-001", STAFF, tag)).toBe(false);
    expect(await verifyOrgAccessTag(raw, ORG, "folder-staff-001", { ...STAFF, reader: "write" } as unknown as OrgFolderAccess, tag)).toBe(false);
  });

  it("makes everything again under a new key when someone is removed", async () => {
    const t = team();
    const first = await createOrg(ORG, { name: "Northwind" }, bare(t.sam));
    const stay = [t.sam, t.ada, t.rob].map((m) => ({ ...bare(m), label: m.id.slice(7, 10) }));
    const r = await rotateOrg(ORG, 2, { name: "Northwind" }, stay, [{ id: t.mia.id, label: `Mia ${CANARY}` }], [{ id: "folder-staff-001", access: STAFF }]);
    expect(r.epoch).toBe(2);
    expect(Buffer.from(r.raw).equals(Buffer.from(first.raw))).toBe(false);
    for (const m of [t.sam, t.ada, t.rob]) {
      const sealed = r.members.find((x) => x.id === m.id)!;
      expect(openOrgKey(m.pair, ORG, m.id, sealed.sealedKey)).toEqual({ raw: r.raw, epoch: 2 });
      expect(await verifyOrgMemberTag(r.raw, ORG, bare(m), sealed.tag)).toBe(true);
      expect(await verifyOrgMemberTag(first.raw, ORG, bare(m), sealed.tag)).toBe(false);
      expect(await openOrgLabel(r.raw, ORG, m.id, sealed.label)).toBe(m.id.slice(7, 10));
    }
    // Nothing is sealed to the one who left, and the old key opens none of it.
    expect(r.members.map((m) => m.id)).toEqual([t.sam.id, t.ada.id, t.rob.id]);
    await expect(openOrgMeta(first.raw, ORG, r.meta)).rejects.toThrow();
    // Their name stays readable for the read log, under the new key only.
    expect(JSON.stringify(r)).not.toContain(CANARY);
    expect(await openOrgLabel(r.raw, ORG, t.mia.id, r.former[0].label)).toBe(`Mia ${CANARY}`);
    await expect(openOrgLabel(first.raw, ORG, t.mia.id, r.former[0].label)).rejects.toThrow();
    expect(await verifyOrgAccessTag(r.raw, ORG, "folder-staff-001", STAFF, r.access[0].accessTag)).toBe(true);
  });
});

describe("a folder's key", () => {
  it("is sealed to exactly the members given, people and agents alike", async () => {
    const t = team();
    const made = await newOrgFolder(ORG, "folder-staff-001", `Contracts ${CANARY}`, [t.sam, t.mia, t.bot]);
    expect(made.meta).not.toContain(CANARY);
    expect(made.keys.map((k) => k.memberId)).toEqual([t.sam.id, t.mia.id, t.bot.id]);
    for (const m of [t.sam, t.mia, t.bot]) {
      const { raw, epoch } = openOrgFolderKey(m.pair, ORG, "folder-staff-001", m.id, made.keys.find((k) => k.memberId === m.id)!.sealedKey);
      expect(epoch).toBe(1);
      expect((await openOrgFolder("folder-staff-001", made.meta, raw)).name).toBe(`Contracts ${CANARY}`);
    }
    const miaBox = made.keys.find((k) => k.memberId === t.mia.id)!.sealedKey;
    // Another member's box does not open, nor does the same box moved to another folder or organisation.
    expect(() => openOrgFolderKey(t.rob.pair, ORG, "folder-staff-001", t.mia.id, miaBox)).toThrow(DecryptError);
    expect(() => openOrgFolderKey(t.mia.pair, ORG, "folder-board-001", t.mia.id, miaBox)).toThrow(DecryptError);
    expect(() => openOrgFolderKey(t.mia.pair, "org-other-000001", "folder-staff-001", t.mia.id, miaBox)).toThrow(DecryptError);
  });

  it("is replaced on a re-key: every memory encrypted again, the old key opening nothing new", async () => {
    const t = team();
    const made = await newOrgFolder(ORG, "folder-staff-001", "Contracts", [t.sam, t.mia, t.rob]);
    const old = await openOrgFolder("folder-staff-001", made.meta, made.raw);
    const memories = [buildMemory({ title: "Lease", body: `Signed in March. ${CANARY}` }, old.id), buildMemory({ title: "Supplier", body: "Net thirty." }, old.id)];
    const before = await Promise.all(memories.map((m) => encryptMemory(old, m)));
    const r = await rotateOrgFolder(ORG, old, 2, memories, [t.sam, t.rob]);
    expect(r).toMatchObject({ id: old.id, epoch: 2 });
    expect(r.keys.map((k) => k.memberId)).toEqual([t.sam.id, t.rob.id]);
    expect(JSON.stringify(r.memories) + r.meta).not.toContain(CANARY);
    const rob = openOrgFolderKey(t.rob.pair, ORG, old.id, t.rob.id, r.keys[1].sealedKey);
    expect(rob.epoch).toBe(2);
    const next = await openOrgFolder(old.id, r.meta, rob.raw);
    expect(next.name).toBe("Contracts");
    expect((await decryptMemory(next, r.memories[0])).body).toBe(`Signed in March. ${CANARY}`);
    // Mia kept the old key: it opens what she already had, and nothing written under the new one.
    expect((await decryptMemory(old, before[0])).title).toBe("Lease");
    await expect(decryptMemory(old, r.memories[0])).rejects.toThrow();
    await expect(openOrgFolder(old.id, r.meta, made.raw)).rejects.toThrow();
    await expect(rotateOrgFolder(ORG, old, 2, [buildMemory({ title: "x", body: "y" }, "folder-other-001")], [t.sam])).rejects.toThrow("from elsewhere");
  });

  it("carries the tag and the key for a new member in one step", async () => {
    const t = team();
    const raw = randomBytes(32);
    const sealed = await sealForOrgMember(raw, ORG, 3, bare(t.bot));
    expect(openOrgKey(t.bot.pair, ORG, t.bot.id, sealed.sealedKey)).toEqual({ raw, epoch: 3 });
    expect(await verifyOrgMemberTag(raw, ORG, bare(t.bot), sealed.tag)).toBe(true);
  });
});

describe("a line in the organisation's read log", () => {
  const entry: OrgLogFields = {
    id: "entry-0000000001",
    orgId: ORG,
    memberId: "member-bot-0001",
    actor: "agent",
    step: "read",
    folderId: "folder-open-0001",
    subject: "mem-lease-000001",
    count: 1,
    at: "2026-12-19T10:00:00.000Z",
    salt: "ab".repeat(32),
  };

  it("has a leaf anyone holding the line and its salt can recompute", () => {
    expect(orgLogLeafData(entry)).toBe(
      ["sigil-org-read-v1", ORG, "entry-0000000001", "member-bot-0001", "agent", "read", "folder-open-0001", "mem-lease-000001", "1", "2026-12-19T10:00:00.000Z", "ab".repeat(32)].join("\n"),
    );
    expect(orgLogLeaf(entry)).toBe(hex32(leafHash(orgLogLeafData(entry))));
    expect(orgLogLeaf(entry)).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it("changes with any field, so a line cannot be rewritten under the same leaf", () => {
    const leaf = orgLogLeaf(entry);
    const changes: Partial<OrgLogFields>[] = [
      { memberId: "member-mia-0001" },
      { actor: "vault" },
      { step: "index" },
      { folderId: "folder-staff-001" },
      { subject: "mem-other-000001" },
      { subject: null },
      { count: 2 },
      { at: "2026-12-19T10:00:01.000Z" },
      { salt: "cd".repeat(32) },
      { orgId: "org-other-000001" },
    ];
    for (const c of changes) expect(orgLogLeaf({ ...entry, ...c })).not.toBe(leaf);
  });

  it("stands in a Merkle tree next to other leaves and proves its place", () => {
    const leaves = [leafHash("a read in someone's own vault"), fromHex32(orgLogLeaf(entry)), leafHash("another"), fromHex32(orgLogLeaf({ ...entry, id: "entry-0000000002", step: "index", subject: null, count: 4 }))];
    const root = merkleRoot(leaves);
    expect(verifyProof(root, leaves[1], merkleProof(leaves, 1))).toBe(true);
    expect(verifyProof(root, fromHex32(orgLogLeaf({ ...entry, memberId: "member-mia-0001" })), merkleProof(leaves, 1))).toBe(false);
  });
});
