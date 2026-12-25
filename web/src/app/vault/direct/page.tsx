import type { Metadata } from "next";
import { VaultApp } from "@/vault/VaultApp";

export const metadata: Metadata = {
  title: "Connect two devices",
  description: "A code from another device of your vault. Open the vault here to answer it; the two devices then exchange changes directly.",
  robots: { index: false },
};

/** Where a direct sync code leads when it is scanned with a phone's camera: the vault, opened on its Devices tab. */
export default function DirectPage() {
  return <VaultApp />;
}
