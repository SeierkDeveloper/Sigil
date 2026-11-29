import { getDb } from "@/server/db";
import { getLogo } from "@/server/keptlogo";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Params = { params: Promise<{ address: string }> };

/** /kept/logo/<address>: a token's logo, fetched and kept by the server (the page loads images from this site only). */
export async function GET(req: Request, { params }: Params): Promise<Response> {
  const { address } = await params;
  const logo = /^0x[0-9a-fA-F]{40}$/.test(address) ? getLogo(getDb(), address) : null;
  if (!logo) return new Response("No logo.", { status: 404, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=3600" } });
  const etag = `"${logo.etag}"`;
  // The pages ask with ?v=<tag>: that address never changes, so browsers keep it for a year.
  const versioned = new URL(req.url).searchParams.get("v") === logo.etag;
  const headers = {
    etag,
    "content-type": logo.type,
    "cache-control": versioned ? "public, max-age=31536000, immutable" : "public, max-age=86400, stale-while-revalidate=604800",
  };
  if (req.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers });
  return new Response(Buffer.from(logo.bytes), { status: 200, headers: { ...headers, "content-length": String(logo.bytes.byteLength) } });
}
