import prisma from "@/lib/db";
import { prepareTql } from "./prepare";

/**
 * Whether an issue matches a filter that runs on its own, for webhooks and
 * automation rules. Evaluated in the issue's own project.
 */
export async function issueMatches(tql: string, issueId: string): Promise<{ ok: true; matches: boolean } | { ok: false; error: string }> {
  const issue = await prisma.issue.findUnique({ where: { id: issueId }, select: { projectId: true } });
  if (!issue) return { ok: true, matches: false };
  const compiled = await prepareTql(tql, { projectIds: [issue.projectId] });
  if (!compiled.ok) return compiled;
  const match = await prisma.issue.findFirst({ where: { AND: [{ id: issueId }, compiled.where] }, select: { id: true } });
  return { ok: true, matches: !!match };
}
