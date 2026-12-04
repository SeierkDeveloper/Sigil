import { getDb } from "@/server/db";
import { approvedClaim, getToken } from "@/server/kept";
import { tokenScore } from "@/server/keptchain";
import { badgeSvg } from "@/server/keptbadge";
import { alertsOf } from "@/server/keptwatch";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Params = { params: Promise<{ file: string }> };

/** /kept/badge/<address>.svg: the badge of a verified token. Other tokens get a 404. */
export async function GET(_req: Request, { params }: Params): Promise<Response> {
  const { file } = await params;
  const m = /^(0x[0-9a-fA-F]{40})\.svg$/.exec(file);
  const db = getDb();
  const token = m ? getToken(db, m[1]) : null;
  if (!token || token.hidden || !token.verified || !approvedClaim(db, token.address)) {
    return new Response("Not claimed yet: this token has no Sigil Kept badge.", { status: 404, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=300" } });
  }
  return new Response(badgeSvg(tokenScore(db, token.address), alertsOf(db, token.address)[0]?.kind), {
    status: 200,
    headers: {
      "content-type": "image/svg+xml; charset=utf-8",
      "cache-control": "public, max-age=300, stale-while-revalidate=900",
      "access-control-allow-origin": "*",
      "cross-origin-resource-policy": "cross-origin",
    },
  });
}
