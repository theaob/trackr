import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import prisma from "@/lib/db";
import type { SessionUser } from "@/lib/auth/publicUser";
import { AuthError } from "@/lib/auth/guards";
import { getSprintOptions } from "@/lib/actions/sprints";
import { calendarDateKey } from "@/lib/calendarDate";
import { parseDuration } from "@/lib/duration";
import { getWorkflowStatuses } from "@/lib/workflow";
import { ToolError, findIssue, matchNamed } from "./lookup";

/** What the tool files have in common: argument types, replies and lookups. */

export const TYPES = ["EPIC", "STORY", "TASK", "BUG", "SUBTASK"] as const;
export const PRIORITIES = ["LOWEST", "LOW", "MEDIUM", "HIGH", "HIGHEST"] as const;
/** Issues in one call, for tools that go through them one by one. */
export const MAX_BATCH = 50;
/** A working year, far more than anyone means to log or estimate. */
const MAX_SECONDS = 52 * 5 * 8 * 3600;
/** Issues listed in one reply. */
export const MAX_LISTED = 100;

export const READ_ONLY = { readOnlyHint: true, openWorldHint: false };
export const CHANGES = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };

export const projectKey = z.string().min(1).describe('Project key, such as "APOLLO"');
export const issueKey = z.string().min(1).describe('Issue key, such as "APOLLO-12"');
export const title = z.string().trim().min(1).max(500);
export const versionName = z.string().trim().min(1).max(100);
export const versionIssues = z.array(issueKey).min(1).max(MAX_LISTED);
export const points = z.number().int().min(0).max(1000);
export const date = z
  .string()
  .refine((v) => /^\d{4}-\d{2}-\d{2}$/.test(v) && isRealDate(v), "Use a real date as YYYY-MM-DD")
  .describe("YYYY-MM-DD");

export const duration = z
  .string()
  .refine((v) => parseDuration(v) !== null && parseDuration(v)! <= MAX_SECONDS, 'Use a duration such as "1h 30m" or "2d"')
  .describe('Such as "1h 30m" or "2d". A day is 8 hours, a week 5 days.');

function isRealDate(value: string): boolean {
  const parsed = new Date(value);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(value);
}

export function reply(data: unknown, isError = false): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data) }], ...(isError && { isError }) };
}

/** Turn expected failures into a result the model can read, and hide the rest. */
export function guarded<A>(work: (args: A) => Promise<CallToolResult>) {
  return async (args: A): Promise<CallToolResult> => {
    try {
      return await work(args);
    } catch (error) {
      return reply({ error: messageOf(error) }, true);
    }
  };
}

export function messageOf(error: unknown): string {
  if (error instanceof ToolError || error instanceof AuthError) return error.message;
  console.error("MCP tool failed:", error);
  return "Something went wrong in Tamam. The server log has the details.";
}

export function versionSummary(version: {
  id: string;
  name: string;
  status: string;
  startDate?: string | Date | null;
  releaseDate?: string | Date | null;
}) {
  return {
    id: version.id,
    name: version.name,
    status: version.status,
    startDate: calendarDateKey(version.startDate) || null,
    releaseDate: calendarDateKey(version.releaseDate) || null,
  };
}

export const releasesPath = (key: string) => `/projects/${encodeURIComponent(key)}/releases`;

/** The issue from an action's result, or its error, thrown. */
export function unwrap<T extends { success: boolean; error?: string }>(result: T): Extract<T, { success: true }> {
  if (!result.success) throw new ToolError(result.error ?? "That didn't work.");
  return result as Extract<T, { success: true }>;
}

export async function statusNamed(projectId: string, value: string): Promise<string> {
  const statuses = await getWorkflowStatuses(projectId);
  const lower = value.trim().toLowerCase();
  const match = statuses.find((s) => s.name === value) ?? statuses.find((s) => s.name.toLowerCase() === lower);
  if (!match) throw new ToolError(`No status "${value}". Choose from: ${statuses.map((s) => s.name).join(", ")}.`);
  return match.name;
}

export async function sprintNamed(projectId: string, value: string): Promise<string> {
  const sprints = await getSprintOptions(projectId);
  if (value.trim().toLowerCase() === "active") {
    const active = sprints.filter((s) => s.status === "ACTIVE");
    if (active.length === 1) return active[0].id;
    if (active.length === 0) throw new ToolError("This project has no active sprint.");
  }
  return matchNamed(sprints, value, "open sprint").id;
}

export function openVersions(projectId: string) {
  return prisma.version.findMany({
    where: { projectId, status: "UNRELEASED" },
    select: { id: true, name: true, startDate: true, releaseDate: true, issues: { select: { status: true } } },
    orderBy: { releaseDate: "asc" },
  });
}

export async function versionNamed(projectId: string, value: string): Promise<string> {
  return matchNamed(await openVersions(projectId), value, "unreleased version").id;
}

/** Refuses a name already in use, which would leave "version 2.0" meaning two things. */
export async function requireFreeVersionName(projectId: string, name: string, exceptId?: string) {
  const versions = await prisma.version.findMany({ where: { projectId }, select: { id: true, name: true, status: true } });
  const taken = versions.find((v) => v.id !== exceptId && v.name.trim().toLowerCase() === name.trim().toLowerCase());
  if (taken) throw new ToolError(`There's already a version called "${taken.name}" (${taken.status.toLowerCase()}).`);
}

/** Issues by key, all of which have to be in the project. */
export async function issuesIn(user: SessionUser, project: { id: string; key: string }, keys: string[]) {
  const issues = [];
  for (const key of new Set(keys.map((k) => k.trim().toUpperCase()))) {
    const issue = await findIssue(user, key);
    if (issue.projectId !== project.id) throw new ToolError(`${issue.key} isn't in ${project.key}.`);
    issues.push(issue);
  }
  return issues;
}

/** undefined stays undefined and null stays null, so "not given" and "clear it" differ. */
export async function resolved(value: string | null | undefined, find: (value: string) => Promise<string>) {
  return value ? find(value) : value;
}

