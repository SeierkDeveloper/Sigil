// Sigil's own token in Sigil Kept, as the first verified example. Safe to run
// again: nothing is written twice. Its site file is web/public/.well-known/sigil-kept.txt
// (served at https://sigilvault.fun/.well-known/sigil-kept.txt), and sigilvault.fun
// names the contract in its footer, so the same checks every team passes hold for it.
// Its one promise is checked on the chain: the burn pot (SIGIL_BURN_POT) burns the
// token every day. More promises go through the claim page with the claim key, like any team's.

import { readFileSync } from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { randomId, toBase64Url } from "@sigil/core";
import { tx, type Db } from "./db";
import { addRecord, approvedClaim, getToken, upsertToken } from "./kept";
import { describePromise, startOf } from "./keptchain";

export const SIGIL_TOKEN = "0x1e786d31934fc64f450ee47e3f61b41516312f4e";
export const SIGIL_SITE = "https://sigilvault.fun";
// The ticker and the burn pot come from the environment, as on the token page (server/token.ts): the code never names them.

/** The token's ticker as people write it (SIGIL_TOKEN_SYMBOL), or an error saying it is missing. */
export function tickerFromEnv(env: Record<string, string | undefined> = process.env): string {
  const t = (env.SIGIL_TOKEN_SYMBOL ?? "").trim();
  if (!/^\$?[A-Za-z0-9]{1,16}$/.test(t)) throw new Error("Set SIGIL_TOKEN_SYMBOL to the token's ticker (as on the token page) to record Sigil's own token.");
  return t.startsWith("$") ? t : `$${t}`;
}

/** The burn pot's address (SIGIL_BURN_POT), or an error saying it is missing. */
export function burnPotFromEnv(env: Record<string, string | undefined> = process.env): string {
  const a = (env.SIGIL_BURN_POT ?? "").trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(a)) throw new Error("Set SIGIL_BURN_POT to the burn pot's address to record Sigil's own token.");
  return a.toLowerCase();
}

export function siteFileToken(file = path.join(process.cwd(), "public/.well-known/sigil-kept.txt")): string {
  const t = readFileSync(file, "utf8").trim().split(/\r?\n/)[0]?.trim() ?? "";
  if (!/^sigil-kept-[0-9a-f]{40}$/.test(t)) throw new Error(`${file} does not hold a Sigil Kept token.`);
  return t;
}

/** Records Sigil's token as verified with one chain-checked promise: the burn pot burns the token every day. Returns the claim key when it made the claim (print it once), or null when it was there already. */
export function seedSigil(db: Db, proofToken: string, ticker: string, burnPot: string, nowMs = Date.now()): { created: boolean; key: string | null } {
  const symbol = ticker.replace(/^\$/, "");
  return tx(db, () => {
    if (!getToken(db, SIGIL_TOKEN)) {
      // Not listed yet (its pools may be under the bar); the hourly listing fills in its numbers.
      upsertToken(db, { address: SIGIL_TOKEN, name: "Sigil", symbol, liquidityUsd: 0, volumeUsd: 0, pools: 0, links: [] }, new Date(nowMs).toISOString());
    }
    if (approvedClaim(db, SIGIL_TOKEN)) return { created: false, key: null };
    const at = new Date(nowMs).toISOString();
    const key = toBase64Url(randomBytes(32));
    const claimId = randomId();
    const checks = { file: { ok: true, detail: "Recorded by Sigil for its own token." }, home: { ok: true, detail: "sigilvault.fun names the contract in its footer." }, at };
    db.prepare(
      "INSERT INTO kept_claims (id, address, website, x_handle, github, proof_token, key_hash, state, checks, checked_at, created_at, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'approved', ?, ?, ?, ?)",
    ).run(claimId, SIGIL_TOKEN, SIGIL_SITE, "SigilVault", "SeierkDeveloper/Sigil", proofToken, createHash("sha256").update(key).digest("hex"), JSON.stringify(checks), at, at, at);
    db.prepare("UPDATE kept_tokens SET verified = 1 WHERE address = ?").run(SIGIL_TOKEN);
    addRecord(db, SIGIL_TOKEN, "claim", claimId, { claim: claimId, result: "verified", website: SIGIL_SITE, x: "https://x.com/SigilVault", github: "https://github.com/SeierkDeveloper/Sigil" }, nowMs);
    const promiseId = randomId();
    const params = { kind: "burn" as const, wallet: burnPot.toLowerCase(), amount: "1", every: "day" as const };
    const startsAt = startOf({ kind: "burn", createdAt: at }, nowMs);
    db.prepare("INSERT INTO kept_promises (id, address, claim_id, kind, params, state, created_at, decided_at, starts_at) VALUES (?, ?, ?, 'burn', ?, 'approved', ?, ?, ?)").run(
      promiseId,
      SIGIL_TOKEN,
      claimId,
      JSON.stringify(params),
      at,
      at,
      startsAt,
    );
    addRecord(db, SIGIL_TOKEN, "promise", promiseId, { promise: promiseId, kind: "burn", terms: params, text: describePromise({ kind: "burn", params }, symbol), checked: true, from: at }, nowMs);
    return { created: true, key };
  });
}
