import type { Metadata } from "next";
import Link from "next/link";
import { PageHeader } from "@/components/PageHeader";
import { PageLinks } from "@/components/PageLinks";
import { CodeBlock } from "@/components/CodeBlock";
import { site } from "@/lib/site";

export const metadata: Metadata = {
  title: "Memory for apps",
  description:
    "sigil-memory gives an AI app, an agent or a bot memory of the people who use it, in a few lines of code. Each person's memory lives in their own Sigil vault, encrypted on the app's side, with every memory and every read in front of them.",
};

const browserCode = `import { requestAccess, SigilClient } from "sigil-memory";

// From a click: the person allows a memory of your own, and picks what else you may read.
const access = await requestAccess({ vault: "${site.url}", appName: "Tutor", memory: true });
const sigil = new SigilClient(access);

await sigil.remember("Learning Spanish, prefers short lessons in the morning.");

const context = await sigil.context("plan today's lesson"); // one block of text for your prompt
const hits = await sigil.recall("spanish");                 // the memories, in full
await sigil.forget(hits[0].id);                             // only in your own folder`;

const serverCode = `import { SigilClient } from "sigil-memory";

// The same key works from your server, a worker or an agent (Node 20 or later).
const sigil = new SigilClient({ vault: "${site.url}", appKey: process.env.SIGIL_APP_KEY, appName: "Tutor" });

const context = await sigil.context(message);
const reply = await model.answer({ system: context, user: message });
await sigil.remember(\`Asked about \${topic}. Liked the short version.\`);`;

const calls: [string, string][] = [
  ["requestAccess({ vault, appName, memory: true })", "Opens the consent window from a click. The person allows a memory of your own and ticks any folders you may also read. Resolves with your app key."],
  ["memory()", "Your own folder and what you may do in it, or null when the person gave you reading only."],
  ["remember(text | { text, title, tags, expiresAt })", "Writes one memory to your own folder, encrypted on your side with that folder's key."],
  ["recall(question, { limit })", "The memories that best match, in full, from your own folder and the folders you were given. The search runs on your side; an empty question gives the newest."],
  ["context(question, { limit, maxChars })", "The same matches as one block of text, ready for a model's prompt. Empty when nothing matches."],
  ["forget(ids)", "Deletes memories for good, only in your own folder. Anything else comes back as refused."],
  ["folders(), search(), read(), suggest(), requestProof()", "Everything Sign in with Sigil already did: read what was given, suggest to the inbox, ask for a proof instead of the data."],
];

export default function MemoryPage() {
  return (
    <div className="page">
      <div className="container">
        <PageHeader
          eyebrow="Memory for apps"
          title="Give your app a memory of the people who use it"
          lead="sigil-memory gives an AI app, an agent or a bot memory in a few lines of code. Each person's memory lives in their own Sigil vault, encrypted on your side before it is sent. You run no database for it, you never hold it on a server in the clear, and the person sees every memory and every read."
        />

        <section className="page-section" aria-labelledby="install-title">
          <h2 id="install-title" className="section-title">
            Install
          </h2>
          <CodeBlock code="npm install sigil-memory" label="Terminal" />
          <p className="muted">One ES module with the Sigil core inside, with types. It runs in the browser and in Node 20 or later. MIT licence.</p>
        </section>

        <section className="page-section" aria-labelledby="calls-title">
          <h2 id="calls-title" className="section-title">
            In the browser
          </h2>
          <CodeBlock code={browserCode} label="JavaScript" />
        </section>

        <section className="page-section" aria-labelledby="server-title">
          <h2 id="server-title" className="section-title">
            On your server or in your agent
          </h2>
          <CodeBlock code={serverCode} label="JavaScript" />
          <p className="muted">
            Keep the app key the way you keep a password. It opens only your own folder and what the person ticked, and it stops working the moment they
            revoke it.
          </p>
        </section>

        <section className="page-section" aria-labelledby="path-title">
          <h2 id="path-title" className="section-title">
            The path of one memory
          </h2>
          <ol className="flow">
            <li className="flow-step">
              <span className="card-number">01</span>
              <h3 className="card-title">The person allows it</h3>
              <p className="card-text">
                A window from their vault shows your app&apos;s name and address. They allow a memory of your own and tick any folders you may also read.
                Their vault makes one folder for you, named after your app, and an app key for you alone.
              </p>
            </li>
            <li className="flow-step">
              <span className="card-number">02</span>
              <h3 className="card-title">Your app remembers</h3>
              <p className="card-text">
                Each memory is encrypted where your code runs, with your folder&apos;s key. The server stores ciphertext and checks that you write only your
                own folder. The write goes into the person&apos;s read log, sealed every hour.
              </p>
            </li>
            <li className="flow-step">
              <span className="card-number">03</span>
              <h3 className="card-title">Your app recalls</h3>
              <p className="card-text">
                In any later session, on any device, recall decrypts and searches on your side. The question you search with is never sent; the server
                only learns that the index was read.
              </p>
            </li>
            <li className="flow-step">
              <span className="card-number">04</span>
              <h3 className="card-title">The person stays in charge</h3>
              <p className="card-text">
                They read, edit and delete what you remembered in their vault, under Agents. One click cuts you off, and your next call fails.
              </p>
            </li>
          </ol>
        </section>

        <section className="page-section" aria-labelledby="ref-title">
          <h2 id="ref-title" className="section-title">
            The calls
          </h2>
          <div className="table-wrap">
            <table className="table table-wide">
              <thead>
                <tr>
                  <th>Call</th>
                  <th>What it does</th>
                </tr>
              </thead>
              <tbody>
                {calls.map(([name, text]) => (
                  <tr key={name}>
                    <td>
                      <code>{name}</code>
                    </td>
                    <td>{text}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section className="page-section" aria-labelledby="why-title">
          <h2 id="why-title" className="section-title">
            What it changes for you
          </h2>
          <div className="fact-grid">
            <div className="pillar">
              <h3 className="pillar-title">No user database to run</h3>
              <p className="pillar-text">What your app knows about each person lives in their own vault, not in a database you have to run, back up and protect.</p>
            </div>
            <div className="pillar">
              <h3 className="pillar-title">Memory that follows the person</h3>
              <p className="pillar-text">The same memory on their phone, their laptop and your server, from the first session to the hundredth, with nothing to sync yourself.</p>
            </div>
            <div className="pillar">
              <h3 className="pillar-title">Free</h3>
              <p className="pillar-text">
                Up to 300 memories an hour per app on any vault, and 1,000, 3,000 or 10,000 for holders of the token, by tier. No key to buy, no plan.
              </p>
            </div>
          </div>
        </section>

        <section className="page-section" aria-labelledby="more-title">
          <h2 id="more-title" className="section-title">
            More
          </h2>
          <p>
            The whole consent flow, proofs and keys are in the <Link href="/docs#sign-in-with-sigil">docs</Link>. The source of the package is in the{" "}
            <Link href="/open-source">open repository</Link>, next to a complete example app.
          </p>
        </section>

        <PageLinks hrefs={["/docs", "/connector", "/security"]} />
      </div>
    </div>
  );
}
