import type { Metadata } from "next";
import { VaultApp } from "@/vault/VaultApp";

export const metadata: Metadata = {
  title: "Recover a vault",
  description: "Bring your Sigil vault back on a new device through the people you named. Each sends their piece sealed to this device, and with enough of them it opens here.",
  robots: { index: false },
};

/** A new device with no way in: the vault page, starting on recovery through trusted people. */
export default function RecoverPage() {
  return <VaultApp recover />;
}
