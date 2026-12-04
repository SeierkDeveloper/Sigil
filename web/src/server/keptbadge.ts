// The badge a verified team shows on its own site: "Sigil Kept | Verified", or
// "Sigil Kept | Promises kept N of M" once periods were decided, and the newest
// warning of the last week while there is one. A token that is not claimed gets no badge.

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
// Width of a line of 11px sans text, close enough for a badge: wide letters count more.
const textWidth = (s: string) => [...s].reduce((w, c) => w + (/[MW]/.test(c) ? 9.5 : /[A-Z0-9]/.test(c) ? 7.4 : /[il.,: ]/.test(c) ? 3.4 : 6.2), 0);

/** What a warning reads like on the badge and next to a token. */
export const ALERT_LABEL: Record<"sold" | "liquidity" | "broken", string> = {
  sold: "Team wallet sold",
  liquidity: "Liquidity fell",
  broken: "Promise broke",
};

export function badgeSvg(score: { kept: number; decided: number }, alert?: "sold" | "liquidity" | "broken"): string {
  const left = "Sigil Kept";
  const right = alert ? `Verified, ${ALERT_LABEL[alert].toLowerCase()}` : score.decided > 0 ? `Promises kept ${score.kept} of ${score.decided}` : "Verified";
  const lw = Math.round(textWidth(left) + 20);
  const rw = Math.round(textWidth(right) + 20);
  const w = lw + rw;
  const title = `${left}: ${right}`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="22" viewBox="0 0 ${w} 22" role="img" aria-label="${esc(title)}">
<title>${esc(title)}</title>
<rect width="${w}" height="22" fill="#080808"/>
<rect x="0.5" y="0.5" width="${w - 1}" height="21" fill="none" stroke="#3a3a3a"/>
<rect x="${lw}" y="0" width="${rw}" height="22" fill="#f4f4f4"/>
<g font-family="Helvetica Neue,Helvetica,Arial,sans-serif" font-size="11" text-rendering="geometricPrecision">
<text x="10" y="15" fill="#c9c9c9" letter-spacing="0.2">${esc(left)}</text>
<text x="${lw + 10}" y="15" fill="#060606" font-weight="600">${esc(right)}</text>
</g>
</svg>`;
}
