import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { NextRequest, NextResponse } from "next/server";
import { runAsUser } from "@/lib/auth/actingUser";
import { authenticateBearer } from "@/lib/auth/bearer";
import { buildMcpServer } from "@/lib/mcp/server";

export const dynamic = "force-dynamic";

/** The address the client used, which behind a reverse proxy isn't the one this server listens on. */
function publicOrigin(request: NextRequest): string {
  const first = (name: string) => request.headers.get(name)?.split(",")[0].trim();
  const own = request.nextUrl;
  return `${first("x-forwarded-proto") ?? own.protocol.slice(0, -1)}://${first("x-forwarded-host") ?? first("host") ?? own.host}`;
}

/**
 * The MCP endpoint (Streamable HTTP), for Claude and other MCP clients.
 *
 * Stateless: each request carries its token and gets its own server, so there
 * are no sessions to expire or hijack. Only POST exists; clients take the 405
 * for GET to mean there is no event stream. The session cookie is never
 * accepted here, so another site open in someone's browser can't use it.
 */
export async function POST(request: NextRequest) {
  const auth = await authenticateBearer(request);
  if (!auth.valid) {
    return NextResponse.json(
      { jsonrpc: "2.0", id: null, error: { code: -32001, message: auth.error } },
      { status: auth.status, headers: auth.headers }
    );
  }

  const server = buildMcpServer(auth.user, {
    canWrite: auth.token.canWrite,
    limited: auth.token.projectIds !== null,
    tokenId: auth.token.id,
    origin: publicOrigin(request),
  });
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  try {
    return await runAsUser(auth.user, () => transport.handleRequest(request), { projectIds: auth.token.projectIds });
  } finally {
    await server.close();
  }
}
