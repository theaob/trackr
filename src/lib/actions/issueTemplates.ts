"use server";

import prisma from "@/lib/db";
import { AuthError, requireProjectAccess, requireProjectPermission, toActionError } from "@/lib/auth/guards";
import { ISSUE_TYPES } from "@/lib/issueRules";
import type { IssueType } from "@/types";

export type IssueTemplates = Partial<Record<IssueType, string>>;

const MAX_LENGTH = 20_000;

/** The description new issues of each type start from, for the types that have one. */
export async function getIssueTemplates(projectId: string): Promise<IssueTemplates> {
  try {
    await requireProjectAccess(projectId);
    const templates = await prisma.issueTemplate.findMany({ where: { projectId } });
    return Object.fromEntries(templates.map((t) => [t.type, t.body]));
  } catch (error) {
    if (!(error instanceof AuthError)) console.error("Failed to fetch issue templates:", error);
    return {};
  }
}

/** Set a type's template; an empty one removes it. */
export async function saveIssueTemplate(projectId: string, type: IssueType, body: string) {
  try {
    await requireProjectPermission(projectId, "PROJECT_ADMIN");
    if (!ISSUE_TYPES.includes(type)) return { success: false as const, error: `"${type}" isn't an issue type.` };
    if (body.length > MAX_LENGTH) return { success: false as const, error: "That's too long for a template." };
    if (body.trim()) {
      await prisma.issueTemplate.upsert({
        where: { projectId_type: { projectId, type } },
        create: { projectId, type, body },
        update: { body },
      });
    } else {
      await prisma.issueTemplate.deleteMany({ where: { projectId, type } });
    }
    return { success: true as const };
  } catch (error) {
    return toActionError(error, "Failed to save the template");
  }
}
