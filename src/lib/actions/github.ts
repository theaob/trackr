"use server";

import crypto from "crypto";
import prisma from "@/lib/db";
import { AuthError, requireProjectPermission, toActionError } from "@/lib/auth/guards";

/** Connecting a project to GitHub. What GitHub then sends is taken in by src/lib/github.ts. */

export interface GithubConnectionInfo {
  /** Where GitHub should send events, on this server. */
  path: string;
  lastEventAt: string | Date | null;
  lastRepo: string | null;
}

const toInfo = (row: { id: string; lastEventAt: Date | null; lastRepo: string | null }): GithubConnectionInfo => ({
  path: `/api/github/${row.id}`,
  lastEventAt: row.lastEventAt,
  lastRepo: row.lastRepo,
});

export async function getGithubConnection(projectId: string): Promise<GithubConnectionInfo | null> {
  try {
    await requireProjectPermission(projectId, "PROJECT_ADMIN", { evenIfArchived: true });
    const row = await prisma.githubConnection.findUnique({ where: { projectId } });
    return row && toInfo(row);
  } catch (error) {
    if (!(error instanceof AuthError)) console.error("Failed to fetch the GitHub connection:", error);
    return null;
  }
}

/** Connect the project, or give it a new secret. The secret is only ever shown here. */
export async function connectGithub(projectId: string) {
  try {
    await requireProjectPermission(projectId, "PROJECT_ADMIN");
    const secret = crypto.randomBytes(24).toString("hex");
    const row = await prisma.githubConnection.upsert({ where: { projectId }, create: { projectId, secret }, update: { secret } });
    return { success: true as const, connection: toInfo(row), secret };
  } catch (error) {
    return toActionError(error, "Failed to connect GitHub");
  }
}

/** Stop listening to GitHub. The links issues already have stay. */
export async function disconnectGithub(projectId: string) {
  try {
    await requireProjectPermission(projectId, "PROJECT_ADMIN");
    await prisma.githubConnection.deleteMany({ where: { projectId } });
    return { success: true as const };
  } catch (error) {
    return toActionError(error, "Failed to disconnect GitHub");
  }
}
