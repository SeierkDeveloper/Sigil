// Who may approve claims and promises in Sigil Kept: whoever has the admin code
// AND the admin passkey. The code is never stored, only its hash, in
// SIGIL_KEPT_ADMIN_CODE_HASH (make one with `npm run kept:admin-code -w @sigil/web`).
// The first sign-in with the right code registers the one passkey; from then on
// every sign-in needs the code and that passkey. A sign-in opens a session of
// one hour in an HttpOnly, SameSite=Strict cookie scoped to the admin API.

import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { toBase64Url } from "@sigil/core";
import type { Db } from "./db";
import { assertNotCrossSite, assertSameOrigin, getCookie, siteOrigin } from "./http";
import { HttpError } from "./store";
import type { StoredAdminPasskey } from "./webauthn";

type Row = Record<string, unknown>;

export const ADMIN_COOKIE = "sigil_kept_admin";
const ADMIN_PATH = "/api/kept/admin";
export const ADMIN_SESSION_MS = 60 * 60_000;
const SCRYPT = { N: 16384, r: 8, p: 1 };

/** A hash line for the environment: scrypt:<salt hex>:<hash hex>. */
export function hashAdminCode(code: string, salt = randomBytes(16)): string {
  const hash = scryptSync(code, salt, 32, SCRYPT);
  return `scrypt:${salt.toString("hex")}:${hash.toString("hex")}`;
}

/** Whether a code matches the configured hash (scrypt:..., or sha256:<hex> for a long random code). Never true when no hash is set. */
export function adminCodeMatches(code: string, configured = process.env.SIGIL_KEPT_ADMIN_CODE_HASH ?? ""): boolean {
  const c = configured.trim();
  if (!code || code.length > 256) return false;
  const scrypt = /^scrypt:([0-9a-f]{32}):([0-9a-f]{64})$/.exec(c);
  if (scrypt) {
    const want = Buffer.from(scrypt[2], "hex");
    return timingSafeEqual(scryptSync(code, Buffer.from(scrypt[1], "hex"), 32, SCRYPT), want);
  }
  const sha = /^sha256:([0-9a-f]{64})$/.exec(c);
  if (sha) return timingSafeEqual(createHash("sha256").update(code, "utf8").digest(), Buffer.from(sha[1], "hex"));
  return false;
}

export const adminConfigured = () => /^(scrypt:[0-9a-f]{32}:[0-9a-f]{64}|sha256:[0-9a-f]{64})$/.test((process.env.SIGIL_KEPT_ADMIN_CODE_HASH ?? "").trim());

export function adminPasskey(db: Db): StoredAdminPasskey | null {
  const r = db.prepare("SELECT * FROM kept_admin WHERE id = 1").get() as Row | undefined;
  if (!r) return null;
  return { credentialId: String(r.credential_id), publicKey: String(r.public_key), counter: Number(r.counter), transports: JSON.parse(String(r.transports ?? "[]")) };
}

export function saveAdminPasskey(db: Db, p: StoredAdminPasskey): void {
  // INSERT, never replace: a second registration cannot take the place of the first.
  db.prepare("INSERT INTO kept_admin (id, credential_id, public_key, counter, transports, created_at) VALUES (1, ?, ?, ?, ?, ?)").run(
    p.credentialId,
    p.publicKey,
    p.counter,
    JSON.stringify(p.transports),
    new Date().toISOString(),
  );
}

export function updateAdminCounter(db: Db, counter: number): void {
  db.prepare("UPDATE kept_admin SET counter = ? WHERE id = 1").run(counter);
}

const hashToken = (t: string) => createHash("sha256").update(t, "utf8").digest("hex");

export function openAdminSession(db: Db, nowMs = Date.now()): string {
  const token = toBase64Url(randomBytes(32));
  db.prepare("DELETE FROM kept_admin_sessions WHERE expires_at < ?").run(nowMs);
  db.prepare("INSERT INTO kept_admin_sessions (token_hash, expires_at) VALUES (?, ?)").run(hashToken(token), nowMs + ADMIN_SESSION_MS);
  return token;
}

export function closeAdminSession(db: Db, token: string | null): void {
  if (token) db.prepare("DELETE FROM kept_admin_sessions WHERE token_hash = ?").run(hashToken(token));
}

export function adminCookie(req: Request, token: string, maxAgeSeconds = ADMIN_SESSION_MS / 1000): string {
  const secure = siteOrigin(req).startsWith("https://") ? "; Secure" : "";
  return `${ADMIN_COOKIE}=${encodeURIComponent(token)}; Path=${ADMIN_PATH}; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSeconds}${secure}`;
}

export function hasAdminSession(db: Db, req: Request, nowMs = Date.now()): boolean {
  const token = getCookie(req, ADMIN_COOKIE);
  if (!token || token.length > 100) return false;
  const r = db.prepare("SELECT expires_at FROM kept_admin_sessions WHERE token_hash = ?").get(hashToken(token)) as Row | undefined;
  return !!r && Number(r.expires_at) > nowMs;
}

/** Every admin request: a live session, from this site (reads included), and changes from this origin only. */
export function assertAdmin(db: Db, req: Request): void {
  assertNotCrossSite(req);
  if (req.method !== "GET") assertSameOrigin(req);
  if (!adminConfigured()) throw new HttpError(403, "The admin is switched off: SIGIL_KEPT_ADMIN_CODE_HASH is not set.", "kept_admin_off");
  if (!hasAdminSession(db, req)) throw new HttpError(401, "Please sign in with the admin code and passkey.", "kept_signed_out");
}
