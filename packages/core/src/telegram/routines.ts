// Routines in plain words: "every weekday at 8:30 send me my day", "every
// Friday at 5pm catch me up on Design team", "every evening remind me to log my
// hours", "when Sam writes, draft a reply and ask me".
//
// A routine is read into a schedule and an action by plain rules, on the
// device. The bot keeps the schedule (the times and days, which it needs to
// wake the routine) and the kind of action; what the routine says (the
// reminder's words, the question, the group, the person) stays in the owner's
// encrypted Telegram settings and is opened only by their vault or node.

export type RoutineAction =
  | { kind: "day" }
  | { kind: "week" }
  | { kind: "promises" }
  | { kind: "catchup"; group: string }
  | { kind: "ask"; question: string }
  | { kind: "remind"; text: string }
  | { kind: "checkin" }
  | { kind: "draft"; person: string }
  | { kind: "tell"; person: string };

export type RoutineSchedule =
  | { kind: "daily"; days: number[]; time: string; timeZone: string }
  | { kind: "hourly"; every: number }
  | { kind: "when"; person: string };

export interface Routine {
  id: string;
  /** What the owner wrote. */
  words: string;
  schedule: RoutineSchedule;
  action: RoutineAction;
  on: boolean;
  createdAt: string;
}

/** The part of a routine the bot keeps, to know when to wake it. Nothing of what it says. */
export interface RoutineTiming {
  id: string;
  schedule: Exclude<RoutineSchedule, { kind: "when" }>;
  action: RoutineAction["kind"];
  on: boolean;
}

export type ParsedRoutine = { ok: true; schedule: RoutineSchedule; action: RoutineAction } | { ok: false; reason: string };

const DAY_NAMES: [RegExp, number][] = [
  [/\b(sun|sunday|sundays)\b/, 0],
  [/\b(mon|monday|mondays)\b/, 1],
  [/\b(tue|tues|tuesday|tuesdays)\b/, 2],
  [/\b(wed|wednesday|wednesdays)\b/, 3],
  [/\b(thu|thur|thurs|thursday|thursdays)\b/, 4],
  [/\b(fri|friday|fridays)\b/, 5],
  [/\b(sat|saturday|saturdays)\b/, 6],
];

const pad = (n: number) => String(n).padStart(2, "0");

function readTime(t: string): string | null {
  if (/\bnoon\b|\bmidday\b/.test(t)) return "12:00";
  if (/\bmidnight\b/.test(t)) return "00:00";
  const m = /\bat (\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)?\b/.exec(t) ?? /\b(\d{1,2})[:.](\d{2})\s*(am|pm)?\b/.exec(t) ?? /\b(\d{1,2})()\s*(am|pm)\b/.exec(t);
  if (!m) return null;
  let h = Number(m[1]);
  const mi = m[2] ? Number(m[2]) : 0;
  const ap = m[3];
  if (ap === "pm" && h < 12) h += 12;
  if (ap === "am" && h === 12) h = 0;
  if (h > 23 || mi > 59) return null;
  return `${pad(h)}:${pad(mi)}`;
}

/** Reads a routine from plain words. The time zone is the owner's. */
export function parseRoutine(words: string, timeZone = "UTC"): ParsedRoutine {
  const raw = words.replace(/\s+/g, " ").trim();
  const t = raw.toLowerCase();
  if (raw.length < 6) return { ok: false, reason: "Say when and what, for example: every weekday at 8:30 send me my day." };
  if (raw.length > 300) return { ok: false, reason: "Keep a routine under 300 characters." };

  // When someone writes: an event, not a time.
  const when = /^(?:when(?:ever)?|if)\s+(.+?)\s+(?:writes|messages|texts|sends|dms)(?: me)?[,:]?\s*(.*)$/i.exec(raw);
  if (when) {
    const person = when[1].replace(/^@/, "").trim();
    const rest = when[2].toLowerCase();
    if (!person) return { ok: false, reason: "Name the person, for example: when Sam writes, draft a reply." };
    const action: RoutineAction = /\bdraft\b|\breply\b|\banswer\b/.test(rest) ? { kind: "draft", person } : { kind: "tell", person };
    return { ok: true, schedule: { kind: "when", person }, action };
  }

  // The schedule.
  let schedule: RoutineSchedule | null = null;
  const hourly = /\bevery (\d{1,2}|two|three|four|six|twelve)?\s*hours?\b|\bhourly\b/.exec(t);
  if (hourly) {
    const word = { two: 2, three: 3, four: 4, six: 6, twelve: 12 }[hourly[1] as "two"];
    const every = word ?? (hourly[1] ? Number(hourly[1]) : 1);
    if (!(every >= 1 && every <= 24)) return { ok: false, reason: "Say every 1 to 24 hours." };
    schedule = { kind: "hourly", every };
  } else {
    let days: number[] | null = null;
    if (/\b(weekday|weekdays|work ?day|work ?days|monday to friday|mon-fri)\b/.test(t)) days = [1, 2, 3, 4, 5];
    else if (/\b(weekend|weekends)\b/.test(t)) days = [0, 6];
    else {
      const named = DAY_NAMES.filter(([re]) => re.test(t)).map(([, d]) => d);
      if (named.length) days = named.sort();
    }
    const daily = /\b(every day|each day|daily|every morning|every evening|every night|each morning|each evening|every afternoon|mornings|evenings|nightly)\b/.test(t);
    if (!days && (daily || /\bevery\b/.test(t))) days = [0, 1, 2, 3, 4, 5, 6];
    let time = readTime(t);
    if (!time) {
      if (/\bmorning\b/.test(t)) time = "08:00";
      else if (/\bafternoon\b/.test(t)) time = "14:00";
      else if (/\bevening\b/.test(t)) time = "19:00";
      else if (/\bnight\b/.test(t)) time = "21:00";
    }
    if (!days) return { ok: false, reason: "Say when, for example: every Monday at 9, every weekday at 8:30, or every 4 hours." };
    schedule = { kind: "daily", days, time: time ?? "09:00", timeZone };
  }

  // The action.
  let action: RoutineAction | null = null;
  const remind = /\bremind me (?:to |about |of |that )?(.+)$/i.exec(raw);
  const catchup = /\bcatch me up (?:on|in|with) (.+?)(?:\s+(?:at|every|on)\b.*)?$/i.exec(raw);
  const ask = /\b(?:ask|tell me|answer)\s*(?:me|my self|myself)?\s*:?\s*(.+\?)\s*$/i.exec(raw);
  if (catchup) action = { kind: "catchup", group: catchup[1].replace(/^the /i, "").replace(/\s+group$/i, "").trim() };
  else if (remind) action = { kind: "remind", text: remind[1].replace(/\s+(?:at|every|on)\s+[\d\w: ]+$/i, "").trim() };
  else if (/\b(still here|check in|check-in|checkin)\b/.test(t)) action = { kind: "checkin" };
  else if (/\b(promise|promises|promised|owe|follow ?ups?)\b/.test(t)) action = { kind: "promises" };
  else if (/\b(my week|the week|week ahead|plan (?:my|the) week)\b/.test(t)) action = { kind: "week" };
  else if (/\b(my day|today|agenda|schedule|what is on|what's on|brief)\b/.test(t)) action = { kind: "day" };
  else if (ask) action = { kind: "ask", question: ask[1].trim() };
  if (!action) return { ok: false, reason: "Say what it should do: send me my day, my week, my promises, catch me up on a group, remind me to something, or ask a question." };
  if (action.kind === "remind" && !action.text) return { ok: false, reason: "Say what to remind you of." };
  if (action.kind === "catchup" && !action.group) return { ok: false, reason: "Name the group to catch up on." };
  return { ok: true, schedule, action };
}

const DAY_LABEL = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

export function scheduleWords(s: RoutineSchedule): string {
  if (s.kind === "when") return `When ${s.person} writes`;
  if (s.kind === "hourly") return s.every === 1 ? "Every hour" : `Every ${s.every} hours`;
  const d = [...s.days].sort().join(",");
  const days = d === "0,1,2,3,4,5,6" ? "Every day" : d === "1,2,3,4,5" ? "Every weekday" : d === "0,6" ? "Every weekend day" : `Every ${s.days.map((x) => DAY_LABEL[x]).join(" and ")}`;
  return `${days} at ${s.time}${s.timeZone && s.timeZone !== "UTC" ? ` (${s.timeZone})` : " UTC"}`;
}

export function actionWords(a: RoutineAction): string {
  switch (a.kind) {
    case "day":
      return "your day";
    case "week":
      return "your week";
    case "promises":
      return "your open promises";
    case "catchup":
      return `catch you up on ${a.group}`;
    case "ask":
      return `ask your self: ${a.question}`;
    case "remind":
      return `remind you to ${a.text}`;
    case "checkin":
      return "ask whether you are still here";
    case "draft":
      return "draft a reply and ask you";
    case "tell":
      return "tell you";
  }
}

export function routineWords(r: Pick<Routine, "schedule" | "action">): string {
  return `${scheduleWords(r.schedule)}: ${actionWords(r.action)}`;
}

/** Wall time in a zone as a UTC date, for one day. */
function zoned(y: number, mo: number, d: number, h: number, mi: number, timeZone: string): Date {
  const guess = new Date(Date.UTC(y, mo - 1, d, h, mi));
  const offset = (z: Date) => {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(z);
    const get = (k: string) => Number(parts.find((p) => p.type === k)?.value);
    return Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute")) - z.getTime();
  };
  const first = new Date(guess.getTime() - offset(guess));
  return new Date(guess.getTime() - offset(first));
}

function localParts(at: Date, timeZone: string): { y: number; mo: number; d: number; wd: number } {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", weekday: "short" }).formatToParts(at);
  const get = (k: string) => parts.find((p) => p.type === k)?.value ?? "";
  const wd = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(get("weekday"));
  return { y: Number(get("year")), mo: Number(get("month")), d: Number(get("day")), wd };
}

/** When a timed routine runs next, strictly after `after`. */
export function nextRun(s: Exclude<RoutineSchedule, { kind: "when" }>, after: Date): Date {
  if (s.kind === "hourly") {
    const step = s.every * 3_600_000;
    return new Date(Math.floor(after.getTime() / step) * step + step);
  }
  let zone = s.timeZone || "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
  } catch {
    zone = "UTC";
  }
  const [h, mi] = s.time.split(":").map(Number);
  for (let i = 0; i < 9; i++) {
    const day = new Date(after.getTime() + i * 86_400_000);
    const p = localParts(day, zone);
    if (!s.days.includes(p.wd)) continue;
    const run = zoned(p.y, p.mo, p.d, h, mi, zone);
    if (run.getTime() > after.getTime()) return run;
  }
  return new Date(after.getTime() + 7 * 86_400_000);
}

/** How many routines each tier keeps. Every tier keeps routines; holders keep more. */
export const ROUTINES_PER_TIER = { none: 3, bearer: 10, keeper: 25, warden: 50 } as const;
