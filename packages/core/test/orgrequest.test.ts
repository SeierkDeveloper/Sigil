import { describe, expect, it } from "vitest";
import {
  assembleDataReceipt,
  canonicalJson,
  checkDataReceipt,
  cleanOrgPerson,
  dataExportFile,
  dataFileHash,
  dataReceiptHash,
  describeDataReceipt,
  isDataReceiptBody,
  matchOrgPerson,
  newBoxKeyPair,
  encodeBoxPublicKey,
  openAsManager,
  orgMemoryHash,
  orgRequestItemsHash,
  parseDataReceipt,
  randomBytes,
  sealForManagers,
  signDataReceipt,
  vaultSigningKey,
  verifyDataReceipt,
  type DataReceiptFolder,
  type DataReceiptLine,
  type OrgPerson,
} from "../src/index";

const memory = (title: string, body = "", tags: string[] = []) => ({ title, body, tags, source: { kind: "note" as const } });
const person: OrgPerson = { name: "Zoë Marsh", also: ["zoe@marsh.example", "070 555 01 23"] };

describe("looking for a person", () => {
  it("finds the whole name whatever its case, accents and spacing", () => {
    for (const m of [memory("Call with ZOE MARSH"), memory("x", "met Zoë\n  Marsh today"), memory("x", "", ["zoe-marsh"]), memory("x", "Write to zoe@marsh.example."), memory("x", "Ring 0705550123"), memory("x", "Ring 070-555 01.23 now")]) {
      expect(matchOrgPerson(person, m)?.strength).toBe("exact");
    }
  });

  it("marks one word of the name as possible only, and does not match inside other words", () => {
    expect(matchOrgPerson(person, memory("Zoe from accounts"))).toMatchObject({ strength: "possible", term: "Zoë" });
    expect(matchOrgPerson(person, memory("The marshes in spring"))).toBeNull();
    expect(matchOrgPerson(person, memory("Order 9070555012345"))).toMatchObject({ strength: "possible", term: "070 555 01 23" });
    expect(matchOrgPerson(person, memory("x", "Ring +99 70 555 01 23"))).toMatchObject({ strength: "possible" });
    expect(matchOrgPerson(person, memory("Order 9070555012345", "Zoë Marsh"))).toMatchObject({ strength: "exact", term: "Zoë Marsh" });
    expect(matchOrgPerson(person, memory("Nothing here"))).toBeNull();
  });

  it("shows the words around what it found", () => {
    const hit = matchOrgPerson(person, memory("Notes", `${"before ".repeat(30)}then Zoë Marsh said yes ${"after ".repeat(30)}`))!;
    expect(hit.excerpt).toContain("then Zoë Marsh said yes");
    expect(hit.excerpt.startsWith("...") && hit.excerpt.endsWith("...")).toBe(true);
    expect(hit.excerpt.length).toBeLessThan(160);
  });

  it("wants a name, and drops what is too short to look for", () => {
    expect(() => cleanOrgPerson({ name: " ", also: [] })).toThrow();
    expect(cleanOrgPerson({ name: "  Zoë   Marsh ", also: ["", "zm", "zoe@marsh.example", "zoe@marsh.example"] })).toEqual({ name: "Zoë Marsh", also: ["zoe@marsh.example"] });
  });

  it("is sealed to each manager, for that request and member only", () => {
    const one = newBoxKeyPair();
    const two = newBoxKeyPair();
    const boxes = sealForManagers("org-000001", "request-01", [{ id: "member-one", publicKey: encodeBoxPublicKey(one.publicKey) }, { id: "member-two", publicKey: encodeBoxPublicKey(two.publicKey) }], person);
    expect(JSON.stringify(boxes)).not.toContain("Marsh");
    expect(openAsManager<OrgPerson>(one, "org-000001", "request-01", "member-one", boxes[0].sealed)).toEqual(person);
    expect(() => openAsManager(two, "org-000001", "request-01", "member-one", boxes[0].sealed)).toThrow();
    expect(() => openAsManager(one, "org-000001", "request-02", "member-one", boxes[0].sealed)).toThrow();
  });
});

async function receipt() {
  const key = await vaultSigningKey(randomBytes(32));
  const items = [{ folderId: "folder-one", id: "memory-one", hash: orgMemoryHash({ head: "h", body: "b" }) }];
  const folders: DataReceiptFolder[] = [
    { id: "folder-one", searched: true, at: "2026-12-22T10:00:00.000Z", memories: 5, unopened: 1, found: 2, chosen: 1 },
    { id: "folder-two", searched: false, at: null, memories: 0, unopened: 0, found: 0, chosen: 0 },
  ];
  const input = { requestId: "request-01", orgId: "org-000001", origin: "https://sigil.example", kind: "delete" as const, by: "member-one", openedAt: "2026-12-22T09:00:00.000Z", signedAt: "2026-12-22T10:01:00.000Z", folders, items: orgRequestItemsHash(items), file: null };
  const names = { organisation: "Northwind", person: "Zoë Marsh", by: "Sam", folders: [{ id: "folder-one", name: "Clients" }, { id: "folder-two", name: "Board" }] };
  const signed = signDataReceipt(key, input, names);
  const line: DataReceiptLine = { id: "line-00001", orgId: "org-000001", memberId: "member-one", actor: "vault", step: "erased", folderId: null, subject: `request-01.${dataReceiptHash(signed.body, signed.signature)}`, count: 1, at: "2026-12-22T10:01:01.000Z", salt: "ab".repeat(32), hour: 495000 };
  return { key, input, names, signed, line, file: assembleDataReceipt(signed.body, signed.signature, signed.details, line) };
}

describe("a receipt", () => {
  it("checks from the file alone and says plainly what was and was not covered", async () => {
    const { file } = await receipt();
    const r = parseDataReceipt(JSON.stringify(file, null, 2));
    expect(checkDataReceipt(r).ok).toBe(true);
    expect(describeDataReceipt(r)).toEqual({
      headline: "Northwind answered a request from Zoë Marsh to have their data deleted: 1 memory deleted",
      searched: ["Clients: 5 memories, 2 found, 1 deleted, 1 did not open and was not searched"],
      notSearched: ["Board"],
    });
  });

  it("does not check once a number, a name, a folder, the signer or its line is another", async () => {
    const { file } = await receipt();
    const failing = (fn: (x: typeof file) => void) => {
      const x = structuredClone(file);
      fn(x);
      return checkDataReceipt(x).checks.filter((c) => !c.ok).map((c) => c.name);
    };
    expect(failing((x) => (x.body.folders[0].memories = 500))).toContain("signature");
    expect(failing((x) => (x.body.kind = "see"))).toContain("signature");
    expect(failing((x) => (x.details.person = "Someone"))).toEqual(["names"]);
    expect(failing((x) => x.details.folders.pop())).toEqual(["names"]);
    expect(failing((x) => (x.line.count = 9))).toEqual(["line"]);
    expect(failing((x) => (x.line.step = "exported"))).toEqual(["line"]);
    expect(failing((x) => (x.line.orgId = "org-000002"))).toEqual(["line"]);
    const other = await receipt();
    expect(failing((x) => (x.signature = other.file.signature))).toEqual(["signature", "line"]);
  });

  it("cannot be signed or read with numbers that do not agree", async () => {
    const { key, input, names, signed } = await receipt();
    const wrong = (f: Partial<DataReceiptFolder>, i = 0) => () => signDataReceipt(key, { ...input, folders: input.folders.map((x, k) => (k === i ? { ...x, ...f } : x)) }, names);
    expect(wrong({ chosen: 3 })).toThrow();
    expect(wrong({ found: 5 })).toThrow();
    expect(wrong({ memories: 3 }, 1)).toThrow();
    expect(wrong({ at: null })).toThrow();
    expect(verifyDataReceipt(signed.body, signed.signature)).not.toBeNull();
    expect(verifyDataReceipt(`${signed.body} `, signed.signature)).toBeNull();
    const body = JSON.parse(signed.body);
    expect(isDataReceiptBody({ ...body, chosen: 2 })).toBe(false);
    expect(isDataReceiptBody({ ...body, note: "deleted everywhere" })).toBe(false);
    expect(verifyDataReceipt(canonicalJson({ ...body, note: "x" }), signed.signature)).toBeNull();
  });

  it("refuses a file that is not one", () => {
    expect(() => parseDataReceipt("{}")).toThrow();
    expect(() => parseDataReceipt('{"format":"sigil-data-receipt","version":2}')).toThrow();
  });
});

describe("the list of memories", () => {
  it("has one hash whatever its order, and no memory twice", () => {
    const hash = "0".repeat(64);
    const x = { folderId: "folder-one", id: "memory-one", hash };
    const y = { folderId: "folder-one", id: "memory-two", hash };
    expect(orgRequestItemsHash([x, y])).toBe(orgRequestItemsHash([y, x]));
    expect(orgRequestItemsHash([x])).not.toBe(orgRequestItemsHash([{ ...x, folderId: "folder-two" }]));
    expect(() => orgRequestItemsHash([x, x])).toThrow();
    expect(orgMemoryHash({ head: "a", body: "b" })).not.toBe(orgMemoryHash({ head: "a\nb", body: "" }));
  });
});

describe("the file for the person", () => {
  it("shows text as text: nothing in a memory becomes part of the page", () => {
    const html = dataExportFile({ organisation: "North <b>", person: "Zoë", madeAt: "2026-12-22T10:00:00.000Z", notSearched: ["Board"], memories: [{ title: "<script>alert(1)</script>", body: 'a & b "c"', tags: ["<i>"], createdAt: "2026-01-01T00:00:00Z", editedAt: "2026-01-02T00:00:00Z", folder: "Clients" }] });
    expect(html).not.toMatch(/<script|<b>|<i>/);
    expect(html).toContain("Folders that were not searched: Board.");
    expect(html).toContain("default-src 'none'");
    expect(dataFileHash(html)).toBe(dataFileHash(new TextEncoder().encode(html)));
  });
});
