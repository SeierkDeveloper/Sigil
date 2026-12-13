import type { Metadata } from "next";
import { RecoveryHelpApp } from "@/recover/RecoveryHelpApp";

export const metadata: Metadata = {
  title: "Help someone recover",
  description: "Someone named you as a person they trust. Open your piece with your code in this browser and send it, sealed, to their new device.",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

/** Where a trusted person without a vault opens the piece they hold: the link names it, the code they type opens it. */
export default function RecoveryHelpPage() {
  return <RecoveryHelpApp />;
}
