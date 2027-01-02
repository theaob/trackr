import type { Prisma } from "@prisma/client";
import prisma from "@/lib/db";
import { isBlankFieldValue, parseFieldOptions } from "@/lib/customFieldValues";
import { getWorkflowStatuses } from "@/lib/workflow";

/**
 * What an issue keeps when it's moved or copied to a project: everything of
 * its own, and whatever the project has under the same name. This only works
 * it out; actions/issueTransfer.ts checks permissions and carries it out.
 */

export const TRANSFER_INCLUDE = {
  sprint: { select: { id: true, name: true, status: true } },
  version: { select: { id: true, name: true, status: true } },
  assignee: { select: { id: true, name: true } },
  labels: { select: { label: { select: { name: true } } } },
  components: { select: { component: { select: { name: true } } } },
  customFieldValues: { select: { value: true, customField: { select: { name: true, type: true } } } },
} satisfies Prisma.IssueInclude;

export type TransferIssue = Prisma.IssueGetPayload<{ include: typeof TRANSFER_INCLUDE }>;

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** What a project has to offer an issue that arrives. */
export async function transferTarget(projectId: string) {
  const [project, statuses, versions, components, fields, members] = await Promise.all([
    prisma.project.findUniqueOrThrow({ where: { id: projectId }, select: { id: true, key: true, name: true, boardType: true, leadId: true } }),
    getWorkflowStatuses(projectId),
    prisma.version.findMany({ where: { projectId, status: "UNRELEASED" }, select: { id: true, name: true } }),
    prisma.component.findMany({ where: { projectId }, select: { id: true, name: true } }),
    prisma.customField.findMany({ where: { projectId }, orderBy: { createdAt: "asc" } }),
    prisma.projectMember.findMany({ where: { projectId, user: { deactivatedAt: null } }, select: { userId: true } }),
  ]);
  const people = new Set(members.map((m) => m.userId));
  if (project.leadId) {
    const lead = await prisma.user.findUnique({ where: { id: project.leadId }, select: { deactivatedAt: true } });
    if (lead && !lead.deactivatedAt) people.add(project.leadId);
  }
  return { project, statuses, versions, components, fields, people };
}
export type TransferTarget = Awaited<ReturnType<typeof transferTarget>>;

type Status = { name: string; category: string; isBacklog: boolean };

/** The status of the same name, or else the first that means the same: backlog, to do, in progress or done. */
export function matchingStatus(from: Status | undefined, name: string, to: Status[]): string {
  const kept = to.find((s) => s.name === name) ?? to.find((s) => same(s.name, name));
  if (kept) return kept.name;
  const alike =
    to.find((s) => from && s.category === from.category && s.isBacklog === from.isBacklog) ??
    to.find((s) => from && s.category === from.category && !s.isBacklog);
  return (alike ?? to.find((s) => !s.isBacklog) ?? to[0])?.name ?? name;
}

/** A custom field's value as the other project's field of that name takes it, or null when it can't. */
function carriedValue(value: string, from: string, field: { type: string; options: string | null }): string | null {
  if (from !== field.type || isBlankFieldValue(value)) return null;
  if (field.type !== "SELECT" && field.type !== "MULTI_SELECT") return value;
  const options = parseFieldOptions(field.options);
  const option = (v: string) => options.find((o) => same(o, v));
  if (field.type === "SELECT") return option(value) ?? null;
  const kept = parseFieldOptions(value).map(option).filter((o): o is string => !!o);
  return kept.length ? JSON.stringify(kept) : null;
}

export interface TransferPlan {
  status: string;
  versionId: string | null;
  assigneeId: string | null;
  labels: string[];
  componentIds: string[];
  /** By the target's field id. */
  customFieldValues: Record<string, string>;
  /** What the project has no place for, such as `Component "API"`. */
  leftBehind: string[];
  /** Required fields that would be empty. */
  missing: { id: string; name: string }[];
}

export function planTransfer(
  issue: TransferIssue,
  fromStatuses: Status[],
  target: TransferTarget,
  options: {
    /** Every issue gets this one instead of the nearest to its own. */
    status?: string;
    /** For fields the issue has nothing for, by the target's field id. */
    values?: Record<string, string>;
  } = {}
): TransferPlan {
  const leftBehind: string[] = [];
  const sameProject = issue.projectId === target.project.id;

  if (issue.sprint && !sameProject) leftBehind.push(`Sprint "${issue.sprint.name}"`);
  const version = issue.version && target.versions.find((v) => same(v.name, issue.version!.name));
  if (issue.version && !version) leftBehind.push(`Fix version "${issue.version.name}"`);
  const assigneeId = issue.assigneeId && target.people.has(issue.assigneeId) ? issue.assigneeId : null;
  if (issue.assignee && !assigneeId) leftBehind.push(`Assignee ${issue.assignee.name}`);

  const componentIds: string[] = [];
  for (const { component } of issue.components) {
    const match = target.components.find((c) => same(c.name, component.name));
    if (match) componentIds.push(match.id);
    else leftBehind.push(`Component "${component.name}"`);
  }

  const customFieldValues: Record<string, string> = {};
  for (const { value, customField } of issue.customFieldValues) {
    if (isBlankFieldValue(value)) continue;
    const field = target.fields.find((f) => same(f.name, customField.name) && !customFieldValues[f.id]);
    const carried = field ? carriedValue(value, customField.type, field) : null;
    if (field && carried !== null) customFieldValues[field.id] = carried;
    if (carried === null) leftBehind.push(`${customField.name}: ${customField.type === "MULTI_SELECT" ? parseFieldOptions(value).join(", ") : value}`);
  }
  for (const field of target.fields) {
    const given = options.values?.[field.id];
    if (!customFieldValues[field.id] && given !== undefined && !isBlankFieldValue(given)) customFieldValues[field.id] = given.trim();
  }

  return {
    status: options.status ?? matchingStatus(fromStatuses.find((s) => s.name === issue.status), issue.status, target.statuses),
    versionId: version?.id ?? null,
    assigneeId,
    labels: issue.labels.map((l) => l.label.name),
    componentIds,
    customFieldValues,
    leftBehind,
    missing: target.fields.filter((f) => f.required && !customFieldValues[f.id]).map((f) => ({ id: f.id, name: f.name })),
  };
}

/** These issues and everything beneath them, parents before children. */
export async function withDescendants(issueIds: string[]): Promise<string[]> {
  const all = [...new Set(issueIds)];
  for (let level = all; level.length > 0; ) {
    const children = await prisma.issue.findMany({ where: { parentId: { in: level } }, select: { id: true }, orderBy: { order: "asc" } });
    level = children.map((c) => c.id).filter((id) => !all.includes(id));
    all.push(...level);
  }
  return parentsFirst(all);
}

/** Ordered so that an issue whose parent is among them comes after it. */
export async function parentsFirst(issueIds: string[]): Promise<string[]> {
  const rows = await prisma.issue.findMany({ where: { id: { in: issueIds } }, select: { id: true, parentId: true } });
  const parentOf = new Map(rows.map((r) => [r.id, r.parentId]));
  const placed = new Set<string>();
  const ordered: string[] = [];
  const place = (id: string) => {
    if (placed.has(id) || !parentOf.has(id)) return;
    placed.add(id);
    const parent = parentOf.get(id);
    if (parent) place(parent);
    ordered.push(id);
  };
  issueIds.forEach(place);
  return ordered;
}
