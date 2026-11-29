// The Mini App's launch data. Telegram hands a Mini App a signed string
// (initData) naming the Telegram user who opened it; the server checks the
// signature with a key derived from the bot's token before it believes it:
//
//   secret = HMAC-SHA256(key "WebAppData", the bot token)
//   hash   = hex HMAC-SHA256(key secret, every other field as key=value, sorted, joined by newlines)
//
// It says only who opened the Mini App. It never opens the vault: that still
// needs the owner's passkey, recovery phrase or wallet on the phone.

import { createHmac, timingSafeEqual } from "node:crypto";

export interface InitUser {
  id: string;
  firstName: string;
  username: string | null;
}

export interface CheckedInit {
  user: InitUser;
  authDate: number;
  startParam: string | null;
}

export function signInitData(fields: Record<string, string>, token: string): string {
  const secret = createHmac("sha256", "WebAppData").update(token).digest();
  const check = Object.keys(fields)
    .filter((k) => k !== "hash")
    .sort()
    .map((k) => `${k}=${fields[k]}`)
    .join("\n");
  const hash = createHmac("sha256", secret).update(check).digest("hex");
  return new URLSearchParams({ ...fields, hash }).toString();
}

/** The launch data, checked. Null when it is not signed by this bot or is older than a day. */
export function checkInitData(initData: string, token: string, now = Date.now(), maxAgeSeconds = 86_400): CheckedInit | null {
  if (!initData || initData.length > 8192) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get("hash") ?? "";
  if (!/^[0-9a-f]{64}$/.test(hash)) return null;
  const fields: Record<string, string> = {};
  for (const [k, v] of params) if (k !== "hash") fields[k] = v;
  const secret = createHmac("sha256", "WebAppData").update(token).digest();
  const check = Object.keys(fields)
    .sort()
    .map((k) => `${k}=${fields[k]}`)
    .join("\n");
  const want = createHmac("sha256", secret).update(check).digest();
  const got = Buffer.from(hash, "hex");
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  const authDate = Number(fields.auth_date);
  if (!Number.isFinite(authDate) || now / 1000 - authDate > maxAgeSeconds || authDate - now / 1000 > 300) return null;
  let user: { id?: unknown; first_name?: unknown; username?: unknown };
  try {
    user = JSON.parse(fields.user ?? "{}");
  } catch {
    return null;
  }
  if (typeof user.id !== "number" && typeof user.id !== "string") return null;
  return {
    user: { id: String(user.id), firstName: String(user.first_name ?? "").slice(0, 64), username: typeof user.username === "string" ? user.username.slice(0, 32) : null },
    authDate,
    startParam: fields.start_param ? fields.start_param.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64) : null,
  };
}
