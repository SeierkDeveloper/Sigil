import type { Metadata } from "next";
import { MiniApp } from "@/tg/MiniApp";
import "./tg.css";

export const metadata: Metadata = {
  title: "Sigil in Telegram",
  description: "Your Sigil vault inside Telegram, decrypted on your phone.",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

export default function TelegramMiniAppPage() {
  return <MiniApp />;
}
