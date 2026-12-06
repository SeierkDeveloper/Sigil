import type { Metadata } from "next";
import { PageHeader } from "@/components/PageHeader";
import { PageLinks } from "@/components/PageLinks";
import { StatsBoard } from "@/components/live/StatsBoard";
import { CodeBlock } from "@/components/CodeBlock";
import { site } from "@/lib/site";

export const metadata: Metadata = {
  title: "Stats",
  description: "Vaults, memories, reads, seals and matches, every hour and every day, and how fast the server answers. Read live from the server.",
};

export default function StatsPage() {
  return (
    <div className="page">
      <div className="container">
        <PageHeader
          eyebrow="Stats"
          title="Sigil, hour by hour"
          lead="Everything behind the numbers on the homepage, read from the server every minute. Counts and times only. Nothing here names a person, a vault or a memory."
        />

        <StatsBoard />

        <section className="page-section page-section-narrow" aria-labelledby="self-title">
          <h2 id="self-title" className="section-title">
            Ask it yourself
          </h2>
          <p className="section-lead">The same public endpoint this page uses. No key is needed.</p>
          <CodeBlock code={`curl ${site.url}/api/stats/detail`} label="Terminal" />
        </section>

        <PageLinks hrefs={["/status", "/seals", "/docs/api"]} />
      </div>
    </div>
  );
}
