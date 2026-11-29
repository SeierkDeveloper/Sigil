import type { Metadata } from "next";
import { PageHeader } from "@/components/PageHeader";
import { KeptAdmin } from "./KeptAdmin";

export const metadata: Metadata = {
  title: "Admin | Kept",
  robots: { index: false, follow: false },
};

export default function KeptAdminPage() {
  return (
    <div className="page kept">
      <div className="container">
        <PageHeader eyebrow="Kept" title="Claims and promises" lead="Approve or reject claims and each promise, withdraw a verification, or hide a page. Every approval becomes a sealed public record." />
        <KeptAdmin />
      </div>
    </div>
  );
}
