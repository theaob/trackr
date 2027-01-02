import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/db";
import { receiveGithubEvent, signatureMatches } from "@/lib/github";

export const dynamic = "force-dynamic";

/** The most GitHub sends. */
const MAX_BODY = 25 * 1024 * 1024;

/**
 * Where GitHub sends a project's pull requests and commits. The signature is
 * what lets them in: nothing is read from the body until it has been checked.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const refused = NextResponse.json({ error: "Unknown address, or the secret doesn't match." }, { status: 401 });
  const signature = request.headers.get("x-hub-signature-256");
  const connection = await prisma.githubConnection.findUnique({
    where: { id: (await params).id },
    include: { project: { select: { key: true, archivedAt: true } } },
  });
  if (!connection || !signature || !request.body) return refused;

  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > MAX_BODY) return NextResponse.json({ error: "Too large." }, { status: 413 });
    parts.push(chunk);
  }
  const body = Buffer.concat(parts);
  if (!signatureMatches(connection.secret, body, signature)) return refused;
  if (connection.project.archivedAt) return NextResponse.json({ ok: true, ignored: "The project is archived." });

  let payload: unknown;
  try {
    // GitHub's own default is to send the JSON as a form field.
    const form = request.headers.get("content-type")?.includes("application/x-www-form-urlencoded");
    payload = JSON.parse(form ? (new URLSearchParams(body.toString("utf8")).get("payload") ?? "") : body.toString("utf8"));
  } catch {
    return NextResponse.json({ error: "The body isn't JSON." }, { status: 400 });
  }
  try {
    await receiveGithubEvent(connection, request.headers.get("x-github-event") ?? "", payload);
    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error("Failed to take in a GitHub event:", error);
    return NextResponse.json({ error: "Something went wrong." }, { status: 500 });
  }
}
