import type { Metadata } from "next";
import Link from "next/link";
import { PageHeader } from "@/components/PageHeader";
import { CodeBlock } from "@/components/CodeBlock";
import { site } from "@/lib/site";

export const metadata: Metadata = {
  title: "Kept for apps",
  description:
    "Sigil Kept where people trade: verified teams and their warnings next to every Robinhood Chain token, in the browser extension on DexScreener and FOMO, and on any launchpad, DEX or wallet with one line of code.",
};

const EXTENSION_ZIP = "/downloads/sigil-extension-0.3.0.zip";

const embedCode = `<script src="${site.url}/kept/embed.js" async></script>

<!-- Next to any token you list, an element with its contract address: -->
<span data-sigil-kept="0x1e786d31934fc64f450ee47e3f61b41516312f4e"></span>`;

const optionsCode = `<!-- A white mark for light pages -->
<span data-sigil-kept="0x..." data-sigil-kept-theme="light"></span>

<!-- Show only verified tokens and warnings, nothing for tokens not claimed yet -->
<span data-sigil-kept="0x..." data-sigil-kept-hide-unclaimed></span>`;

const apiCode = `GET ${site.url}/api/kept/status?tokens=0xabc...,0xdef...   (up to 50)

{
  "tokens": [
    {
      "address": "0x1e78...2f4e",
      "state": "verified",            // verified, unclaimed or unknown
      "name": "Sigil", "symbol": "SIGIL",
      "score": { "kept": 6, "decided": 6 },
      "alerts": [],                   // the last week: sold, liquidity, broken
      "copyOf": null,                 // the verified token this one copies
      "page": "${site.url}/kept/0x1e78...2f4e"
    }
  ]
}`;

const badgeCode = `<a href="${site.url}/kept/0x...">
  <img src="${site.url}/kept/badge/0x....svg" alt="Verified on Sigil Kept" height="22">
</a>`;

const marks: [string, string][] = [
  ["Verified on Sigil Kept", "Its team proved the token on its own website, and Sigil approved the claim."],
  ["Team wallet sold, Liquidity fell or Promise broke", "A verified token with a warning from the last seven days: a wallet the team named, or one Kept found on chain, sold the token; liquidity across its pools fell 30% or more within an hour; or a promise was not kept. It links to the record."],
  ["Not the verified token", "A listed token with the same name or ticker as a verified one. The mark links to the real one."],
  ["Not claimed on Sigil Kept", "Listed, but its team has not proved it yet. Hide this with data-sigil-kept-hide-unclaimed."],
];

export default function KeptAppsPage() {
  return (
    <div className="page">
      <div className="container">
        <PageHeader
          eyebrow="Kept for apps"
          title="Kept, where people trade"
          lead="Verified teams and their warnings next to every Robinhood Chain token: in the Sigil extension on DexScreener and FOMO, and on any launchpad, DEX or wallet with one line of code. Free, and nothing to sign up for."
        />

        <section className="page-section" aria-labelledby="marks-title">
          <h2 id="marks-title" className="section-title">
            What people see
          </h2>
          <div className="table-wrap">
            <table className="table table-wide">
              <thead>
                <tr>
                  <th>Mark</th>
                  <th>When</th>
                </tr>
              </thead>
              <tbody>
                {marks.map(([mark, when]) => (
                  <tr key={mark}>
                    <td>{mark}</td>
                    <td>{when}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section className="page-section" aria-labelledby="ext-title">
          <h2 id="ext-title" className="section-title">
            In your browser
          </h2>
          <p>
            The Sigil extension 0.3.0 shows the mark on DexScreener, FOMO, GeckoTerminal and the explorer, on the page of the token you are looking at. It
            fetches Kept&apos;s list every half hour and checks the page in your browser: the pages you visit and the addresses on them are never sent.
          </p>
          <div className="prose">
          <ol>
            <li>
              <a href={EXTENSION_ZIP} download>
                Download the extension
              </a>{" "}
              and unzip it. It works on a computer, in Chrome, Brave or Edge. Browser extensions do not run on phones.
            </li>
            <li>
              Open <code>chrome://extensions</code>, turn on Developer mode, choose Load unpacked and pick the unzipped folder.
            </li>
            <li>Open any Robinhood Chain token on DexScreener or FOMO.</li>
          </ol>
          </div>
          <p className="muted">
            The same extension saves pages and AI chats to your Sigil inbox once you connect it to a vault. Kept works without that.{" "}
            <Link href="/docs#extension">More in the docs</Link>.
          </p>
        </section>

        <section className="page-section" aria-labelledby="embed-title">
          <h2 id="embed-title" className="section-title">
            On your site
          </h2>
          <p>
            For launchpads, DEXs, wallets and token pages: add one script, then an element with the token&apos;s contract address wherever you want the
            mark. It asks Kept in batches of 50, updates every five minutes, follows pages that load more tokens as you scroll, and keeps its styles
            apart from yours.
          </p>
          <CodeBlock code={embedCode} label="HTML" />
          <CodeBlock code={optionsCode} label="HTML" />
        </section>

        <section className="page-section" aria-labelledby="api-title">
          <h2 id="api-title" className="section-title">
            The API
          </h2>
          <p>To draw it your own way, ask for up to 50 tokens at once. Open to any site, no key.</p>
          <CodeBlock code={apiCode} label="HTTP" />
        </section>

        <section className="page-section" aria-labelledby="badge-title">
          <h2 id="badge-title" className="section-title">
            The badge for a team&apos;s own site
          </h2>
          <p>
            A verified team shows its badge on its own site. It reads &ldquo;Verified&rdquo; or &ldquo;Promises kept N of M&rdquo;, and the newest warning while
            there is one.
          </p>
          <CodeBlock code={badgeCode} label="HTML" />
          <p className="muted">
            Not verified yet? <Link href="/kept/claim">Claim your token</Link>, free.
          </p>
        </section>
      </div>
    </div>
  );
}
