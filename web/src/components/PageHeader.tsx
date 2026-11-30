import { Engraving, type ArtName, type Fill } from "@/components/art/Engraving";

// One engraving at the head of the pages where it says something about the
// page: growth where things begin, the rings of years, the seal. Named by the
// page's label, so a page only has to keep its label.
const HEAD_ART: Record<string, ArtName> = {
  "How it works": "sapling",
  Import: "acorn",
  Apps: "sprig",
  Vision: "oak",
  Roadmap: "rings",
  Legacy: "oak",
  Seals: "seal",
  Verify: "seal",
  Kept: "seal",
  "Open source": "leaf",
};

// The header art that fills with light from a real number (lib/growth.ts), and where the light starts.
const HEAD_FILL: Record<string, Fill> = {
  Kept: { key: "kept", from: "50% 50%", area: true },
  Seals: { key: "seals", from: "50% 50%", area: true },
  Roadmap: { key: "roadmap", from: "50% 50%" },
  "How it works": { key: "vaults", from: "50% 100%", area: true },
  Import: { key: "memories", from: "50% 100%", area: true },
  Apps: { key: "apps", from: "0% 70%", area: true },
};

export function PageHeader({ eyebrow, title, lead }: { eyebrow?: string; title: string; lead?: React.ReactNode }) {
  const art = eyebrow ? HEAD_ART[eyebrow] : undefined;
  return (
    <header className="page-header" data-art={art}>
      {art ? <Engraving name={art} className="page-header-art" fill={eyebrow ? HEAD_FILL[eyebrow] : undefined} /> : null}
      {eyebrow ? <p className="eyebrow">{eyebrow}</p> : null}
      <h1 className="page-title">{title}</h1>
      {lead ? <p className="page-lead">{lead}</p> : null}
    </header>
  );
}
