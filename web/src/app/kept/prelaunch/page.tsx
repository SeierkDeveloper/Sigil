import type { Metadata } from "next";
import { PageHeader } from "@/components/PageHeader";
import { PrelaunchFlow } from "./PrelaunchFlow";

export const metadata: Metadata = {
  title: "Verified from block one | Kept",
  description: "Claim your token before you launch it. Kept watches your launch wallet and verifies the token the moment it exists.",
};

const steps = [
  "Name your website, your X account and the wallet you will launch from.",
  "Put a proof line on your site and sign a message with the launch wallet. Signing is free and sends nothing.",
  "Kept seals the pre-claim on chain, before your token exists, and watches the wallet.",
  "Launch. The token your wallet creates is verified within seconds, and its page shows it was claimed before block one.",
];

export default function PrelaunchPage() {
  return (
    <div className="page kept">
      <div className="container">
        <PageHeader eyebrow="Kept" title="Verified from block one" lead="Claim your token before it exists. Buyers on your launch see it is yours from the first block, and copies made after it never stand a chance." />
        <div className="kept-claim-layout">
          <PrelaunchFlow />
          <aside className="panel kept-claim-aside" aria-labelledby="how-title">
            <h2 id="how-title" className="kept-subtitle">
              How it works
            </h2>
            <ul className="checklist">
              {steps.map((c) => (
                <li key={c}>
                  <span>{c}</span>
                </li>
              ))}
            </ul>
            <p className="small faint">Free. Launched already? Use the normal claim on your token&apos;s page.</p>
          </aside>
        </div>
      </div>
    </div>
  );
}
