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

const EXTENSION_ZIP = site.extensionZip;

const embedCode = `<script src="${site.url}/kept/embed.js" async></script>

<!-- Next to any token you list, an element with its contract address: -->
<span data-sigil-kept="0x1e786d31934fc64f450ee47e3f61b41516312f4e"></span>`;

const optionsCode = `<!-- A white mark for light pages -->
<span data-sigil-kept="0x..." data-sigil-kept-theme="light"></span>

<!-- Show only verified tokens and warnings, nothing for tokens not claimed yet -->
<span data-sigil-kept="0x..." data-sigil-kept-hide-unclaimed></span>`;

const checksCode = `GET ${site.url}/api/kept/checks/0xabc...

{
  "sell":     { "outcome": "sold", "buyTax": 0, "transferTax": 0, "sellTax": 0, "roundTripLoss": 0.078 },
  "xray":     { "code": "fixed", "ownerGone": true, "powers": [], "sameCode": { "count": 12 } },
  "insiders": { "clusters": [ { "wallets": [...], "holdsShare": 0.04 } ], "hiddenHoldsShare": 0 },
  "clean":    { "clean": true, "since": "2026-12-08T10:00:00.000Z" }
}`;

const registryCode = `// KeptRegistry on Robinhood Chain (chain 4663)
interface IKeptRegistry {
  enum State { Unknown, Listed, Verified, Revoked }
  struct Status { State state; bool clean; uint16 kept; uint16 decided; uint64 verifiedSince; uint64 updatedAt; bytes32 record; }
  function statusOf(address token) external view returns (Status memory);
  function isVerified(address token) external view returns (bool);
  function isClean(address token) external view returns (bool);   // verified and clean
}`;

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
      "clean": true,                  // verified, no hidden insider supply, sellable, no owner traps
      "sell": { "sold": true, "maxTax": 0, "at": 1796650000000 },  // the last sell test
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
            The Sigil extension {site.extensionVersion} shows the mark on DexScreener, FOMO, GeckoTerminal and the explorer, on the page of the token you are looking at, and on
            X it marks a verified team&apos;s real accounts and flags the ones that only look like them. It fetches Kept&apos;s list every half hour and checks
            the page in your browser: the pages you visit and the addresses on them are never sent. A fake account is sent only when you press Report.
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
            The same extension keeps one memory across ChatGPT, Claude, Gemini, Grok and Perplexity once you connect it to a vault. Kept works without that.{" "}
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

        <section className="page-section" aria-labelledby="checks-api-title">
          <h2 id="checks-api-title" className="section-title">
            The checks, for any token
          </h2>
          <p>The sell test, the contract X-ray and the insider map Kept shows on every token page, as data. A bot or an AI agent can read them before it buys.</p>
          <CodeBlock code={checksCode} label="HTTP" />
        </section>

        <section className="page-section" aria-labelledby="registry-title">
          <h2 id="registry-title" className="section-title">
            On chain: the Kept registry
          </h2>
          <p>
            Every verified token&apos;s state, its clean mark and its promise score live in the KeptRegistry contract on Robinhood Chain, written by Kept whenever one changes. A launchpad, a DEX or a contract reads it straight from the chain, without trusting Sigil&apos;s server. Each entry points at the sealed record it comes from.
          </p>
          <CodeBlock code={registryCode} label="Solidity" />
          <p className="small muted">
            The contract&apos;s address is at{" "}
            {/* An API route, not a page: a plain link on purpose. */}
            {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
            <a href="/api/kept/registry">/api/kept/registry</a>.
          </p>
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
