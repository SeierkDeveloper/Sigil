// A Telegram Desktop export (result.json, format JSON) of a made-up account,
// built the way Telegram writes it: the account, contacts, one-to-one chats, a
// group the owner writes in, a channel (left out on import) and Saved Messages.
// The owner writes the way many people do on a phone: lower case, no full
// stops, short, "i'll" and "don't", the odd "haha". Every name is invented.

export const OWNER = { id: 1001, first: "Sam", last: "Rivera" };
export const MAYA = { id: 2002, name: "Maya Lind" };
export const JONAS = { id: 3003, name: "Jonas Berg" };

type Line = [who: "me" | "them", text: string];

const start = Date.UTC(2026, 7, 3, 9, 0); // 3 August 2026

let nextId = 1;

function messages(chatPerson: { id: number; name: string }, days: Line[][], from = start) {
  const out: Record<string, unknown>[] = [];
  days.forEach((day, d) => {
    let t = from + d * 2 * 86_400_000 + (d % 5) * 3_600_000;
    for (const [who, text] of day) {
      t += 60_000 + (text.length % 7) * 20_000;
      const me = who === "me";
      out.push({
        id: nextId++,
        type: "message",
        date: new Date(t).toISOString().slice(0, 19),
        date_unixtime: String(Math.floor(t / 1000)),
        from: me ? `${OWNER.first} ${OWNER.last}` : chatPerson.name,
        from_id: me ? `user${OWNER.id}` : `user${chatPerson.id}`,
        text: text.includes("https://") ? [text.split("https://")[0], { type: "link", text: `https://${text.split("https://")[1]}` }] : text,
        text_entities: [{ type: "plain", text }],
      });
    }
  });
  return out;
}

const MAYA_DAYS: Line[][] = [
  [["them", "hey are you around this weekend?"], ["me", "yeah should be, what's up"], ["them", "thinking brunch on sunday"], ["me", "sounds good, 11?"], ["them", "perfect"]],
  [["them", "thanks for helping me move yesterday"], ["me", "anytime haha"], ["them", "my back hurts though"], ["me", "same lol"]],
  [["them", "how are you doing"], ["me", "good good, busy week. you?"], ["them", "tired but ok"], ["me", "coffee tomorrow?"], ["them", "yes please"]],
  [["them", "did you see the photos i sent"], ["me", "not yet, will check tonight"], ["me", "ok these are amazing"]],
  [["them", "thank you!!"], ["me", "anytime"]],
  [["them", "sorry i'm late, bus didn't come"], ["me", "no worries, i'm at the back table"]],
  [["them", "good night"], ["me", "night"]],
  [["them", "happy birthday!!"], ["me", "thank youuu"], ["them", "what are you doing to celebrate"], ["me", "dinner with my sister, nothing big"]],
  [["them", "can you bring the speaker on saturday?"], ["me", "yep i'll bring it"]],
  [["them", "thanks for the speaker"], ["me", "anytime"], ["them", "you're the best"], ["me", "i know haha"]],
  [["them", "hey"], ["me", "hey"], ["them", "do you have the recipe for that pasta"], ["me", "let me check, i think it's in my notes"]],
  [["them", "how was the trip"], ["me", "so good, i'll show you pics"], ["them", "can't wait"]],
  [["them", "thanks again for dinner"], ["me", "anytime, next one's on you haha"]],
  [["them", "are you free thursday evening?"], ["me", "should be, what time"], ["them", "7?"], ["me", "works"]],
  [["them", "congrats on the new job!!"], ["me", "thank you, still can't believe it"]],
  [["them", "good morning"], ["me", "morning"]],
  [["them", "thank you so much"], ["me", "no worries"]],
  [["them", "sorry for the late reply"], ["me", "no worries at all"]],
  [["them", "how's it going"], ["me", "pretty good, you?"]],
  [["them", "thanks for listening yesterday"], ["me", "anytime, always here"]],
];

const JONAS_DAYS: Line[][] = [
  [["them", "Hi Sam, can you send me the Q3 deck?"], ["me", "sure, i'll send it tomorrow morning"], ["them", "Thanks, appreciate it"], ["me", "no problem"]],
  [["them", "Are we still on for Thursday at 2?"], ["me", "yep, see you then"]],
  [["them", "Can you review the contract draft when you get a chance?"], ["me", "let me check and get back to you"]],
  [["them", "Thanks!"], ["me", "no problem"]],
  [["them", "Quick one: is the launch still the 15th?"], ["me", "as far as i know yes, i'll confirm with the team"]],
  [["them", "Thanks for the notes"], ["me", "no problem"]],
  [["them", "Did the invoice go out?"], ["me", "not yet, will do it today"]],
  [["them", "Good morning Sam"], ["me", "morning"]],
  [["them", "Thanks for jumping on that call"], ["me", "anytime"]],
  [["them", "Can we move our 1:1 to Friday?"], ["me", "sure, friday works"]],
];

const GROUP_DAYS: Line[][] = [
  [["them", "who's taking notes today"], ["me", "i can"], ["them", "thanks sam"]],
  [["them", "decided: we go with the blue palette"], ["me", "nice, i'll update the mocks"]],
  [["them", "deck is here https://example.org/deck"], ["me", "thanks"]],
];

export function telegramExport(): Record<string, unknown> {
  nextId = 1;
  const group = messages({ id: 4004, name: "Lena Park" }, GROUP_DAYS, start + 86_400_000);
  return {
    about: "Here is the data you requested. Remember: Telegram is ad free, it doesn't sell your data.",
    personal_information: { user_id: OWNER.id, first_name: OWNER.first, last_name: OWNER.last, phone_number: "+00 0000 000000", username: "@sam_example", bio: "" },
    contacts: {
      about: "This is your contact list.",
      list: [
        { user_id: MAYA.id, first_name: "Maya", last_name: "Lind", phone_number: "+00 1111 111111", date: "2025-01-04T10:00:00", date_unixtime: "1735984800" },
        { user_id: JONAS.id, first_name: "Jonas", last_name: "Berg", phone_number: "+00 2222 222222", date: "2025-03-11T10:00:00", date_unixtime: "1741687200" },
      ],
    },
    chats: {
      about: "This page lists all chats from this export.",
      list: [
        { name: MAYA.name, type: "personal_chat", id: MAYA.id, messages: messages(MAYA, MAYA_DAYS) },
        { name: JONAS.name, type: "personal_chat", id: JONAS.id, messages: messages(JONAS, JONAS_DAYS, start + 3_600_000) },
        { name: "Design team", type: "private_supergroup", id: 4004, messages: group },
        {
          name: "Morning News",
          type: "public_channel",
          id: 5005,
          messages: [{ id: 9001, type: "message", date: "2026-08-04T07:00:00", date_unixtime: "1785826800", from: "Morning News", from_id: "channel5005", text: "Today's headlines" }],
        },
        {
          type: "saved_messages",
          id: OWNER.id,
          messages: [
            { id: 9101, type: "message", date: "2026-08-10T08:00:00", date_unixtime: "1786348800", from: "Sam Rivera", from_id: `user${OWNER.id}`, text: "parked on level 3, spot 41" },
            { id: 9102, type: "message", date: "2026-08-10T18:00:00", date_unixtime: "1786384800", from: "Sam Rivera", from_id: `user${OWNER.id}`, text: "book the dentist for september" },
            { id: 9103, type: "service", date: "2026-08-11T08:00:00", date_unixtime: "1786435200", actor: "Sam Rivera", action: "pin_message" },
          ],
        },
      ],
    },
  };
}
