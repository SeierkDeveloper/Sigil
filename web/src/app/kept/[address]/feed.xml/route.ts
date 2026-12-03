// A verified token's feed (Atom): its team's updates, team wallets sending tokens out, and broken promises.
// The same news a follower's browser gets, for any feed reader.

import { site } from "@/lib/site";
import { getDb } from "@/server/db";
import { getToken } from "@/server/kept";
import { eventsOf } from "@/server/keptwatch";

export const dynamic = "force-dynamic";

const esc = (v: string) => v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export async function GET(_req: Request, { params }: { params: Promise<{ address: string }> }) {
  const { address } = await params;
  const token = /^0x[0-9a-fA-F]{40}$/.test(address) ? getToken(getDb(), address) : null;
  if (!token || token.hidden || !token.verified) return new Response("Not found.", { status: 404 });
  const events = eventsOf(getDb(), token.address, 50);
  const page = `${site.url}/kept/${token.address}`;
  const updated = new Date(events[0]?.at ?? Date.parse(token.updatedAt)).toISOString();
  const entries = events
    .map(
      (e) => `  <entry>
    <id>${esc(`${page}#${e.kind}-${e.id}`)}</id>
    <title>${esc(e.title)}</title>
    <updated>${new Date(e.at).toISOString()}</updated>
    <link href="${esc(`${site.url}${e.url}`)}"/>
    <category term="${e.kind}"/>
    <summary>${esc(e.body)}</summary>
  </entry>`,
    )
    .join("\n");
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <id>${esc(`${page}/feed.xml`)}</id>
  <title>${esc(`${token.name} (${token.symbol}) on Sigil Kept`)}</title>
  <subtitle>Team updates, team wallets selling or sending tokens out, liquidity drops, copies of the token and broken promises.</subtitle>
  <link rel="self" href="${esc(`${page}/feed.xml`)}"/>
  <link href="${esc(page)}"/>
  <updated>${updated}</updated>
${entries}
</feed>
`;
  return new Response(xml, { headers: { "content-type": "application/atom+xml; charset=utf-8", "cache-control": "public, max-age=120" } });
}
