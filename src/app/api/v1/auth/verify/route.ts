import { NextRequest, NextResponse } from "next/server";
import { authenticateBearer } from "@/lib/auth/bearer";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const result = await authenticateBearer(request);
  if (!result.valid) {
    return NextResponse.json(
      { authenticated: false, error: result.error },
      { status: result.status, headers: result.headers }
    );
  }

  return NextResponse.json({
    authenticated: true,
    user: {
      id: result.user.id,
      name: result.user.name,
      email: result.user.email,
      role: result.user.role,
    },
    token: result.token,
    message: "Personal Access Token authenticated successfully",
  });
}
