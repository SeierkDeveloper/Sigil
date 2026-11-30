"use client";

// The site's art that fills with light from Sigil's real numbers (lib/growth.ts). Each
// engraving with a data-fill has a lit copy over a faint one; this reads /api/growth once
// and, when the piece comes into view, widens the lit copy's mask from where the art
// grows to today's level. Without the numbers (offline, an error) the art stays as it was.
//
// It also fades the home page's oak away while scrolling, for browsers that cannot tie
// an animation to scrolling (dotted.css does it with no script where they can).

import { usePathname } from "next/navigation";
import { useEffect } from "react";
import type { FillKey } from "@/lib/growth";

let growth: Promise<Record<FillKey, number> | null> | null = null;
function readGrowth() {
  growth ??= fetch("/api/growth", { headers: { accept: "application/json" } })
    .then((r) => (r.ok ? r.json() : null))
    .then((b: { lit?: Record<FillKey, number> } | null) => b?.lit ?? null)
    .catch(() => null);
  return growth;
}

/** The mask for a share of light: a line moving right for "left", else a widening circle. */
export function fillMask(from: string, share: number): string {
  const r = Math.max(0, Math.min(100, share * 100));
  return from === "left"
    ? `linear-gradient(90deg, #000 ${r}%, transparent ${r + 4}%)`
    : `radial-gradient(circle farthest-corner at ${from}, #000 ${r}%, transparent ${r + 5}%)`;
}

export function GrowthLights() {
  const pathname = usePathname();

  useEffect(() => {
    const pieces = [...document.querySelectorAll<HTMLElement>(".engraving[data-fill]")];
    let stop = false;
    const frames = new Set<number>();
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
    let io: IntersectionObserver | null = null;

    if (pieces.length) {
      void readGrowth().then((lit) => {
        if (stop || !lit) return;
        const show = (el: HTMLElement, share: number) => el.style.setProperty("--fill-mask", fillMask(el.dataset.fillFrom || "50% 50%", share));
        const target = (el: HTMLElement) => {
          const v = lit[el.dataset.fill as FillKey] ?? 0;
          return el.dataset.fillArea !== undefined ? Math.sqrt(v) : v;
        };
        for (const el of pieces) {
          show(el, still ? target(el) : 0);
          el.dataset.lit = "";
        }
        if (still) return;
        io = new IntersectionObserver(
          (entries) => {
            for (const e of entries) {
              if (!e.isIntersecting) continue;
              io?.unobserve(e.target);
              const el = e.target as HTMLElement;
              const to = target(el);
              const start = performance.now();
              const step = (t: number) => {
                const k = Math.min(1, (t - start) / 2400);
                show(el, to * (1 - Math.pow(1 - k, 3)));
                if (k < 1 && !stop) frames.add(requestAnimationFrame(step));
              };
              frames.add(requestAnimationFrame(step));
            }
          },
          { threshold: 0.3 },
        );
        for (const el of pieces) io.observe(el);
      });
    }

    // The oak on the home page fades away over the first screen of scrolling.
    const oak = document.querySelector<HTMLElement>(".hero-art");
    let onScroll: (() => void) | null = null;
    if (oak && !CSS.supports("animation-timeline: scroll()")) {
      onScroll = () => {
        const k = Math.min(1, Math.max(0, (window.scrollY - window.innerHeight * 0.05) / (window.innerHeight * 0.8)));
        oak.style.opacity = String(1 - k);
      };
      onScroll();
      window.addEventListener("scroll", onScroll, { passive: true });
    }

    return () => {
      stop = true;
      io?.disconnect();
      for (const f of frames) cancelAnimationFrame(f);
      if (onScroll) window.removeEventListener("scroll", onScroll);
    };
  }, [pathname]);

  return null;
}
