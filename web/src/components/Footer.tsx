import Link from "next/link";
import { legalNav, navGroups, site } from "@/lib/site";
import { Logo } from "./Logo";
import { GitHubIcon, XIcon } from "./icons";

const addr = (v?: string) => (v && /^0x[0-9a-fA-F]{40}$/.test(v.trim()) ? v.trim() : "");
const explorer = (process.env.NEXT_PUBLIC_SIGIL_EXPLORER || "").trim().replace(/\/$/, "");
// The project's own contracts, named on every page with a link to each on the explorer.
const contracts = [
  { label: (process.env.NEXT_PUBLIC_SIGIL_TOKEN_SYMBOL || "Token").trim(), address: process.env.NEXT_PUBLIC_SIGIL_TOKEN === "on" ? addr(process.env.NEXT_PUBLIC_SIGIL_TOKEN_ADDRESS) : "", kind: "token" },
  { label: "Seal contract", address: addr(process.env.NEXT_PUBLIC_SIGIL_SEAL_CONTRACT), kind: "address" },
  { label: "Registry of selves", address: addr(process.env.NEXT_PUBLIC_SIGIL_REGISTRY), kind: "address" },
].filter((c) => c.address);

export function Footer() {
  return (
    <footer className="site-footer">
      <div className="site-footer-inner">
        <div className="site-footer-brand">
          <Logo withName />
          <p className="site-footer-tagline">{site.tagline}</p>
          <div className="site-footer-social">
            <a className="icon-link" href={site.githubUrl} target="_blank" rel="noopener noreferrer" aria-label="Sigil on GitHub">
              <GitHubIcon />
            </a>
            <a className="icon-link" href={site.xUrl} target="_blank" rel="noopener noreferrer" aria-label="Sigil on X">
              <XIcon />
            </a>
          </div>
        </div>
        <nav className="site-footer-nav" aria-label="Footer">
          {navGroups.map((g) => (
            <div key={g.label} className="site-footer-group">
              <p className="site-footer-label">{g.label}</p>
              <ul>
                {g.items.map((item) => (
                  <li key={item.href}>
                    <Link href={item.href}>{item.label}</Link>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </nav>
      </div>
      {contracts.length ? (
        <div className="site-footer-contracts">
          {contracts.map((c) => (
            <p key={c.address}>
              <span className="site-footer-label">{c.label}</span>{" "}
              {explorer ? (
                <a href={`${explorer}/${c.kind}/${c.address}`} target="_blank" rel="noopener noreferrer">
                  <code>{c.address}</code>
                </a>
              ) : (
                <code>{c.address}</code>
              )}
            </p>
          ))}
        </div>
      ) : null}
      <div className="site-footer-legal">
        <p>
          <span>Open source. Use at your own risk; see the <Link href="/terms">terms</Link>.</span>
          <span className="site-footer-legal-links">
            {legalNav.map((l) => (
              <Link key={l.href} href={l.href}>
                {l.label}
              </Link>
            ))}
          </span>
        </p>
      </div>
    </footer>
  );
}
