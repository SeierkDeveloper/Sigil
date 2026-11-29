import type { Metadata } from "next";
import { TelegramSection } from "@/components/TelegramSection";

export const metadata: Metadata = {
  title: "Telegram",
  description: "Your AI self in Telegram with @SigilVaultBot, the Sigil channel and the community.",
};

export default function TelegramPage() {
  return (
    <div className="page">
      <h1 className="visually-hidden">Sigil in Telegram</h1>
      <TelegramSection />
    </div>
  );
}
