import { NextRequest, NextResponse } from "next/server";
import { accessibleProjectIds } from "@/lib/auth/guards";
import { getCurrentUser } from "@/lib/auth/session";
import { liveStream } from "@/lib/live";

export const dynamic = "force-dynamic";

/** GET /api/live?project=<id>: says when the project changes. Without one, every project you can see. */
export async function GET(request: NextRequest) {
  const user = await getCurrentUser();
  // Without an account, that's the public projects.
  const visible = new Set(await accessibleProjectIds(user?.id ?? null));
  const project = request.nextUrl.searchParams.get("project");
  if (project && !visible.has(project)) return NextResponse.json({ error: "Project not found" }, { status: 404 });

  const stream = liveStream(project ? new Set([project]) : visible, request.signal);
  if (!stream) return NextResponse.json({ error: "Live updates aren't available right now" }, { status: 503 });
  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      // no-transform keeps compression, and X-Accel-Buffering nginx, from
      // holding events back until there's enough to send.
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
      // Kept alive for reuse, the connection would hold up a restart.
      Connection: "close",
    },
  });
}
