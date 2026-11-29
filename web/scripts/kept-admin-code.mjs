// `npm run kept:admin-code -w @sigil/web`: makes a long random admin code for Sigil Kept
// and the line to set on the server. Keep the code to yourself; the server only gets its hash.
import { randomBytes, scryptSync } from "node:crypto";

const code = randomBytes(24).toString("base64url");
const salt = randomBytes(16);
const hash = scryptSync(code, salt, 32, { N: 16384, r: 8, p: 1 });
console.log(`Admin code (keep it, it is not shown again):\n  ${code}\n\nSet this on the server:\n  SIGIL_KEPT_ADMIN_CODE_HASH=scrypt:${salt.toString("hex")}:${hash.toString("hex")}`);
