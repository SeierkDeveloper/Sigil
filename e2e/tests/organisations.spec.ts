// An organisation in real browsers, with three vaults and an agent. Sam makes
// Northwind, invites Mia as a member and Rob as read-only by their vault
// codes, and makes two folders with a rule each. Mia accepts, adds her agent
// and reads a contract; her agent reads it too, with its own app key over the
// API. Rob is shown only the folder his role opens, and the node answers 403
// when he asks for the other. Every listing and every memory served is a line
// under Who read what, sealed with the hour and checked in Sam's browser.
// Then Sam removes Mia: the folders she could read get new keys, she and her
// agent are out, Rob reads on, and nothing readable went through Sigil.

import { expect, test, type Page } from "@playwright/test";
import { agentBoxPair, appKeys, decryptHead, decryptMemory, openOrgFolder, openOrgFolderKey, parseAppKey, type StoredMemory } from "@sigil/core";
import { createWithWallet, fitsPhone, installWallet, openTab, recordBodies } from "./helpers";

const CANARY = "CANARY-organisations-e2e-41bd";

async function unlock(page: Page) {
  await page.goto("/vault");
  await page.getByTestId("method-wallet").click();
  await expect(page.getByRole("heading", { name: "Your vault", exact: true })).toBeVisible();
}

async function vaultCode(page: Page): Promise<string> {
  await openTab(page, "Folders");
  return (await page.getByTestId("vault-code").innerText()).trim();
}

interface WireOrg {
  id: string;
  me: { id: string };
  folders: { id: string; meta: string; mine: string; sealedKey: string | null }[];
}

/** An agent with nothing but its app key: every request carries it, and what comes back is opened in this process. */
async function agent(appKey: string, baseURL: string) {
  const { secret } = parseAppKey(appKey);
  const pair = agentBoxPair(secret);
  const { authToken } = await appKeys(secret);
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${baseURL}/api/connector/v1/${path}`, {
      method,
      headers: { authorization: `Bearer ${authToken}`, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: (await res.json().catch(() => ({}))) as Record<string, unknown> };
  };
  const folderOf = async (o: WireOrg, folderId: string) => {
    const f = o.folders.find((x) => x.id === folderId)!;
    return openOrgFolder(f.id, f.meta, openOrgFolderKey(pair, o.id, f.id, o.me.id, f.sealedKey!).raw);
  };
  return {
    call,
    orgs: async () => ((await call("GET", "orgs")).data.orgs ?? []) as WireOrg[],
    async names(o: WireOrg) {
      return Promise.all(o.folders.map(async (f) => (await folderOf(o, f.id)).name));
    },
    async titles(o: WireOrg, folderId: string) {
      const f = await folderOf(o, folderId);
      const r = await call("GET", `orgs/${o.id}/folders/${folderId}/index`);
      return Promise.all((r.data.memories as { id: string; head: string }[]).map(async (m) => ({ id: m.id, title: (await decryptHead(f, m)).title })));
    },
    async read(o: WireOrg, folderId: string, id: string) {
      const f = await folderOf(o, folderId);
      const r = await call("POST", `orgs/${o.id}/folders/${folderId}/read`, { ids: [id] });
      return decryptMemory(f, (r.data.found as StoredMemory[])[0]);
    },
  };
}

async function openOrgs(page: Page) {
  await openTab(page, "Organisations");
  await expect(page.getByRole("heading", { name: "Organisations", exact: true })).toBeVisible();
}

async function makeFolder(card: ReturnType<Page["getByTestId"]>, name: string, rule: { members: string; readers: string; agents: string }) {
  await card.getByRole("button", { name: "New folder" }).click();
  const form = card.getByRole("form", { name: "New folder" });
  await form.getByLabel("Name of the folder").fill(name);
  await form.getByLabel("Members", { exact: true }).selectOption({ label: rule.members });
  await form.getByLabel("Read-only members").selectOption({ label: rule.readers });
  await form.getByLabel("Agents").selectOption({ label: rule.agents });
  await form.getByRole("button", { name: "Make the folder" }).click();
  await expect(card.getByTestId("org-folder").filter({ hasText: name })).toBeVisible();
}

async function writeTo(card: ReturnType<Page["getByTestId"]>, folder: string, title: string, body: string) {
  const f = card.getByTestId("org-folder").filter({ hasText: folder });
  await f.getByRole("button", { name: "Write a memory" }).click();
  const form = f.getByRole("form", { name: `Write to ${folder}` });
  await form.getByLabel("Title").fill(title);
  await form.getByLabel("Memory").fill(body);
  await form.getByRole("button", { name: "Save to the folder" }).click();
  await expect(form).toBeHidden();
}

test("an organisation with roles: invited by vault code, a rule per folder, every read by a person or an agent sealed, and new keys when a member is removed", async ({ browser, baseURL }) => {
  test.setTimeout(240_000);
  const samCtx = await browser.newContext();
  const miaCtx = await browser.newContext();
  const robCtx = await browser.newContext();
  for (const ctx of [samCtx, miaCtx, robCtx]) await installWallet(ctx);
  const sam = await samCtx.newPage();
  const mia = await miaCtx.newPage();
  const rob = await robCtx.newPage();
  const wires = [recordBodies(sam), recordBodies(mia), recordBodies(rob)];

  await createWithWallet(rob);
  const robCode = await vaultCode(rob);
  await createWithWallet(mia);
  const miaCode = await vaultCode(mia);
  // Mia's agent, made in her own vault.
  await openTab(mia, "Agents");
  await mia.getByRole("button", { name: "Make the first agent vault" }).click();
  const agentForm = mia.getByRole("form", { name: "Make an agent vault" });
  await agentForm.getByLabel("Client").selectOption("cursor");
  await agentForm.getByRole("button", { name: "Make the agent key" }).click();
  const appKey = (await mia.getByTestId("app-key").innerText()).trim();
  await mia.getByLabel("I have copied the agent key.").check();
  await mia.getByRole("button", { name: "Done" }).click();
  const cursor = await agent(appKey, baseURL!);
  expect(await cursor.orgs()).toEqual([]);

  // Sam makes the organisation.
  await createWithWallet(sam);
  await openOrgs(sam);
  await expect(sam.getByText("You are not in an organisation yet")).toBeVisible();
  await sam.getByRole("button", { name: "Make an organisation" }).click();
  const make = sam.getByRole("form", { name: "New organisation" });
  await make.getByLabel("Name of the organisation").fill("Northwind");
  await make.getByLabel("Your name in it").fill("Sam");
  await make.getByRole("button", { name: "Make the organisation" }).click();
  const card = sam.getByTestId("org-card").filter({ hasText: "Northwind" });
  await expect(card.getByTestId("org-my-role")).toHaveText("Owner");

  // Two folders, each with its rule.
  await makeFolder(card, "Contracts", { members: "Read and write", readers: "No access", agents: "Read" });
  await makeFolder(card, "Handbook", { members: "Read and write", readers: "Read", agents: "No access" });
  await expect(card.getByTestId("org-folder").filter({ hasText: "Contracts" }).getByTestId("org-folder-rule")).toContainText("Members read and write. Read-only members have no access. Agents read.");
  await writeTo(card, "Contracts", "Lease", `Signed in March, five years. ${CANARY}-lease`);
  await writeTo(card, "Handbook", "Welcome", `Be kind to the press. ${CANARY}-welcome`);

  // People, invited by vault code with a role.
  await card.getByRole("button", { name: "People and agents" }).click();
  for (const [name, code, role] of [
    ["Mia", miaCode, "member"],
    ["Rob", robCode, "reader"],
  ] as const) {
    await card.getByRole("button", { name: "Invite a person" }).click();
    const invite = card.getByRole("form", { name: "Invite a person" });
    await invite.getByLabel("What the organisation calls them").fill(name);
    await invite.getByLabel("Role").selectOption(role);
    await invite.getByLabel("Their vault code").fill(code);
    await expect(invite.locator(".fingerprint")).toBeVisible();
    await invite.getByRole("button", { name: `Invite ${name}` }).click();
    await expect(card.getByTestId("org-member").filter({ hasText: name })).toContainText("not accepted yet");
  }
  await expect(card.getByTestId("org-member").filter({ hasText: "Rob" })).toContainText("Read-only");
  await fitsPhone(sam, "Organisations, people and agents");

  // Mia accepts, sees both folders, and adds her agent.
  await unlock(mia);
  await openOrgs(mia);
  const invitation = mia.getByTestId("org-invitation");
  await expect(invitation).toContainText("You were invited as member. Its owner is Sam");
  await invitation.getByRole("button", { name: "Accept" }).click();
  const miaCard = mia.getByTestId("org-card").filter({ hasText: "Northwind" });
  await expect(miaCard.getByTestId("org-my-role")).toHaveText("Member");
  await expect(miaCard.getByTestId("org-folder")).toHaveCount(2);
  // She runs nothing: no new folder, no rule to change.
  await expect(miaCard.getByRole("button", { name: "New folder" })).toHaveCount(0);
  await expect(miaCard.getByRole("button", { name: "Change the rule" })).toHaveCount(0);
  await miaCard.getByRole("button", { name: "People and agents" }).click();
  await expect(miaCard.getByRole("button", { name: "Invite a person" })).toHaveCount(0);
  await miaCard.getByRole("button", { name: "Add an agent of yours" }).click();
  await miaCard.getByRole("form", { name: "Add an agent" }).getByRole("button", { name: "Add the agent" }).click();
  await expect(miaCard.getByTestId("org-member").filter({ hasText: "Cursor" })).toContainText("Agent of Mia");

  // She opens the contracts folder and reads the lease: two reads, each served on its own.
  await miaCard.getByRole("button", { name: "Folders" }).click();
  const miaContracts = miaCard.getByTestId("org-folder").filter({ hasText: "Contracts" });
  await miaContracts.getByRole("button", { name: "Open the folder" }).click();
  await miaContracts.getByTestId("org-folder-index").getByRole("button", { name: "Lease" }).click();
  await expect(miaContracts.getByTestId("org-memory-body")).toHaveText(`Signed in March, five years. ${CANARY}-lease`);

  // Her agent, with its own key over the API: the contracts folder and nothing else.
  const [org] = await cursor.orgs();
  expect(await cursor.names(org)).toEqual(["Contracts"]);
  const contractsId = org.folders[0].id;
  const [lease] = await cursor.titles(org, contractsId);
  expect(lease.title).toBe("Lease");
  expect((await cursor.read(org, contractsId, lease.id)).body).toBe(`Signed in March, five years. ${CANARY}-lease`);
  const all = (await sam.evaluate(async () => (await (await fetch("/api/orgs")).json()) as { orgs: WireOrg[] })).orgs[0];
  const handbookId = all.folders.find((f) => f.id !== contractsId)!.id;
  expect((await cursor.call("GET", `orgs/${org.id}/folders/${handbookId}/index`)).status).toBe(403);
  expect((await cursor.call("POST", `orgs/${org.id}/folders/${contractsId}/memories`, { memories: [] })).status).toBeGreaterThanOrEqual(400);

  // Rob accepts: read-only, shown the handbook alone, and the node refuses the rest.
  await unlock(rob);
  await openOrgs(rob);
  await rob.getByTestId("org-invitation").getByRole("button", { name: "Accept" }).click();
  const robCard = rob.getByTestId("org-card").filter({ hasText: "Northwind" });
  await expect(robCard.getByTestId("org-my-role")).toHaveText("Read-only");
  await expect(robCard.getByTestId("org-folder")).toHaveCount(1);
  const robHandbook = robCard.getByTestId("org-folder").filter({ hasText: "Handbook" });
  await expect(robHandbook).toContainText("You read");
  await expect(robHandbook.getByRole("button", { name: "Write a memory" })).toHaveCount(0);
  await robHandbook.getByRole("button", { name: "Open the folder" }).click();
  await robHandbook.getByTestId("org-folder-index").getByRole("button", { name: "Welcome" }).click();
  await expect(robHandbook.getByTestId("org-memory-body")).toHaveText(`Be kind to the press. ${CANARY}-welcome`);
  const refused = await rob.evaluate(
    async ([orgId, folderId, memoryId]) => {
      const index = await fetch(`/api/orgs/${orgId}/folders/${folderId}/index`);
      const read = await fetch(`/api/orgs/${orgId}/folders/${folderId}/read`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ids: [memoryId] }) });
      const log = await fetch(`/api/orgs/${orgId}/log?member=${"x".repeat(12)}`);
      return [index.status, read.status, log.status];
    },
    [org.id, contractsId, lease.id],
  );
  expect(refused).toEqual([403, 403, 403]);
  // Signed out, every route of an organisation answers 401.
  const out = await browser.newContext();
  const signedOut = await out.request.get(`${baseURL}/api/orgs`);
  expect(signedOut.status()).toBe(401);
  expect((await out.request.get(`${baseURL}/api/orgs/${org.id}/log`)).status()).toBe(401);
  expect((await out.request.get(`${baseURL}/api/connector/v1/orgs`)).status()).toBe(401);
  await out.close();

  // Who read what: Sam sees every read, by person and by agent, and narrows it to one member.
  await unlock(sam);
  await openOrgs(sam);
  await card.getByRole("button", { name: "Who read what" }).click();
  const log = card.getByTestId("org-log");
  const rows = log.getByTestId("org-log-row");
  await expect(rows.filter({ hasText: /^\s*Mia listed the folder "Contracts" \(1 title served\)/ })).toBeVisible();
  await expect(rows.filter({ hasText: /^\s*Mia read a memory in "Contracts"/ })).toBeVisible();
  await expect(rows.filter({ hasText: "Cursor, agent of Mia read a memory in \"Contracts\"" })).toBeVisible();
  await expect(rows.filter({ hasText: "Cursor, agent of Mia listed the folder \"Contracts\"" })).toBeVisible();
  await expect(rows.filter({ hasText: "Rob listed the folder \"Handbook\"" })).toBeVisible();
  await expect(rows.filter({ hasText: "Rob read a memory in \"Handbook\"" })).toBeVisible();
  // What was refused was never served, so it is not a read.
  await expect(rows.filter({ hasText: /Rob .* "Contracts"/ })).toHaveCount(0);
  await log.getByLabel("Show").selectOption({ label: "Cursor, agent of Mia" });
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText("Cursor, agent of Mia");
  await log.getByLabel("Show").selectOption({ label: "Rob" });
  await expect(rows).toHaveCount(2);
  await log.getByLabel("Show").selectOption({ label: "Mia" });
  await expect(rows).toHaveCount(2);
  // Once Sam opens the folder himself, the log names the memory.
  await card.getByRole("button", { name: "Folders" }).click();
  await card.getByTestId("org-folder").filter({ hasText: "Contracts" }).getByRole("button", { name: "Open the folder" }).click();
  await expect(card.getByTestId("org-folder-index")).toContainText("Lease");
  await card.getByRole("button", { name: "Who read what" }).click();
  await log.getByLabel("Show").selectOption({ label: "Mia" });
  await expect(rows.filter({ hasText: /^\s*Mia read "Lease" in "Contracts"/ })).toBeVisible();

  // The hour is sealed (four seconds on the test node) and the line checks out in the browser.
  const sealedRow = rows.filter({ hasText: /^\s*Mia read "Lease"/ });
  await expect(async () => {
    await log.getByLabel("Reads only").click();
    await log.getByLabel("Reads only").click();
    await expect(sealedRow).toHaveAttribute("data-sealed", "true", { timeout: 1500 });
  }).toPass({ timeout: 45_000 });
  await sealedRow.getByRole("button", { name: "Verify" }).click();
  await expect(sealedRow.getByTestId("org-log-check")).toContainText("This line is in its hour's seal");
  await fitsPhone(sam, "Organisations, who read what");

  // Mia sees her own lines and her agent's, nobody else's.
  await unlock(mia);
  await openOrgs(mia);
  await miaCard.getByRole("button", { name: "Who read what" }).click();
  const miaRows = miaCard.getByTestId("org-log-row");
  await expect(miaRows.filter({ hasText: /^\s*Mia read/ })).toBeVisible();
  await expect(miaRows.filter({ hasText: "Cursor, agent of Mia read" })).toBeVisible();
  await expect(miaRows.filter({ hasText: "Rob" })).toHaveCount(0);

  // Sam removes Mia. He is told which folders get new keys before anything happens.
  await card.getByRole("button", { name: "People and agents" }).click();
  await card.getByTestId("org-member").filter({ hasText: "Mia" }).first().getByRole("button", { name: "Remove" }).click();
  const confirm = card.getByTestId("org-change-confirm");
  await expect(confirm).toContainText("Remove Mia and their agents?");
  await expect(confirm).toContainText('"Contracts" and "Handbook" get new keys');
  await expect(confirm).toContainText("The organisation's own key is made again too.");
  await confirm.getByRole("button", { name: "Confirm" }).click();
  await expect(card.getByText(/Mia was removed\. "Contracts" and "Handbook" have new keys, with 2 memories encrypted again\./)).toBeVisible();
  await expect(card.getByTestId("org-member")).toHaveCount(2);
  await expect(card.getByTestId("org-former")).toContainText("No longer in it: Mia and Cursor");

  // She and her agent are out.
  await unlock(mia);
  await openOrgs(mia);
  await expect(mia.getByText("You are not in an organisation yet")).toBeVisible();
  expect(await cursor.orgs()).toEqual([]);
  expect((await cursor.call("GET", `orgs/${org.id}/folders/${contractsId}/index`)).status).toBe(403);
  expect((await cursor.call("POST", `orgs/${org.id}/folders/${contractsId}/read`, { ids: [lease.id] })).status).toBe(403);
  // The key the agent kept does not open the folder as it stands now.
  const now = (await sam.evaluate(async () => (await (await fetch("/api/orgs")).json()) as { orgs: WireOrg[] })).orgs[0];
  const contractsNow = now.folders.find((f) => f.id === contractsId)!;
  await expect(cursor.names({ ...org, folders: [{ ...org.folders[0], meta: contractsNow.meta }] })).rejects.toThrow();

  // Rob reads on under the new key, and the log still names Mia on her lines.
  await unlock(rob);
  await openOrgs(rob);
  await robHandbook.getByRole("button", { name: "Open the folder" }).click();
  await robHandbook.getByTestId("org-folder-index").getByRole("button", { name: "Welcome" }).click();
  await expect(robHandbook.getByTestId("org-memory-body")).toHaveText(`Be kind to the press. ${CANARY}-welcome`);
  await unlock(sam);
  await openOrgs(sam);
  await card.getByRole("button", { name: "Who read what" }).click();
  await log.getByLabel("Reads only").uncheck();
  await expect(rows.filter({ hasText: "Sam removed Mia (no longer a member)" })).toBeVisible();
  await expect(rows.filter({ hasText: 'Sam gave "Contracts" a new key; 1 memory encrypted again' })).toBeVisible();
  await expect(rows.filter({ hasText: /^\s*Mia \(no longer a member\) listed the folder "Contracts"/ })).toBeVisible();

  // Nothing readable went through Sigil.
  for (const wire of wires) expect(wire.join("\n")).not.toContain(CANARY);
  for (const ctx of [samCtx, miaCtx, robCtx]) await ctx.close();
});
