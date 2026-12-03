import type { Metadata } from "next";
import Link from "next/link";
import { PageHeader } from "@/components/PageHeader";
import { TeamDesk } from "./TeamDesk";

export const metadata: Metadata = {
  title: "Your team's tools | Kept",
  description: "A verified team's own tools in Sigil Kept: official links anyone can check, team wallets watched on the chain, and signed updates its followers hear of.",
};

type Search = Promise<Record<string, string | string[] | undefined>>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

const parts = [
  "Official links: list your app, docs, Discord and contracts. Anyone pastes a link into the Kept check and sees whether it is yours.",
  "Team wallets: name them, and every move of your token in or out shows on your page, with how long each has held.",
  "Updates: news on your page, signed with your key and sealed, so nobody can change it after. Followers get a notification.",
];

export default async function TeamPage({ searchParams }: { searchParams: Search }) {
  const sp = await searchParams;
  const address = /^0x[0-9a-fA-F]{40}$/.test(one(sp.address)) ? one(sp.address) : "";
  return (
    <div className="page kept">
      <div className="container">
        <PageHeader eyebrow="Kept" title="Your team's tools" lead="For a verified token. Open them with the claim key you got when you claimed it. Everything is free." />
        <div className="kept-claim-layout">
          <TeamDesk address={address} />
          <aside className="panel kept-claim-aside" aria-labelledby="parts-title">
            <h2 id="parts-title" className="kept-subtitle">
              What you can add
            </h2>
            <ul className="checklist">
              {parts.map((p) => (
                <li key={p}>
                  <span>{p}</span>
                </li>
              ))}
            </ul>
            <p className="small faint">
              Not verified yet? <Link href={address ? `/kept/claim?address=${address}` : "/kept/claim"}>Claim your token</Link> first. Promises are added on the claim page.
            </p>
          </aside>
        </div>
      </div>
    </div>
  );
}
