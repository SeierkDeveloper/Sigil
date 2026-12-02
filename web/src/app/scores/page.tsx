import type { Metadata } from "next";
import Link from "next/link";
import { PageHeader } from "@/components/PageHeader";
import { PageLinks } from "@/components/PageLinks";
import { AppScores } from "@/components/live/AppScores";

export const metadata: Metadata = {
  title: "App scores",
  description: "How AI apps read people's vaults, from the privacy scores owners chose to share as proofs. Each one is checked against a sealed read log, and no log is shown.",
};

const steps = [
  { title: "Your vault scores the app", text: "From your own read log of the last 30 days, in your browser: how much it read, how many folders, protected reads, how often and its writes." },
  { title: "You choose to share it", text: "Your vault signs the score and its five parts with a key it makes for that app alone. Nothing of the log goes with it." },
  { title: "The site checks it", text: "It computes the same score from the entries it sealed in your log for that app, and refuses one that differs." },
  { title: "It counts once sealed", text: "The statement is sealed with the hour. It counts for 90 days, one score per vault and app, until you withdraw it." },
];

export default function ScoresPage() {
  return (
    <div className="page">
      <div className="container">
        <PageHeader
          eyebrow="App scores"
          title="How apps read, from owners who shared"
          lead="Every vault scores the apps it lets in, from its own read log. Owners who choose to share that score as a proof add up to this picture. You learn how an app behaves, and nobody shares a log."
        />

        <section className="page-section" aria-labelledby="board-title">
          <div className="section-header">
            <h2 id="board-title" className="section-title">
              Apps, by how many owners shared
            </h2>
            <p className="section-lead">
              100 means an app read nothing. Each part of the score shows how many points it took away on average. Open the proofs behind an app to check any one of them.
            </p>
          </div>
          <AppScores />
        </section>

        <section className="page-section" aria-labelledby="how-title">
          <div className="split split-top">
            <div>
              <p className="eyebrow">How a score is shared</p>
              <h2 id="how-title" className="section-title">
                A proof of a score, never the log
              </h2>
              <ol className="mini-steps">
                {steps.map((s) => (
                  <li key={s.title}>
                    <strong>{s.title}.</strong> {s.text}
                  </li>
                ))}
              </ol>
            </div>
            <div className="grid app-scores-facts">
              <article className="card">
                <span className="card-number">Shown</span>
                <h3 className="card-title">The app and its score</h3>
                <p className="card-text">The app by the name the owner&apos;s vault knows it by, the score, the points each part took away, and the 30 days it covers.</p>
              </article>
              <article className="card">
                <span className="card-number">Hidden</span>
                <h3 className="card-title">The log and the owner</h3>
                <p className="card-text">Which memories and folders were read and when, everything in the vault, and who the owner is, unless they sign with their vault&apos;s own key.</p>
              </article>
            </div>
          </div>
        </section>

        <section className="page-section" aria-labelledby="limits-title">
          <h2 id="limits-title" className="section-title">
            What the picture says, and what it does not
          </h2>
          <div className="grid grid-2">
            <article className="card">
              <span className="card-number">It says</span>
              <h3 className="card-title">How much each app read</h3>
              <p className="card-text">
                Every score is signed by the vault that made it and checked against the read log this site sealed. One vault counts once for each app: sharing again replaces
                its earlier score.
              </p>
            </article>
            <article className="card">
              <span className="card-number">It does not say</span>
              <h3 className="card-title">What an app did with it</h3>
              <p className="card-text">
                A score counts reads, not intent. The app&apos;s name is the owner&apos;s own label, and the check rests on this site&apos;s seals. It is not a zero-knowledge
                proof: the score is shown. More in the <Link href="/docs#privacy-score">docs</Link>.
              </p>
            </article>
          </div>
        </section>

        <PageLinks hrefs={["/verify", "/seals", "/threat-model"]} />
      </div>
    </div>
  );
}
