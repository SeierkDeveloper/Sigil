// The Telegram bot's settings, from the environment. With no token the bot is
// simply off: the webhook answers 404, the site says the bot is not set up on
// this node, and nothing ever calls Telegram.
//
//   TELEGRAM_BOT_TOKEN       the token @BotFather gives (set on the hosted node only)
//   TELEGRAM_WEBHOOK_SECRET  the secret Telegram sends back in X-Telegram-Bot-Api-Secret-Token
//   TELEGRAM_BOT_USERNAME    the bot's username, without the @
//   TELEGRAM_MINIAPP_NAME    the Mini App's short name in @BotFather, for t.me/<bot>/<name> links (optional)
//
// For tests only: SIGIL_TELEGRAM_API points the bot at a stand-in for the Bot
// API, and SIGIL_TELEGRAM_TEST_TOKEN is accepted as the token only when that
// address is on this machine, so a test token can never reach Telegram.

const TOKEN = /^\d{5,15}:[A-Za-z0-9_-]{30,64}$/;
const SECRET = /^[A-Za-z0-9_-]{16,256}$/;
const USERNAME = /^[A-Za-z][A-Za-z0-9_]{3,31}$/;
const LOCAL = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/;

let override: Partial<Record<"token" | "secret" | "username" | "api" | "miniApp", string | null>> | null = null;

/** Tests set the bot up without the environment. */
export function setTelegramConfig(c: typeof override): void {
  override = c;
}

function env(name: string): string {
  return (process.env[name] ?? "").trim();
}

export const tgConfig = {
  /** Where the Bot API is: Telegram's own, unless a test points it at its stand-in on this machine. */
  get api(): string {
    if (override && override.api !== undefined) return override.api ?? "https://api.telegram.org";
    const v = env("SIGIL_TELEGRAM_API").replace(/\/$/, "");
    return LOCAL.test(v) ? v : "https://api.telegram.org";
  },
  get token(): string | null {
    if (override && override.token !== undefined) return override.token && TOKEN.test(override.token) ? override.token : null;
    const real = env("TELEGRAM_BOT_TOKEN");
    if (TOKEN.test(real)) return real;
    const test = env("SIGIL_TELEGRAM_TEST_TOKEN");
    return TOKEN.test(test) && LOCAL.test(this.api) ? test : null;
  },
  get secret(): string | null {
    const v = override && override.secret !== undefined ? (override.secret ?? "") : env("TELEGRAM_WEBHOOK_SECRET");
    return SECRET.test(v) ? v : null;
  },
  get username(): string | null {
    const v = (override && override.username !== undefined ? (override.username ?? "") : env("TELEGRAM_BOT_USERNAME")).replace(/^@/, "");
    return USERNAME.test(v) ? v : null;
  },
  get miniAppName(): string | null {
    const v = override && override.miniApp !== undefined ? (override.miniApp ?? "") : env("TELEGRAM_MINIAPP_NAME");
    return /^[A-Za-z0-9_]{3,30}$/.test(v) ? v : null;
  },
  /** The bot runs only with all three: a token, a webhook secret and its username. */
  get enabled(): boolean {
    return !!this.token && !!this.secret && !!this.username;
  },
  /** What is missing, in plain words, for the site and the vault to say. */
  get missing(): string[] {
    const out: string[] = [];
    if (!this.token) out.push("TELEGRAM_BOT_TOKEN");
    if (!this.secret) out.push("TELEGRAM_WEBHOOK_SECRET");
    if (!this.username) out.push("TELEGRAM_BOT_USERNAME");
    return out;
  },
};
