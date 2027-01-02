import { NextRequest, NextResponse } from "next/server";
import { runAsUser } from "@/lib/auth/actingUser";
import { ImageError, attachImage, readLimited } from "@/lib/imageUpload";
import { takeUploadLink } from "@/lib/uploadLinks";

export const dynamic = "force-dynamic";

/**
 * Where an upload link (see uploadLinks.ts) takes its image, as the request's
 * body. The link is the permission: it was made for one issue, by someone
 * who may add to it, and works once.
 */
export async function PUT(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const taken = await takeUploadLink((await params).id);
  if (!taken) {
    return NextResponse.json({ error: "This upload link has expired or has been used. Ask for a new one." }, { status: 404 });
  }
  const { link, user, projectIds, giveBack } = taken;
  try {
    if (!request.body) throw new ImageError("Send the image as the request's body.");
    const bytes = await readLimited(request.body as unknown as AsyncIterable<Uint8Array>);
    const attachment = await runAsUser(user, () => attachImage(link.issueId, bytes, link.fileName), { projectIds });
    return NextResponse.json({ issue: link.issueKey, attachment }, { status: 201 });
  } catch (error) {
    giveBack();
    if (error instanceof ImageError) return NextResponse.json({ error: error.message }, { status: 400 });
    console.error("Failed to take an uploaded image:", error);
    return NextResponse.json({ error: "The image couldn't be saved." }, { status: 500 });
  }
}

export const POST = PUT;
