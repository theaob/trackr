import { NextResponse } from "next/server";
import prisma from "@/lib/db";

export const dynamic = "force-dynamic";

/**
 * Whether Tamam is up and can read its database. For Docker and uptime
 * monitors, so it needs no sign-in and says nothing else.
 */
export async function GET() {
  try {
    // A real row: `SELECT 1` succeeds without reading the file.
    await prisma.user.findFirst({ select: { id: true } });
    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error("Health check failed:", error);
    return NextResponse.json({ ok: false }, { status: 503 });
  }
}
