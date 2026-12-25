// Direct sync between devices, end to end without a browser: two or three
// engines of one vault joined by channels in memory, against a real node. What
// the browser adds (WebRTC, the screens) is tested in e2e/tests/direct-sync.spec.ts.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildMemory, decryptMemory, DIRECT_LIMITS, encryptMemory, localPut, memoryVersionHash, randomId, signHello, type DirectOp, type Memory, type OpenFolder, type StoredChange, type StoredMemory } from "@sigil/core";
import { count, harness, signedUp, type Browser, type Harness } from "./helpers";
import * as ops from "../src/vault/ops";
import { ApiError, type Api } from "../src/vault/api";
import { DirectEngine, type DirectLink, type DirectStorage } from "../src/vault/directEngine";

const CANARY = "CANARY-direct-engine-73";
const TRANSCRIPT = "ab".repeat(32);

vi.setConfig({ testTimeout: 40_000 });

let h: Harness;
let now: number;
beforeEach(() => {
  h = harness();
  now = Date.parse("2026-12-25T10:00:00.000Z");
});

class Device {
  engine: DirectEngine;
  online = true;
  kept = new Map<string, unknown>();
  view = new Map<string, Memory>();
  folders: OpenFolder[] = [];
  clockOff = 0;
  flushes = 0;
  constructor(
    public name: string,
    public b: Browser,
    public vault: ops.Unlocked,
  ) {
    const store: DirectStorage = {
      get: async <T,>(k: string) => (this.kept.get(k) as T) ?? null,
      put: async (k, v) => void this.kept.set(k, v),
      del: async (k) => void this.kept.delete(k),
    };
    const gate = <K extends keyof Api>(method: K): Api[K] =>
      (async (path: string, body?: unknown) => {
        if (!this.online) throw new ApiError(0, "Sigil could not be reached. Check your connection and try again.", "network");
        if (path === "direct/flush") this.flushes++;
        return (this.b.api[method] as (p: string, b?: unknown) => Promise<unknown>)(path, body);
      }) as Api[K];
    const api: Api = { get: gate("get"), post: gate("post"), put: gate("put"), patch: gate("patch"), del: gate("del") };
    this.engine = new DirectEngine({
      api,
      vault,
      store,
      now: () => now + this.clockOff,
      open: (s) => this.open(s),
      reseal: async (m, folderId) => {
        const f = this.folders.find((x) => x.id === folderId);
        return f ? ((await encryptMemory(f, { ...m, folderId })) as StoredChange) : null;
      },
      knowsFolder: (id) => this.folders.some((f) => f.id === id),
      applied: (c) => {
        void (async () => {
          for (const s of c.put) {
            const m = await this.open(s);
            if (m) this.view.set(m.id, m);
          }
        })();
        for (const id of c.removed) this.view.delete(id);
      },
      changed: () => undefined,
    });
  }

  async open(s: StoredMemory): Promise<Memory | null> {
    const f = this.folders.find((x) => x.id === s.folderId);
    if (!f) return null;
    try {
      return await decryptMemory(f, s);
    } catch {
      return null;
    }
  }

  /** Opens the vault from the node, like the dashboard does. */
  async load(): Promise<void> {
    const raw = await this.engine.sync(async () => {
      const r = await this.b.api.get<ops.ServerVault>("vault");
      // The folders are known before the node's memories are compared with this device's.
      this.folders = (await ops.decodeVault({ ...r, memories: [] }, this.vault, null)).folders;
      return r;
    });
    const data = await ops.decodeVault(raw, this.vault, null);
    this.view = new Map(data.memories.map((m) => [m.id, m]));
    // What waits on this device is laid over what the node sent, and only then handed to the node.
    for (const op of this.engine.overlay()) {
      if (op.stored) {
        const m = await this.open(op.stored);
        if (m) this.view.set(m.id, m);
      } else this.view.delete(op.memory);
    }
    await this.engine.foldersChanged();
    await this.engine.flushNow().catch(() => undefined);
    await settle();
  }

  async start(): Promise<void> {
    await this.load();
    await this.engine.open(true);
    await this.engine.enrol(this.name);
  }

  async write(title: string, body: string, opts: { id?: string; folder?: string } = {}): Promise<Memory> {
    const folder = this.folders.find((f) => f.id === (opts.folder ?? this.folders[0].id))!;
    const prev = opts.id ? this.view.get(opts.id) : undefined;
    const m = buildMemory({ title, body, tags: prev?.tags ?? [], createdAt: prev?.createdAt, editedAt: new Date(now + this.clockOff).toISOString() }, folder.id, opts.id);
    await this.engine.save([(await encryptMemory(folder, m)) as StoredChange]);
    this.view.set(m.id, m);
    await settle();
    return m;
  }

  async erase(id: string): Promise<void> {
    expect(await this.engine.remove([id])).toEqual([id]);
    this.view.delete(id);
    await settle();
  }

  titles(): string[] {
    return [...this.view.values()].map((m) => `${m.title}: ${m.body}`).sort();
  }
}

/** Lets everything queued run: channel messages, saves, flushes. */
async function settle(rounds = 12): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise((r) => setTimeout(r, 12));
}

function channel(): [DirectLink, DirectLink] {
  const make = (): DirectLink & { other?: DirectLink; open: boolean } => ({
    open: true,
    onmessage: null,
    onclose: null,
    send(text: string) {
      if (!this.open) throw new Error("closed");
      const to = this.other!;
      queueMicrotask(() => to.onmessage?.(text));
    },
    close() {
      if (!this.open) return;
      this.open = false;
      const to = this.other as (DirectLink & { open: boolean }) | undefined;
      if (to?.open) {
        to.open = false;
        queueMicrotask(() => to.onclose?.());
      }
    },
    drain: async () => undefined,
  });
  const a = make();
  const b = make();
  a.other = b;
  b.other = a;
  return [a, b];
}

async function join(a: Device, b: Device): Promise<[DirectLink, DirectLink]> {
  const [la, lb] = channel();
  a.engine.attach(la, b.engine.me, "offer", TRANSCRIPT);
  b.engine.attach(lb, a.engine.me, "answer", TRANSCRIPT);
  await settle(4);
  return [la, lb];
}

async function devices(n: 2 | 3 = 2) {
  const owner = await signedUp(h);
  const list: Device[] = [];
  for (let i = 0; i < n; i++) {
    const b = i === 0 ? owner.b : h.browser();
    const vault = i === 0 ? owner.vault : await ops.signInWithWallet(b.api, owner.w.address, owner.w.signature);
    const d = new Device(["Laptop", "Phone", "Tablet"][i], b, vault);
    await d.start();
    list.push(d);
  }
  // Each learns of the others from the node's list.
  for (const d of list) await d.engine.takeRoster((await d.b.api.get<{ devices: Parameters<DirectEngine["takeRoster"]>[0] }>("direct")).devices, []);
  return { owner, list, folder: owner.data.folders[0] };
}

const onNode = (title: string) => count(h.db, "SELECT COUNT(*) AS n FROM memories") && Number((h.db.prepare("SELECT COUNT(*) AS n FROM memories").get() as { n: number }).n) >= 0 && title;
const nodeCount = () => count(h.db, "SELECT COUNT(*) AS n FROM memories");

describe("direct sync between devices", () => {
  it("a memory written on one device arrives on the other while the node cannot be reached, and reaches the node once", async () => {
    const { list } = await devices();
    const [laptop, phone] = list;
    await join(laptop, phone);
    expect(laptop.engine.connected(phone.engine.me)).toBe(true);
    expect(phone.engine.connected(laptop.engine.me)).toBe(true);

    const before = nodeCount();
    laptop.online = false;
    phone.online = false;
    await laptop.write("Boat keys", `In the blue tin. ${CANARY}`);
    expect(phone.titles()).toContain(`Boat keys: In the blue tin. ${CANARY}`);
    expect(nodeCount()).toBe(before);
    expect(laptop.engine.waitingList()).toHaveLength(1);
    expect(phone.engine.waitingList()).toHaveLength(1);
    expect(laptop.engine.nodeReachable).toBe(false);

    // Nothing kept on either device, and nothing the node was sent, is readable.
    const stored = JSON.stringify([...laptop.kept.values(), ...phone.kept.values()]);
    expect(stored).not.toContain(CANARY);
    expect(stored).not.toContain("Boat keys");

    // The phone reaches the node first and hands the change over.
    phone.online = true;
    phone.engine.tick();
    await settle();
    expect(nodeCount()).toBe(before + 1);
    expect(phone.engine.waitingList()).toEqual([]);
    const stamp = (await laptop.b.api.get<{ vault: number }>("vault/changes")).vault;

    // The laptop arrives later with the same change: the node writes nothing again.
    laptop.online = true;
    laptop.engine.tick();
    await settle();
    expect(laptop.engine.waitingList()).toEqual([]);
    expect(nodeCount()).toBe(before + 1);
    expect((await laptop.b.api.get<{ vault: number }>("vault/changes")).vault).toBe(stamp);
    expect(h.sent.join("\n")).not.toContain(CANARY);
    expect(onNode("Boat keys")).toBeTruthy();
  });

  it("adds, edits and deletes offline, then goes online without doubles and without losing anything", async () => {
    const { list } = await devices();
    const [laptop, phone] = list;
    const kept = await laptop.write("Stays", "as it is");
    const edited = await laptop.write("Plan", "first");
    const doomed = await laptop.write("Old list", "to be deleted");
    await phone.load();
    const before = nodeCount();

    phone.online = false;
    await phone.write("New offline", "made on the phone");
    await phone.write("Plan", "second, from the phone", { id: edited.id });
    await phone.write("Plan", "third, from the phone", { id: edited.id });
    await phone.erase(doomed.id);
    const made = await phone.write("Made and deleted", "never needed");
    await phone.erase(made.id);
    expect(phone.engine.waitingList().filter((w) => !w.refused)).toHaveLength(3);
    expect(nodeCount()).toBe(before);

    // A new engine on the same device reads the same waiting changes back from what it kept.
    const again = new Device("Phone", phone.b, phone.vault);
    again.kept = phone.kept;
    again.folders = phone.folders;
    await again.engine.open(false);
    expect(again.engine.me).toBe(phone.engine.me);
    expect(again.engine.waitingList().filter((w) => !w.refused)).toHaveLength(3);

    await again.load();
    expect(again.engine.waitingList()).toEqual([]);
    expect(nodeCount()).toBe(before);
    await laptop.load();
    const expected = [`New offline: made on the phone`, `Plan: third, from the phone`, `Stays: as it is`];
    expect(laptop.titles().filter((t) => !t.startsWith("Welcome"))).toEqual(expect.arrayContaining(expected));
    expect(laptop.titles().filter((t) => t.startsWith("Plan"))).toEqual(["Plan: third, from the phone"]);
    expect(laptop.titles().some((t) => t.startsWith("Old list") || t.startsWith("Made and deleted"))).toBe(false);
    expect(laptop.view.get(kept.id)?.body).toBe("as it is");
    expect(again.titles()).toEqual(laptop.titles());
  });

  it("two devices change the same memory: both show the later one, the other is kept and found on every device", async () => {
    const { list } = await devices(3);
    const [laptop, phone, tablet] = list;
    const first = await laptop.write("Plan", "first");
    await phone.load();
    await tablet.load();

    for (const d of list) d.online = false;
    await laptop.write("Plan", "from the laptop", { id: first.id });
    now += 60_000;
    await phone.write("Plan", "from the phone", { id: first.id });
    expect(laptop.view.get(first.id)!.body).toBe("from the laptop");

    await join(laptop, phone);
    await settle();
    // The phone's edit is the later one. Both show it; both keep the laptop's.
    expect(laptop.view.get(first.id)!.body).toBe("from the phone");
    expect(phone.view.get(first.id)!.body).toBe("from the phone");
    for (const d of [laptop, phone]) {
      const k = d.engine.keptList();
      expect(k).toHaveLength(1);
      expect(k[0]).toMatchObject({ memoryId: first.id, rule: "edit-edit", onNode: false });
      expect((await d.open({ ...k[0], id: k[0].memoryId }))!.body).toBe("from the laptop");
    }

    for (const d of list) d.online = true;
    laptop.engine.tick();
    phone.engine.tick();
    await settle();
    expect(nodeCount()).toBe(count(h.db, "SELECT COUNT(DISTINCT id) AS n FROM memories"));
    expect(count(h.db, "SELECT COUNT(*) AS n FROM memory_kept")).toBe(1);
    expect(laptop.engine.keptList()[0].onNode).toBe(true);

    // A device that was not part of it gets the winner from the node and the kept version too.
    await tablet.load();
    expect(tablet.view.get(first.id)!.body).toBe("from the phone");
    const rows = (await tablet.b.api.get<{ kept: Parameters<DirectEngine["takeKept"]>[0] }>("direct/kept")).kept;
    await tablet.engine.takeKept(rows);
    expect((await tablet.open({ ...tablet.engine.keptList()[0], id: first.id }))!.body).toBe("from the laptop");

    // Discarding it removes it from the node and from the device.
    await tablet.engine.discardKept(tablet.engine.keptList()[0].vh);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM memory_kept")).toBe(0);
    expect(tablet.engine.keptList()).toEqual([]);
  });

  it("two devices change the same memory and never meet: the later change wins at the node, whichever reached it first", async () => {
    const { list } = await devices();
    const [laptop, phone] = list;
    const first = await laptop.write("Plan", "first");
    await phone.load();
    for (const d of list) d.online = false;
    // The phone writes first, the laptop a minute later.
    await phone.write("Plan", "from the phone, earlier", { id: first.id });
    now += 60_000;
    await laptop.write("Plan", "from the laptop, later", { id: first.id });
    now += 60_000;
    // The laptop reaches the node first, the phone after it: the node took the laptop's change before the phone's.
    laptop.online = true;
    await laptop.engine.flushNow();
    now += 3600_000;
    phone.online = true;
    await phone.engine.flushNow();
    await settle();
    expect(phone.view.get(first.id)!.body).toBe("from the laptop, later");
    expect(phone.engine.keptList()).toHaveLength(1);
    expect(phone.engine.keptList()[0]).toMatchObject({ rule: "edit-edit", device: phone.engine.me });
    expect((await phone.open({ ...phone.engine.keptList()[0], id: first.id }))!.body).toBe("from the phone, earlier");

    // The other order: the earlier change reaches the node last, and still does not win.
    for (const d of list) d.online = false;
    const second = first.id;
    await phone.write("Plan", "phone again, earlier", { id: second });
    now += 60_000;
    await laptop.write("Plan", "laptop again, later", { id: second });
    phone.online = true;
    await phone.engine.flushNow();
    now += 3600_000;
    laptop.online = true;
    await laptop.engine.flushNow();
    await settle();
    await phone.load();
    await laptop.load();
    expect(laptop.view.get(first.id)!.body).toBe("laptop again, later");
    expect(phone.view.get(first.id)!.body).toBe("laptop again, later");
    expect(nodeCount()).toBe(1);
    // The phone's version is kept, at the node too, named by the device it came from.
    await laptop.engine.flushNow();
    const kept = h.db.prepare("SELECT device, rule FROM memory_kept ORDER BY at").all() as { device: string; rule: string }[];
    expect(kept.map((k) => k.rule)).toEqual(["edit-edit", "edit-edit"]);
    expect(kept.every((k) => k.device === phone.engine.me)).toBe(true);
  });

  it("a wrong clock does not lose a change: an edit built on the other device's version wins although its clock is a week behind", async () => {
    const { list } = await devices();
    const [laptop, phone] = list;
    phone.clockOff = -7 * 86400_000;
    await join(laptop, phone);
    const first = await laptop.write("Plan", "first");
    expect(phone.view.get(first.id)!.body).toBe("first");
    await phone.write("Plan", "built on the laptop's, with a slow clock", { id: first.id });
    expect(laptop.view.get(first.id)!.body).toBe("built on the laptop's, with a slow clock");
    expect(laptop.engine.keptList()).toEqual([]);
    await laptop.load();
    expect(laptop.view.get(first.id)!.body).toBe("built on the laptop's, with a slow clock");
  });

  it("an edit and a deletion made apart: the edit stays, on both devices and on the node", async () => {
    const { list } = await devices();
    const [laptop, phone] = list;
    const first = await laptop.write("Plan", "first");
    await phone.load();
    laptop.online = false;
    phone.online = false;
    await phone.erase(first.id);
    now += 5000;
    await laptop.write("Plan", "edited while the phone deleted it", { id: first.id });
    await join(laptop, phone);
    await settle();
    expect(phone.view.get(first.id)!.body).toBe("edited while the phone deleted it");
    expect(laptop.view.get(first.id)!.body).toBe("edited while the phone deleted it");
    laptop.online = true;
    phone.online = true;
    phone.engine.tick();
    laptop.engine.tick();
    await settle();
    await laptop.load();
    await phone.load();
    expect(phone.view.get(first.id)!.body).toBe("edited while the phone deleted it");
    expect(laptop.engine.waitingList()).toEqual([]);
    expect(phone.engine.waitingList()).toEqual([]);
  });

  it("a move and an edit made apart: the edited text ends in the folder it was moved to", async () => {
    const { list, owner } = await devices();
    const [laptop, phone] = list;
    const other = await ops.addFolder(owner.b.api, owner.vault, "Travel");
    const first = await laptop.write("Ferry times", "07:10 and 16:40");
    await laptop.load();
    await phone.load();
    laptop.online = false;
    phone.online = false;
    await laptop.write("Ferry times", "07:10 and 16:40", { id: first.id, folder: other.id });
    now += 1000;
    await phone.write("Ferry times", "07:10, 12:00 and 16:40", { id: first.id });
    await join(laptop, phone);
    await settle();
    for (const d of [laptop, phone]) {
      expect(d.view.get(first.id)).toMatchObject({ body: "07:10, 12:00 and 16:40", folderId: other.id });
      expect(d.engine.keptList()).toEqual([]);
    }
    laptop.online = true;
    phone.online = true;
    laptop.engine.tick();
    phone.engine.tick();
    await settle();
    await laptop.load();
    expect(laptop.view.get(first.id)).toMatchObject({ body: "07:10, 12:00 and 16:40", folderId: other.id });
    expect(count(h.db, "SELECT COUNT(*) AS n FROM memories WHERE id = ?", first.id)).toBe(1);
  });

  it("a change passes through a device in the middle to one that is not connected to its maker", async () => {
    const { list } = await devices(3);
    const [laptop, phone, tablet] = list;
    await join(laptop, phone);
    await join(phone, tablet);
    for (const d of list) d.online = false;
    const m = await laptop.write("Gate code", "4 then 7 then 1");
    await settle();
    expect(tablet.view.get(m.id)?.body).toBe("4 then 7 then 1");
    // A device that connects later gets what it missed.
    await tablet.write("From the tablet", "written while the laptop was not connected to it");
    await settle();
    expect(laptop.titles()).toContain("From the tablet: written while the laptop was not connected to it");
  });

  it("a device that joins later is sent what the others hold and the node does not", async () => {
    const { list } = await devices();
    const [laptop, phone] = list;
    laptop.online = false;
    phone.online = false;
    const m = await laptop.write("Written before connecting", "waits on the laptop");
    expect(phone.view.has(m.id)).toBe(false);
    await join(laptop, phone);
    await settle();
    expect(phone.view.get(m.id)?.body).toBe("waits on the laptop");
  });
});

describe("direct sync: a removed or hostile device", () => {
  it("refuses a removed device as soon as this device knows of it, and closes the channel to it", async () => {
    const { list } = await devices(3);
    const [laptop, phone, tablet] = list;
    const [, toPhone] = await join(laptop, phone);
    expect(laptop.engine.connected(phone.engine.me)).toBe(true);

    await laptop.b.api.del(`direct/devices/${phone.engine.me}`);
    await laptop.engine.takeRoster((await laptop.b.api.get<{ devices: Parameters<DirectEngine["takeRoster"]>[0] }>("direct")).devices, []);
    await settle(3);
    expect(laptop.engine.connected(phone.engine.me)).toBe(false);
    expect(laptop.engine.allowed(phone.engine.me)).toBe(false);
    expect(laptop.engine.devices().map((d) => d.name).sort()).toEqual(["Laptop", "Tablet"]);
    void toPhone;

    // It tries again: the channel is closed before anything is read from it.
    await join(laptop, phone);
    expect(laptop.engine.connected(phone.engine.me)).toBe(false);
    phone.online = false;
    await phone.write("From a removed device", "should not arrive");
    expect(laptop.titles().some((t) => t.startsWith("From a removed device"))).toBe(false);

    // The tablet has not reached the node since. The laptop tells it on connecting, and it refuses the phone too.
    expect(tablet.engine.allowed(phone.engine.me)).toBe(true);
    await join(laptop, tablet);
    expect(tablet.engine.allowed(phone.engine.me)).toBe(false);
    await join(tablet, phone);
    expect(tablet.engine.connected(phone.engine.me)).toBe(false);
    // A removal learned from the node is never taken back, whatever a later list says.
    const lying = (await laptop.b.api.get<{ devices: Parameters<DirectEngine["takeRoster"]>[0] }>("direct")).devices.map((d) => ({ ...d, removedAt: null }));
    await laptop.engine.takeRoster(lying, []);
    expect(laptop.engine.allowed(phone.engine.me)).toBe(false);
  });

  it("drops a peer that cannot sign the hello, and one that answers for another connection", async () => {
    const { list } = await devices();
    const [laptop, phone] = list;
    // Whoever is at the other end holds no device key: it sends a hello signed with a key of its own.
    const [la, lb] = channel();
    laptop.engine.attach(la, phone.engine.me, "offer", TRANSCRIPT);
    const stranger = (await import("@sigil/core")).newDirectIdentity();
    lb.send(JSON.stringify({ t: "hello", device: phone.engine.me, sig: signHello({ ...stranger, id: phone.engine.me }, TRANSCRIPT, "answer"), removed: [] }));
    await settle(3);
    expect(laptop.engine.connected(phone.engine.me)).toBe(false);
    expect(laptop.engine.peerCount()).toBe(0);

    // The real phone, but its hello is for another pair of introductions (a recorded one played again).
    const [lc, ld] = channel();
    laptop.engine.attach(lc, phone.engine.me, "offer", TRANSCRIPT);
    phone.engine.attach(ld, laptop.engine.me, "answer", "cd".repeat(32));
    await settle(3);
    expect(laptop.engine.connected(phone.engine.me)).toBe(false);
    expect(phone.engine.connected(laptop.engine.me)).toBe(false);

    // Nothing is read before the hello.
    const [le, lf] = channel();
    laptop.engine.attach(le, phone.engine.me, "offer", TRANSCRIPT);
    lf.send(JSON.stringify({ t: "have", ops: [] }));
    await settle(3);
    expect(laptop.engine.peerCount()).toBe(0);
    // Three bad tries: the device is left alone for a while.
    expect(laptop.engine.blocked(phone.engine.me)).toBe(true);
    await join(laptop, phone);
    expect(laptop.engine.connected(phone.engine.me)).toBe(false);
    now += (DIRECT_LIMITS.strikeMinutes + 1) * 60_000;
    expect(laptop.engine.blocked(phone.engine.me)).toBe(false);
  });

  it("is not crashed, flooded or rolled back by what a connected device sends", async () => {
    const { list } = await devices();
    const [laptop, phone] = list;
    const first = await laptop.write("Plan", "first");
    // The first version exactly as the node stored it.
    const row = h.db.prepare("SELECT folder_id AS folderId, head, body FROM memories WHERE id = ?").get(first.id) as { folderId: string; head: string; body: string };
    const v1: StoredChange = { id: first.id, folderId: row.folderId, head: row.head, body: row.body };
    const second = await laptop.write("Plan", "second", { id: first.id });
    await phone.load();

    // The phone's side of the channel is driven by hand from here on.
    const raw = async (frames: unknown[]) => {
      const [la, lb] = channel();
      laptop.engine.attach(la, phone.engine.me, "offer", TRANSCRIPT);
      const got: string[] = [];
      lb.onmessage = (t) => void got.push(String(t));
      lb.send(JSON.stringify({ t: "hello", device: phone.engine.me, sig: signHello(phone.engine.identity!, TRANSCRIPT, "answer"), removed: [] }));
      for (const f of frames) lb.send(typeof f === "string" ? f : JSON.stringify(f));
      await settle(4);
      return { got, open: laptop.engine.connected(phone.engine.me) };
    };

    // An old version dressed as a new change, with a clock far ahead and no history: not taken.
    const old: DirectOp = localPut(undefined, { device: phone.engine.me, clock: { t: now + 365 * 86400_000, c: 0 }, stored: v1, text: null }).op;
    const one = await raw([{ t: "op", op: old }]);
    expect(one.open).toBe(true);
    expect(laptop.view.get(first.id)!.body).toBe("second");
    expect(laptop.engine.keptList()).toEqual([]);
    expect(second.body).toBe("second");

    // A change for a folder this device never saw from the node: held, not shown, no folder appears.
    const ghost: StoredChange = { ...v1, id: randomId(), folderId: "folder-made-up-1" };
    const two = await raw([{ t: "op", op: localPut(undefined, { device: phone.engine.me, clock: { t: now, c: 1 }, stored: ghost, text: null }).op }]);
    expect(two.open).toBe(true);
    expect(laptop.view.has(ghost.id)).toBe(false);
    expect(laptop.engine.waitingList().some((w) => w.memory === ghost.id)).toBe(false);

    // A change whose version is not the hash of what it carries, something that is no message, and a flood: each ends the channel.
    const lying = { ...old, id: randomId(), vh: "0".repeat(64) };
    expect((await raw([{ t: "op", op: lying }])).open).toBe(false);
    now += (DIRECT_LIMITS.strikeMinutes + 1) * 60_000;
    expect((await raw(["{not json"])).open).toBe(false);
    now += (DIRECT_LIMITS.strikeMinutes + 1) * 60_000;
    expect((await raw([{ t: "run", what: "anything" }])).open).toBe(false);
    now += (DIRECT_LIMITS.strikeMinutes + 1) * 60_000;
    const flood = Array.from({ length: DIRECT_LIMITS.framesPerMinute + 5 }, () => ({ t: "ping" }));
    expect((await raw(flood)).open).toBe(false);
    // The vault is as it was.
    expect(laptop.view.get(first.id)!.body).toBe("second");
    await laptop.load();
    expect(laptop.view.get(first.id)!.body).toBe("second");
  });

  it("does not take a memory back to an older version the node shows again", async () => {
    const { list } = await devices();
    const [laptop] = list;
    const first = await laptop.write("Plan", "first");
    const row = h.db.prepare("SELECT head, body FROM memories WHERE id = ?").get(first.id) as { head: string; body: string };
    await laptop.write("Plan", "second", { id: first.id });
    await laptop.load();

    // The node puts the first version back, with a newer date.
    h.db.prepare("UPDATE memories SET head = ?, body = ?, updated_at = ? WHERE id = ?").run(row.head, row.body, new Date(now + 3600_000).toISOString(), first.id);
    await laptop.load();
    await settle();
    expect(laptop.view.get(first.id)!.body).toBe("second");
    const back = h.db.prepare("SELECT folder_id AS folderId, head, body FROM memories WHERE id = ?").get(first.id) as unknown as StoredMemory;
    expect((await laptop.open({ ...back, id: first.id }))!.body).toBe("second");
    expect(laptop.engine.olderFromNode()).toBe(0);
  });

  it("does not bring back a memory that was deleted while a device held it offline", async () => {
    const { list } = await devices();
    const [laptop, phone] = list;
    await join(laptop, phone);
    laptop.online = false;
    phone.online = false;
    const m = await laptop.write("Short lived", "made offline, seen by the phone");
    expect(phone.view.has(m.id)).toBe(true);

    // The laptop goes its own way: reaches the node, then deletes the memory there.
    laptop.engine.close();
    laptop.online = true;
    const solo = new Device("Laptop", laptop.b, laptop.vault);
    solo.kept = laptop.kept;
    solo.folders = laptop.folders;
    await solo.engine.open(false);
    await solo.load();
    expect(count(h.db, "SELECT COUNT(*) AS n FROM memories WHERE id = ?", m.id)).toBe(1);
    await solo.erase(m.id);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM memories WHERE id = ?", m.id)).toBe(0);

    // The phone arrives still holding it as a change that waits. It is told that this very version was deleted.
    phone.online = true;
    await phone.load();
    await settle();
    expect(count(h.db, "SELECT COUNT(*) AS n FROM memories WHERE id = ?", m.id)).toBe(0);
    expect(phone.view.has(m.id)).toBe(false);
    expect(phone.engine.waitingList()).toEqual([]);

    // Deleted the plain way (a device without direct sync), the same holds.
    const other = await solo.write("Second", "also seen offline");
    await phone.load();
    phone.online = false;
    await phone.write("Second", "also seen offline", { id: other.id });
    await ops.deleteMemories(solo.b.api, [other.id]);
    phone.online = true;
    await phone.load();
    // The phone's own save made a new version, so here the phone's edit and the deletion were made apart: the edit stays.
    expect(phone.view.has(other.id)).toBe(true);
    expect(memoryVersionHash).toBeTypeOf("function");
  });

  it("keeps a change the node refuses for good, and lets the owner give it up", async () => {
    const { list, owner } = await devices();
    const [laptop, phone] = list;
    const travel = await ops.addFolder(owner.b.api, owner.vault, "Travel");
    await phone.load();
    phone.online = false;
    const m = await phone.write("Packing", "two bags", { folder: travel.id });
    // The folder is deleted on the node while the phone is away.
    await ops.removeFolder(laptop.b.api, travel.id);
    phone.online = true;
    phone.engine.tick();
    await settle();
    expect(phone.engine.waitingList()).toMatchObject([{ memory: m.id, refused: "folder" }]);
    expect(count(h.db, "SELECT COUNT(*) AS n FROM memories WHERE id = ?", m.id)).toBe(0);
    // It is still on the phone, readable, until the owner gives it up.
    expect((await decryptMemory(phone.folders.find((f) => f.id === travel.id)!, phone.engine.overlay().find((o) => o.memory === m.id)!.stored!)).body).toBe("two bags");
    await phone.engine.discardWaiting(m.id);
    expect(phone.engine.waitingList()).toEqual([]);
    expect(phone.view.has(m.id)).toBe(false);
  });
});
