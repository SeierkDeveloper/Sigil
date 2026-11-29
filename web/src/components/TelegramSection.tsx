import Link from "next/link";
import { ArrowIcon, FolderIcon, LockIcon, TelegramIcon } from "@/components/icons";
import { telegramLinks } from "@/lib/telegramLinks";

// What the Sigil bot does in Telegram, as the code does it.
const telegramFeatures = [
  {
    title: "Replies in your words",
    text: "Connect your chats through Telegram Business and your self drafts each reply from your memory. Send it with one tap, change it, or set rules for what it may answer alone.",
  },
  {
    title: "Your whole vault, in any chat",
    text: "Send /ask in the bot, or type @SigilVaultBot in any chat. Every sentence of the answer names the memory it came from.",
  },
  {
    title: "Sealed the moment it arrives",
    text: "Send a note, a voice message, a photo or a link. It is sealed into your inbox for your vault only, and the message leaves the chat.",
  },
  {
    title: "Your yes, and one command to stop",
    text: "A step above your limits waits for your Approve. /lockdown revokes every app, ends every session and freezes your self at once.",
  },
  {
    title: "Proofs that show nothing",
    text: "Share a proof of a fact into any chat with /prove. Anyone can check it in their browser, and the value is in nothing you send.",
  },
  {
    title: "Always on, keys still yours",
    text: "Run your own node in one click and your self answers around the clock. The vault key never reaches our server or the bot.",
  },
];

const telegramCommands = ["/ask", "/catchup", "/prove", "/seal", "/approve", "/lockdown"];

/** The Telegram section: the bot, the channel and the community. On the home page and on /telegram. */
export function TelegramSection() {
  return (
      <section className="section tg-home" id="telegram">
        <div className="container">
          <div className="split">
            <div>
              <p className="eyebrow">Telegram</p>
              <h2 className="section-title">Your self, inside Telegram</h2>
              <p className="section-lead">
                The Sigil bot brings your vault to the app you already talk in. It drafts your replies, answers from everything you keep and locks
                it all with one command. It never holds your vault key.
              </p>
              <ul className="tg-home-links">
                {telegramLinks
                  .filter((l) => l.href)
                  .map((l) => (
                    <li key={l.key}>
                      <a href={l.href!} target="_blank" rel="noopener noreferrer" data-kind={l.key}>
                        <span className="tg-home-links-mark" aria-hidden="true">
                          <TelegramIcon />
                        </span>
                        <span className="tg-home-links-text">
                          <strong>{l.label}</strong>
                          {l.handle ? <span>{l.handle}</span> : null}
                        </span>
                        <ArrowIcon />
                      </a>
                    </li>
                  ))}
              </ul>
              <ul className="tg-home-commands" aria-label="Some of the bot's commands">
                {telegramCommands.map((c) => (
                  <li key={c}>{c}</li>
                ))}
              </ul>
            </div>
            <div className="inbox-preview tg-home-chat" aria-label="Example of a reply the bot drafts in your words">
              <div className="inbox-preview-card">
                <div className="inbox-preview-head">
                  <span className="mark" aria-hidden="true">
                    <TelegramIcon />
                  </span>
                  <p>
                    <strong>Sigil</strong>
                    <span>@SigilVaultBot</span>
                  </p>
                  <span className="badge">
                    <LockIcon /> Key stays with you
                  </span>
                </div>
                <div className="tg-home-thread" aria-hidden="true">
                  <p className="tg-home-in">
                    <span className="tg-home-from">Maya, in your chats</span>
                    Still on for Thursday? I can bring the slides.
                  </p>
                  <div className="tg-home-draft">
                    <span className="tg-home-label">Draft in your words</span>
                    <p>Yes, Thursday at 7 still works. Bring the slides and I will book the room.</p>
                  </div>
                </div>
                <ul className="inbox-preview-facts">
                  <li>
                    <FolderIcon />
                    <span>Written from</span>
                    <strong>Your own memory</strong>
                  </li>
                  <li>
                    <i aria-hidden="true" />
                    <span>Goes out</span>
                    <strong>When you tap Send</strong>
                  </li>
                </ul>
                <div className="inbox-preview-actions" aria-hidden="true">
                  <span data-kind="approve">Send</span>
                  <span>Edit</span>
                  <span>Skip</span>
                </div>
              </div>
            </div>
          </div>
          <div className="grid grid-3 tg-home-grid">
            {telegramFeatures.map((f) => (
              <article key={f.title} className="card">
                <h3 className="card-title">{f.title}</h3>
                <p className="card-text">{f.text}</p>
              </article>
            ))}
          </div>
          <p className="tg-home-note">
            Bot chats are not end-to-end encrypted. Send /privacy to the bot, or read the{" "}
            <Link href="/privacy" className="arrow-link">
              privacy page <ArrowIcon />
            </Link>
          </p>
        </div>
      </section>
  );
}
