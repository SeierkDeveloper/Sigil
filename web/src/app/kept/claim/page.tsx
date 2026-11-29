import type { Metadata } from "next";
import { PageHeader } from "@/components/PageHeader";
import { ClaimFlow } from "./ClaimFlow";

export const metadata: Metadata = {
  title: "Claim your token | Kept",
  description: "Claim your token in Sigil Kept for free. Prove it with a file on your website, and once Sigil approves, your page shows Verified and your promises.",
};

type Search = Promise<Record<string, string | string[] | undefined>>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

const checks = [
  "A file at /.well-known/sigil-kept.txt on your website, holding the token you get in the next step.",
  "Your homepage names the contract address in its HTML.",
  "When your site and X account are the ones your market listing names, you are verified at once. Otherwise Sigil looks at the claim first.",
  "Each promise is approved on its own, and then checked every hour.",
];

export default async function ClaimPage({ searchParams }: { searchParams: Search }) {
  const sp = await searchParams;
  const address = /^0x[0-9a-fA-F]{40}$/.test(one(sp.address)) ? one(sp.address) : "";
  const claimId = /^[A-Za-z0-9_-]{8,64}$/.test(one(sp.claim)) ? one(sp.claim) : "";
  return (
    <div className="page kept">
      <div className="container">
        <PageHeader eyebrow="Kept" title="Claim your token" lead="It is free. Prove the token is yours on your own website, add the promises you make, and Sigil checks them against the chain every hour once approved." />
        <div className="kept-claim-layout">
          <ClaimFlow address={address} claimId={claimId} />
          <aside className="panel kept-claim-aside" aria-labelledby="checks-title">
            <h2 id="checks-title" className="kept-subtitle">
              What Sigil checks
            </h2>
            <ul className="checklist">
              {checks.map((c) => (
                <li key={c}>
                  <span>{c}</span>
                </li>
              ))}
            </ul>
            <p className="small faint">No email and no payment. A verified page says the team runs the website it names; it says nothing about the token&apos;s price.</p>
          </aside>
        </div>
      </div>
    </div>
  );
}
