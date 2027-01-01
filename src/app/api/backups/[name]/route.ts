import { NextRequest, NextResponse } from "next/server";
import { Readable } from "stream";
import { AuthError, requireInstanceAdmin } from "@/lib/auth/guards";
import { openBackup } from "@/lib/backup";

export const dynamic = "force-dynamic";

/** GET /api/backups/<name>: download a backup. It holds every account's password hash, so instance administrators only. */
export async function GET(_request: NextRequest, { params }: { params: Promise<{ name: string }> }) {
  try {
    await requireInstanceAdmin();
    const { name } = await params;
    const backup = await openBackup(name);
    if (!backup) return NextResponse.json({ error: "Backup not found" }, { status: 404 });

    return new NextResponse(Readable.toWeb(backup.stream) as ReadableStream, {
      headers: {
        "Content-Type": "application/gzip",
        "Content-Length": String(backup.size),
        // openBackup only accepts names made of letters, digits, dots and dashes.
        "Content-Disposition": `attachment; filename="${name}"`,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    if (error instanceof AuthError) return NextResponse.json({ error: error.message }, { status: error.status });
    console.error("Failed to send a backup:", error);
    return NextResponse.json({ error: "Failed to read the backup" }, { status: 500 });
  }
}
