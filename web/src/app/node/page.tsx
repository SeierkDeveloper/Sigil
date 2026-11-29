import type { Metadata } from "next";
import { PageHeader } from "@/components/PageHeader";
import { PageLinks } from "@/components/PageLinks";
import { CodeBlock } from "@/components/CodeBlock";
import { ArrowIcon } from "@/components/icons";
import { site } from "@/lib/site";

export const metadata: Metadata = {
  title: "Your own node",
  description:
    "Your AI self answering in Telegram around the clock, from a server in your own cloud account. It holds one app key you made for it; Sigil does not run it and holds none of its keys.",
};

const RENDER = `https://render.com/deploy?repo=${site.githubUrl}`;
const OCEAN = `https://cloud.digitalocean.com/apps/new?repo=${site.githubUrl}/tree/main`;

const docker = [
  `git clone ${site.githubUrl}.git && cd Sigil`,
  "docker build -f deploy/node/Dockerfile -t sigil-node .",
  `docker run -d --restart unless-stopped -e SIGIL_APP_KEY=<the node's key> -e SIGIL_URL=${site.url} sigil-node`,
].join("\n");

const steps = [
  {
    n: "1",
    title: "Make the node's key in your vault",
    text: "Open your vault, then Telegram, then Your own node. Pick the folders it may read, and your vault makes an app key for it, wraps your Telegram key and your AI self's settings for that key alone, and shows the key once. Copy it.",
  },
  {
    n: "2",
    title: "Deploy it to your own account",
    text: "Use one of the buttons below, or build and run the image yourself. Paste the key when you are asked for SIGIL_APP_KEY. The key is kept in your cloud account's settings, never in the repository.",
  },
  {
    n: "3",
    title: "Wait for it to check in",
    text: "Within a minute of starting it checks in. Your vault's Telegram section, and /node in the bot, say when it is online. Then set the mode to Your own node.",
  },
];

export default function NodePage() {
  return (
    <div className="page">
      <div className="container">
        <PageHeader
          eyebrow="Your own node"
          title="Your AI self in Telegram, around the clock, on a server of your own"
          lead="Your own node is the Sigil connector running in your own cloud account. It drafts replies in your words, answers your questions and runs your routines in Telegram while your vault is closed. Sigil does not run it and holds none of its keys."
        />

        <section className="page-section" aria-labelledby="holds-title">
          <h2 id="holds-title" className="section-title">
            What it holds
          </h2>
          <div className="fact-grid">
            <div className="pillar">
              <h3 className="pillar-title">One app key you made</h3>
              <p className="pillar-text">It opens only the folders you gave the node. Every read it makes is in your read log, like any app&apos;s.</p>
            </div>
            <div className="pillar">
              <h3 className="pillar-title">The Telegram key, wrapped for it</h3>
              <p className="pillar-text">Your vault wraps the key the bot seals your Telegram messages to, for this app key only. It opens what the bot sealed for you, and nothing sealed to your vault itself.</p>
            </div>
            <div className="pillar">
              <h3 className="pillar-title">Your AI self&apos;s settings</h3>
              <p className="pillar-text">Its rules and your model key, wrapped for the node when you let it answer as your AI self. Without a model key it still drafts from your own earlier replies.</p>
            </div>
          </div>
        </section>

        <section className="page-section" aria-labelledby="steps-title">
          <h2 id="steps-title" className="section-title">
            Three steps
          </h2>
          <div className="grid grid-2">
            {steps.map((s) => (
              <article key={s.n} className="card">
                <span className="card-number">{s.n}</span>
                <h3 className="card-title">{s.title}</h3>
                <p className="card-text">{s.text}</p>
              </article>
            ))}
            <article className="card">
              <span className="card-number">Deploy</span>
              <h3 className="card-title">One click, in your own account</h3>
              <p className="card-text">Each button opens your provider with this repository and a worker that runs the node. You sign in there; the provider asks for the key.</p>
              <div className="row">
                <a className="button button-primary" href={RENDER} target="_blank" rel="noopener noreferrer">
                  Deploy on Render <ArrowIcon />
                </a>
                <a className="button" href={OCEAN} target="_blank" rel="noopener noreferrer">
                  Deploy on DigitalOcean <ArrowIcon />
                </a>
              </div>
            </article>
          </div>
        </section>

        <section className="page-section" aria-labelledby="docker-title">
          <h2 id="docker-title" className="section-title">
            Or on any machine with Docker
          </h2>
          <p className="section-lead">Build the image from the repository and start it with the node&apos;s key. It restarts by itself after a reboot.</p>
          <CodeBlock code={docker} label="Terminal" />
        </section>

        <section className="page-section" aria-labelledby="plain-title">
          <h2 id="plain-title" className="section-title">
            Plainly
          </h2>
          <div className="fact-grid">
            <div className="pillar">
              <h3 className="pillar-title">What it costs</h3>
              <p className="pillar-text">Whatever your cloud provider charges for a small worker. Sigil charges nothing for it.</p>
            </div>
            <div className="pillar">
              <h3 className="pillar-title">How to stop it</h3>
              <p className="pillar-text">Delete the service in your cloud account, and revoke its key in your vault under Apps. A revoked key stops working with its very next request.</p>
            </div>
            <div className="pillar">
              <h3 className="pillar-title">What it does not do</h3>
              <p className="pillar-text">
                It answers only from the folders you gave it. Meetings between two AI selves still run in an open vault. Drafts written by your model need your model key, from the AI self settings your vault wrapped for it.
              </p>
            </div>
          </div>
        </section>

        <PageLinks hrefs={["/connector", "/security", "/threat-model"]} />
      </div>
    </div>
  );
}
