"use client";

// The monthly Kept card: a picture of a verified team's record this month, drawn here in the browser with the
// site's own fonts, ready to download and post. 1600 by 900, drawn at twice that for sharp text.

import { useEffect, useRef, useState } from "react";

export interface CardData {
  token: { address: string; name: string; symbol: string; logo: string | null };
  month: string;
  daysVerified: number;
  promises: { kept: number; decided: number; running: number };
  updatesThisMonth: number;
  wallets: { label: string; heldDays: number | null }[];
  host: string;
}

const W = 1600;
const H = 900;

function loadImage(src: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

/** The dotted ground every Sigil picture shares: denser towards the edges and the low horizon. */
function ground(x: CanvasRenderingContext2D) {
  x.fillStyle = "#050505";
  x.fillRect(0, 0, W, H);
  let r = 7;
  const rnd = () => ((r = (r * 16807) % 2147483647), r / 2147483647);
  const n1 = (v: number) => Math.sin(v * 0.013) * 0.5 + Math.sin(v * 0.031 + 1.7) * 0.3 + Math.sin(v * 0.071 + 0.4) * 0.2;
  const P = 6;
  for (let y = P / 2; y < H; y += P) {
    for (let px = P / 2; px < W; px += P) {
      let t = 0.05 + (0.08 * Math.abs(px - 800)) / 800;
      const hz = 730 + n1(px) * 22;
      if (y > hz) t += 0.2 * Math.exp(-(y - hz) / 90) * (0.75 + 0.25 * n1(px * 3 + y));
      t *= 1 - 0.65 * Math.exp(-((px - 800) ** 2 / (2 * 560 ** 2) + (y - 430) ** 2 / (2 * 250 ** 2)));
      t += (rnd() - 0.5) * 0.025;
      const rad = Math.max(0, Math.min(1, t)) * P * 0.62;
      if (rad < 0.25) continue;
      x.globalAlpha = Math.min(1, 0.35 + t * 1.6);
      x.fillStyle = "#c9c9d0";
      x.beginPath();
      x.arc(px, y, rad, 0, 7);
      x.fill();
    }
  }
  x.globalAlpha = 1;
}

function fit(x: CanvasRenderingContext2D, text: string, font: (size: number) => string, size: number, max: number): number {
  let s = size;
  x.font = font(s);
  while (s > 20 && x.measureText(text).width > max) {
    s -= 2;
    x.font = font(s);
  }
  return s;
}

async function draw(canvas: HTMLCanvasElement, d: CardData) {
  const x = canvas.getContext("2d");
  if (!x) return;
  await document.fonts.ready;
  const css = getComputedStyle(document.body);
  const display = css.getPropertyValue("--font-display").trim() || "Georgia, serif";
  const sans = css.getPropertyValue("--font-sans").trim() || "system-ui, sans-serif";
  const mono = css.getPropertyValue("--font-mono").trim() || "ui-monospace, monospace";
  x.setTransform(2, 0, 0, 2, 0, 0);
  ground(x);

  // The top line: Sigil Kept and the month.
  const sigil = await loadImage("/logo.png");
  if (sigil) x.drawImage(sigil, 96, 84, 40, 40);
  x.fillStyle = "#a9a9a9";
  x.font = `500 15px ${mono}`;
  x.textBaseline = "middle";
  x.fillText("S I G I L   K E P T", 152, 104);
  x.textAlign = "right";
  x.fillText(d.month.toUpperCase().split("").join(" "), W - 96, 104);
  x.textAlign = "left";

  // The team: its logo and name.
  const logo = d.token.logo ? await loadImage(`/kept/logo/${d.token.address}?v=${d.token.logo}`) : null;
  const L = 150;
  const top = 214;
  x.fillStyle = "#0a0a0c";
  x.fillRect(96, top, L, L);
  x.strokeStyle = "#3a3a40";
  x.lineWidth = 1;
  x.strokeRect(96.5, top + 0.5, L - 1, L - 1);
  if (logo) x.drawImage(logo, 96, top, L, L);
  else {
    x.fillStyle = "#cfcfd4";
    x.font = `400 80px ${display}`;
    x.textAlign = "center";
    x.fillText(d.token.name.slice(0, 1).toUpperCase(), 96 + L / 2, top + L / 2 + 4);
    x.textAlign = "left";
  }
  const nameSize = fit(x, d.token.name, (s) => `400 ${s}px ${display}`, 96, W - 96 - 300 - 96);
  x.fillStyle = "#f2f2f2";
  x.textBaseline = "alphabetic";
  x.fillText(d.token.name, 290, top + 70 + nameSize * 0.18);
  x.fillStyle = "#8d8d94";
  x.font = `500 20px ${mono}`;
  x.fillText(`$${d.token.symbol}`.toUpperCase(), 292, top + 132);

  // The headline.
  x.fillStyle = "#f2f2f2";
  x.font = `400 64px ${display}`;
  x.fillText(`Verified for ${d.daysVerified} ${d.daysVerified === 1 ? "day" : "days"}.`, 96, 482);

  // Three numbers.
  const held = d.wallets.map((w) => w.heldDays).filter((v): v is number => v != null);
  const cells: [string, string, string][] = [
    [
      "PROMISES",
      d.promises.decided ? `${d.promises.kept} of ${d.promises.decided}` : d.promises.running ? `${d.promises.running} running` : "None yet",
      d.promises.decided ? "periods kept, checked on chain" : d.promises.running ? "checked on chain every hour" : "promises tied to the chain",
    ],
    ["TEAM WALLETS", held.length ? `${Math.min(...held)} ${Math.min(...held) === 1 ? "day" : "days"}` : "Not named", held.length ? "without sending tokens out" : "watched on chain once named"],
    ["UPDATES", String(d.updatesThisMonth), d.updatesThisMonth === 1 ? "signed update this month" : "signed updates this month"],
  ];
  const cw = (W - 192 - 48) / 3;
  cells.forEach(([k, v, s], i) => {
    const cx = 96 + i * (cw + 24);
    const cy = 540;
    x.fillStyle = "rgba(5,5,5,0.9)";
    x.fillRect(cx, cy, cw, 170);
    x.strokeStyle = "#2c2c31";
    x.strokeRect(cx + 0.5, cy + 0.5, cw - 1, 169);
    x.fillStyle = "#9a9aa0";
    x.font = `500 13px ${mono}`;
    x.fillText(k.split("").join(" "), cx + 28, cy + 40);
    x.fillStyle = "#f2f2f2";
    fit(x, v, (sz) => `400 ${sz}px ${display}`, 56, cw - 56);
    x.fillText(v, cx + 28, cy + 108);
    x.fillStyle = "#a4a4aa";
    x.font = `400 17px ${sans}`;
    x.fillText(s, cx + 28, cy + 144);
  });

  // The foot: the badge and where to check it.
  const fy = 800;
  x.font = `500 15px ${mono}`;
  const a = "SIGIL KEPT";
  const b = "VERIFIED";
  const aw = x.measureText(a).width + 36;
  const bw = x.measureText(b).width + 36;
  x.fillStyle = "#050505";
  x.fillRect(96, fy - 22, aw + bw, 44);
  x.strokeStyle = "#3a3a40";
  x.strokeRect(96.5, fy - 21.5, aw + bw - 1, 43);
  const g = x.createLinearGradient(96 + aw, fy - 22, 96 + aw + bw, fy + 22);
  g.addColorStop(0, "#f2f2f5");
  g.addColorStop(1, "#c6c6cc");
  x.fillStyle = g;
  x.fillRect(96 + aw, fy - 22, bw, 44);
  x.textBaseline = "middle";
  x.fillStyle = "#bdbdc4";
  x.fillText(a, 114, fy + 1);
  x.fillStyle = "#08080a";
  x.fillText(b, 96 + aw + 18, fy + 1);
  x.textAlign = "right";
  x.fillStyle = "#9a9aa0";
  x.font = `500 14px ${mono}`;
  x.fillText(`${d.host}/kept/${d.token.address.slice(0, 6)}...${d.token.address.slice(-4)}`.toUpperCase(), W - 96, fy + 1);
  x.textAlign = "left";
}

export function KeptCard({ data }: { data: CardData }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    if (ref.current) void draw(ref.current, data).then(() => setReady(true));
  }, [data]);

  function download() {
    ref.current?.toBlob((blob) => {
      if (!blob) return;
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `kept-${data.token.symbol.toLowerCase().replace(/[^a-z0-9]+/g, "")}-${data.month.toLowerCase().replace(/\s+/g, "-")}.png`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5_000);
    }, "image/png");
  }

  return (
    <div className="kept-card">
      <canvas ref={ref} width={W * 2} height={H * 2} className="kept-card-canvas" aria-label={`${data.token.name}'s Kept card for ${data.month}`} role="img" />
      <div className="kept-card-actions">
        <button type="button" className="button button-primary" onClick={download} disabled={!ready}>
          Download the card
        </button>
        <p className="small muted">A new one every month, made from the record on this page. Post it anywhere.</p>
      </div>
    </div>
  );
}
