// What the bot hands the owner's vault or node, sealed, and what comes back.
//
// An item is one thing the bot received that needs the owner's memory: a DM in
// the owner's business chats, a question in the bot chat, an inline query, a
// group to catch up on, a routine that is due. The server keeps it as a sealed
// box to the Telegram key with only what it needs to route the answer in the
// clear (which chat, which business connection). An open vault (in a browser or
// in the Mini App) or the owner's node opens it, works on it with the owner's
// memory and model, and sends back a result: a draft, an answer with its
// sources, a summary. Whether the server may post a result into the chat is set
// by the owner's privacy mode; in Sealed mode it posts none.

export type ItemKind = "dm" | "mine" | "ask" | "inline" | "catchup" | "group" | "routine" | "edit" | "check" | "reminder" | "gmem";

export const ITEM_KINDS: readonly ItemKind[] = ["dm", "mine", "ask", "inline", "catchup", "group", "routine", "edit", "check", "reminder", "gmem"];

export interface TgPerson {
  /** Telegram's user id, as a string. */
  id: string;
  name: string;
  username: string | null;
}

/** A message someone sent the owner in a business chat. */
export interface DmPayload {
  kind: "dm";
  from: TgPerson;
  text: string;
  at: string;
  /** The first message this chat sent since the owner connected: the bot asks "Who is this?". */
  first: boolean;
  /** Set when a photo, voice note or file came with it (the media itself is not kept). */
  media: string | null;
}

/** A message the owner sent in a business chat: what their voice and their promises are learned from. */
export interface MinePayload {
  kind: "mine";
  to: TgPerson;
  text: string;
  at: string;
}

export interface AskPayload {
  kind: "ask";
  question: string;
  at: string;
}

export interface InlinePayload {
  kind: "inline";
  query: string;
  at: string;
}

export interface CatchupPayload {
  kind: "catchup";
  chat: string;
  at: string;
}

/** A group message kept for the owner to catch up on, or for the group's shared memory. */
export interface GroupPayload {
  kind: "group" | "gmem";
  chat: string;
  from: TgPerson;
  text: string;
  at: string;
  /** It mentions the owner, or replies to the owner. */
  forMe: boolean;
  replyTo: string | null;
}

export interface RoutinePayload {
  kind: "routine";
  routineId: string;
  at: string;
}

/** The owner changed a draft before it was sent: the change is a lesson for how they write. */
export interface EditPayload {
  kind: "edit";
  to: TgPerson;
  original: string;
  edited: string;
  at: string;
}

/** Something the owner told the bot: checked against the vault for memories that disagree. */
export interface CheckPayload {
  kind: "check";
  text: string;
  at: string;
}

export interface ReminderPayload {
  kind: "reminder";
  promiseId: string;
  at: string;
}

export type ItemPayload = DmPayload | MinePayload | AskPayload | InlinePayload | CatchupPayload | GroupPayload | RoutinePayload | EditPayload | CheckPayload | ReminderPayload;

/** A source of an answer, as the chat shows it: its number, and a way to open it in the vault. */
export interface ResultSource {
  n: number;
  id: string;
  title: string;
}

/** What a processor sends back for an item. */
export type ItemResult =
  | { kind: "draft"; to: string; text: string; who: string[] | null; basis: DraftBasis; auto: AutoVerdict | null; sources: ResultSource[] }
  | { kind: "answer"; text: string; sources: ResultSource[]; dropped: number }
  | { kind: "summary"; text: string }
  | { kind: "notice"; text: string; buttons?: { text: string; start: string }[] }
  | { kind: "none" };

/** Where a draft came from: written by the owner's model, one of the owner's own earlier replies, or a holding reply in the owner's words. */
export type DraftBasis = "model" | "example" | "holding";

/** For a draft the owner's rules let the self send on its own: sent, and under which rule; or why it waits. */
export type AutoVerdict = { send: true; rule: string } | { send: false; reason: string };

export const MAX_RESULT_TEXT = 3500;

/** A result with its text clipped to what a chat message holds, and nothing that is not plain text. */
export function cleanResult(r: ItemResult): ItemResult {
  const clip = (s: string, n = MAX_RESULT_TEXT) => String(s ?? "").replace(/\r\n/g, "\n").slice(0, n);
  const sources = (list: ResultSource[] | undefined) =>
    (list ?? []).slice(0, 8).map((s) => ({ n: Math.max(1, Math.min(99, Math.floor(Number(s.n) || 1))), id: String(s.id).slice(0, 64), title: clip(s.title, 60) }));
  switch (r.kind) {
    case "draft":
      return {
        kind: "draft",
        to: clip(r.to, 80),
        text: clip(r.text),
        who: r.who ? r.who.slice(0, 6).map((l) => clip(l, 300)) : null,
        basis: r.basis === "model" || r.basis === "example" ? r.basis : "holding",
        auto: r.auto ? (r.auto.send ? { send: true, rule: clip(r.auto.rule, 200) } : { send: false, reason: clip(r.auto.reason, 200) }) : null,
        sources: sources(r.sources),
      };
    case "answer":
      return { kind: "answer", text: clip(r.text), sources: sources(r.sources), dropped: Math.max(0, Math.floor(Number(r.dropped) || 0)) };
    case "summary":
      return { kind: "summary", text: clip(r.text) };
    case "notice":
      return { kind: "notice", text: clip(r.text, 1500), buttons: (r.buttons ?? []).slice(0, 4).map((b) => ({ text: clip(b.text, 40), start: String(b.start).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64) })) };
    default:
      return { kind: "none" };
  }
}
