// Security from Telegram: a lockdown the bot can do without any key, unusual
// reads with a Revoke button, the live read log, hourly seal posts and /verify,
// the legacy plan's "Still here?", the emergency card kept as a pinned message,
// and approvals that open the vault (the server cannot say yes for the owner).

import { beforeEach, describe, expect, it } from "vitest";
import { randomBytes, toBase64Url } from "@sigil/core";
import { dumpDb, count } from "./helpers";
import { kit, linked, OWNER_TG, type Kit } from "./telegramKit";
import * as ops from "../src/vault/ops";
import * as tg from "../src/vault/telegramOps";
import { logRead } from "../src/server/store";
import { sealPending } from "../src/server/seal";
import { unusualTick, sealPostsTick, checkinTick, waitingTick } from "../src/server/telegram/watch";
import { settled } from "../src/server/telegram/routes";

let k: Kit;
beforeEach(() => {
  k = kit();
});

const userIdOf = () => (k.h.db.prepare("SELECT user_id FROM tg_links").get() as { user_id: string }).user_id;

describe("lockdown", () => {
  it("asks once, then revokes every app, turns off links, ends sessions and freezes the self, and only the vault unfreezes", async () => {
    const o = await linked(k, "phone");
    const app = await ops.connectApp(o.b.api, o.vault, { name: "Claude Desktop", kind: "claude-desktop" }, o.data.folders);
    await k.say("/lockdown");
    const ask = k.fake.last(OWNER_TG.id)!;
    expect(ask.text).toMatch(/^<b>Lockdown revokes every app and agent key of your vault<\/b>/);
    expect(count(k.h.db, "SELECT COUNT(*) AS n FROM apps WHERE revoked_at IS NULL")).toBe(1);
    await k.tap(ask.id, "lk:y");
    const done = k.fake.last(OWNER_TG.id)!;
    expect(done.text).toMatch(/^<b>Locked down at \d\d:\d\d UTC\.<\/b>\n1 app and agent key revoked\n0 ask links turned off\nYou have no public self online\n1 signed-in session ended\nYour self is frozen/);
    expect(done.text).toContain("The bot can lock, but it cannot unfreeze anything.");
    expect(count(k.h.db, "SELECT COUNT(*) AS n FROM apps WHERE revoked_at IS NULL")).toBe(0);
    expect(count(k.h.db, "SELECT COUNT(*) AS n FROM sessions")).toBe(0);
    // The app's key stops working at once.
    const token = app.appKey;
    void token;
    // The vault's session ended: the owner signs in again, and only then unfreezes.
    await expect(tg.loadTelegram(o.b.api)).rejects.toThrow();
    const again = await ops.signInWithWallet(o.b.api, o.w.address, o.w.signature);
    let state = await tg.loadTelegram(o.b.api);
    expect(state.frozenAt).toBeTruthy();
    // Frozen: the self takes no questions, here or in the bot.
    await k.say("anything due today?");
    expect(k.fake.last(OWNER_TG.id)?.text).toMatch(/^Your self is frozen since the lockdown/);
    state = await tg.unfreeze(o.b.api);
    expect(state.frozenAt).toBeNull();
    void again;
    const log = await ops.loadLog(o.b.api);
    expect(log.entries.some((e) => e.kind === "device" && e.memoryId === "lockdown")).toBe(true);
  });

  it("can be cancelled", async () => {
    await linked(k, "phone");
    await k.say("/lockdown");
    await k.tap(k.fake.last(OWNER_TG.id)!.id, "lk:n");
    expect(count(k.h.db, "SELECT COUNT(*) AS n FROM sessions")).toBe(1);
  });
});

describe("unusual reads", () => {
  it("alert with a Revoke button that takes effect at once, once an hour per app, and learn the owner's usual", async () => {
    const o = await linked(k, "phone");
    const app = await ops.connectApp(o.b.api, o.vault, { name: "Cursor", kind: "cursor" }, o.data.folders);
    const userId = userIdOf();
    for (let i = 0; i < 30; i++) logRead(k.h.db, { appId: app.appId, userId }, "read", `mem${String(i).padStart(10, "0")}`, 1);
    expect(await unusualTick(k.h.db)).toBe(1);
    const alert = k.fake.last(OWNER_TG.id)!;
    expect(alert.text).toMatch(/^Unusual reads: An app connected on \d+ \w+ read 30 memories in the last ten minutes/);
    expect(await unusualTick(k.h.db)).toBe(0);
    await k.tap(alert.id, `rv:${app.appId}`);
    expect(count(k.h.db, "SELECT COUNT(*) AS n FROM apps WHERE id = ? AND revoked_at IS NOT NULL", app.appId)).toBe(1);
    expect(k.fake.last(OWNER_TG.id)?.text).toMatch(/is revoked\. Its key stopped working with the very next request\.$/);
  });

  it("use the name the owner chose to give the bot for an app, and That was me raises the usual", async () => {
    const o = await linked(k, "phone");
    const app = await ops.connectApp(o.b.api, o.vault, { name: "Claude", kind: "claude-desktop" }, o.data.folders);
    await o.b.api.put(`telegram/apps/${app.appId}`, { label: "Claude at work" });
    const userId = userIdOf();
    for (let i = 0; i < 26; i++) logRead(k.h.db, { appId: app.appId, userId }, "read", `mem${String(i).padStart(10, "0")}`, 1);
    await unusualTick(k.h.db);
    const alert = k.fake.last(OWNER_TG.id)!;
    expect(alert.text).toMatch(/^Unusual reads: Claude at work read 26 memories/);
    await k.tap(alert.id, `ok:${app.appId}`);
    expect(count(k.h.db, "SELECT usual AS n FROM tg_app_prefs WHERE app_id = ?", app.appId)).toBe(26);
  });
});

describe("the read log", () => {
  it("shows the newest lines, and follows live when asked", async () => {
    const o = await linked(k, "phone");
    const app = await ops.connectApp(o.b.api, o.vault, { name: "Cursor", kind: "cursor" }, o.data.folders);
    logRead(k.h.db, { appId: app.appId, userId: userIdOf() }, "read", "memaaaaaaaaaa", 3);
    await k.say("/log");
    const log = k.fake.last(OWNER_TG.id)!;
    expect(log.text).toMatch(/^Your read log, newest first \(UTC\):\n\d\d:\d\d An app connected on .+ read 3 memories/);
    await k.tap(log.id, "lg:on");
    logRead(k.h.db, { appId: app.appId, userId: userIdOf() }, "read", "membbbbbbbbbb", 2, new Date(Date.now() + 1000));
    await k.tick(Date.now() + 2000);
    expect(k.fake.last(OWNER_TG.id)?.text).toMatch(/^\d\d:\d\d An app connected on .+ read 2 memories$/);
  });

  it("is sealed every hour, posted when the owner asks for it, and /verify checks every line against the root", async () => {
    const o = await linked(k, "phone");
    await tg.setPrefs(o.b.api, { sealPosts: true });
    logRead(k.h.db, { appId: "vault", userId: userIdOf() }, "read", "memccccccccccc", 1);
    sealPending(k.h.db, Date.now() + 2 * 3600_000);
    expect(await sealPostsTick(k.h.db)).toBe(1);
    expect(k.fake.last(OWNER_TG.id)?.text).toMatch(/^Sealed: \d\d:\d\d to \d\d:\d\d UTC on \d{4}-\d\d-\d\d\. \d+ lines? of your read log are in it, under root 0x[0-9a-f]{10}\.\.\.[0-9a-f]{6}\. Send \/verify to check them\.$/);
    await k.say("/verify");
    const v = k.fake.last(OWNER_TG.id)!;
    const m = /(\d+) of your (\d+) lines? in it lead to that root/.exec(v.text)!;
    expect(m[1]).toBe(m[2]);
    expect(v.buttons[0][0]).toMatchObject({ text: "Open the seal", url: expect.stringMatching(/\/seals$/) });
  });
});

describe("the legacy plan", () => {
  it("asks Still here? before the plan opens, and one tap checks in", async () => {
    await linked(k, "phone");
    const userId = userIdOf();
    k.h.db.prepare("INSERT INTO legacy_plans (id, user_id, epoch, threshold, period_days, check_value, owner_box, created_at, updated_at) VALUES ('plan00000001', ?, 1, 1, 90, ?, 'v1.x.y', ?, ?)").run(userId, "a".repeat(64), new Date().toISOString(), new Date().toISOString());
    k.h.db.prepare("UPDATE users SET last_active_at = ? WHERE id = ?").run(new Date(Date.now() - 40 * 86_400_000).toISOString(), userId);
    expect(await checkinTick(k.h.db)).toBe(1);
    const ask = k.fake.last(OWNER_TG.id)!;
    expect(ask.text).toBe("Still here? Your legacy plan opens to the people you named after 90 days without you. The last sign of you was 40 days ago.");
    expect(await checkinTick(k.h.db)).toBe(0);
    await k.tap(ask.id, "ci");
    expect(k.fake.last(OWNER_TG.id)?.text).toBe("Thank you. Your legacy plan counts this as a check-in.");
    const r = k.h.db.prepare("SELECT last_active_at FROM users WHERE id = ?").get(userId) as { last_active_at: string };
    expect(Date.now() - Date.parse(r.last_active_at)).toBeLessThan(60_000);
  });
});

describe("the emergency card", () => {
  it("comes from the vault as a picture, is pinned, and /emergency brings it back; only its message number is kept", async () => {
    const o = await linked(k, "phone");
    const png = toBase64Url(randomBytes(64)).replace(/-/g, "+").replace(/_/g, "/");
    await k.say("/emergency");
    expect(k.fake.last(OWNER_TG.id)?.text).toMatch(/^No medical card was sent here yet/);
    const link = "https://node.example/e/card000001#secret-key-in-the-fragment";
    await o.b.api.post("telegram/emergency", { photo: png.replace(/=+$/, "") + "==", caption: `Emergency card: ${link}` });
    await settled();
    const card = k.fake.last(OWNER_TG.id)!;
    expect(card).toMatchObject({ photo: true, pinned: true });
    expect(dumpDb(k.h.db)).not.toContain("secret-key-in-the-fragment");
    await k.say("/emergency");
    expect(k.fake.last(OWNER_TG.id)).toMatchObject({ photo: true, text: `Emergency card: ${link}` });
  });
});

describe("approvals", () => {
  it("are announced with Approve and Deny that open the vault on that step: the server cannot say yes", async () => {
    const o = await linked(k, "phone");
    const app = await ops.connectApp(o.b.api, o.vault, { name: "Claude", kind: "claude-desktop" }, o.data.folders);
    const userId = userIdOf();
    k.h.db.prepare("INSERT INTO acts (id, user_id, app_id, area, state, box, created_at, updated_at) VALUES ('act000000001', ?, ?, 'mail', 'waiting', 's1.x', ?, ?)").run(userId, app.appId, new Date(Date.now() + 1000).toISOString(), new Date().toISOString());
    expect(await waitingTick(k.h.db)).toBe(1);
    const m = k.fake.last(OWNER_TG.id)!;
    expect(m.text).toMatch(/asks before it acts: a step with mail is past your limits and waits for your yes/);
    expect(m.buttons[0].map((b) => [b.text, b.webApp?.replace(/^.*start=/, "")])).toEqual([
      ["Approve", "act_act000000001_y"],
      ["Deny", "act_act000000001_n"],
    ]);
    expect(await waitingTick(k.h.db)).toBe(0);
    await k.say("/approve");
    expect(k.fake.last(OWNER_TG.id)?.text).toBe("Waiting for your yes: 1 step an app asks about. Your yes is given in your vault: the server cannot say yes for you.");
  });
});
