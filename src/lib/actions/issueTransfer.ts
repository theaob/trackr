"use server";

import prisma from "@/lib/db";
import { publishChange } from "@/lib/live";
import { revalidatePath } from "next/cache";
import {
  AuthError,
  canModerateProject,
  checkProjectPermission,
  requireProjectAccess,
  requireProjectPermission,
  requireUser,
  teamProjectIds,
  toActionError,
} from "@/lib/auth/guards";
import type { SessionUser } from "@/lib/auth/publicUser";
import { createIssue } from "@/lib/actions/issues";
import { numberValueOf } from "@/lib/customFieldValues";
import { newStoredName, readAttachmentFile, writeAttachmentFile } from "@/lib/attachmentStorage";
import { logFieldChanges } from "@/lib/fieldHistory";
import { createIssueWithKey, issueNumber } from "@/lib/issueKeys";
import {
  TRANSFER_INCLUDE,
  parentsFirst,
  planTransfer,
  transferTarget,
  withDescendants,
  type TransferIssue,
  type TransferPlan,
  type TransferTarget,
} from "@/lib/issueTransfer";
import { groupNotifications, issueLink, notifyUsers } from "@/lib/notify";
import { triggerWebhooks } from "@/lib/webhookEvents";
import { getWorkflowStatuses } from "@/lib/workflow";
import type { CustomField, IssueType, PriorityLevel } from "@/types";

/** Copying issues, and moving them to another project. */

const MAX_TRANSFER = 200;

export interface TransferOptions {
  /** Take everything beneath the issues along too. */
  withChildren?: boolean;
  /** A status of the target project for all of them, instead of the nearest to each one's own. */
  status?: string;
  /** For required fields the issues have nothing for, by the target's custom field id. */
  values?: Record<string, string>;
}

export interface TransferResult {
  success: true;
  done: { id: string; from: string; key: string }[];
  /** Ones that stayed as they were, and why. */
  failed: { id: string; key: string; error: string }[];
}

type Failure = { success: false; error: string };

/** The projects issues can be copied or moved to: open ones where the caller can create issues. */
export async function getTransferProjects() {
  try {
    const user = await requireUser();
    const projects = await prisma.project.findMany({
      where: { id: { in: [...(await teamProjectIds(user.id))] }, archivedAt: null },
      select: { id: true, key: true, name: true },
      orderBy: { name: "asc" },
    });
    const allowed = await Promise.all(projects.map(async (p) => (await checkProjectPermission(user.id, p.id, "CREATE_ISSUE")).allowed));
    return projects.filter((_, i) => allowed[i]);
  } catch (error) {
    if (!(error instanceof AuthError)) console.error("Failed to load projects to move to:", error);
    return [];
  }
}

/** What's known about the issues and where they're headed, with the ones that can't go and why. */
async function prepare(issueIds: string[], targetProjectId: string, kind: "copy" | "move", options: TransferOptions) {
  const { user } = await requireProjectPermission(targetProjectId, "CREATE_ISSUE");
  const ids = options.withChildren ? await withDescendants(issueIds) : await parentsFirst([...new Set(issueIds)]);
  if (ids.length === 0) throw new AuthError("Those issues no longer exist.", 404);
  if (ids.length > MAX_TRANSFER) throw new AuthError(`At most ${MAX_TRANSFER} issues can be ${kind === "copy" ? "copied" : "moved"} at a time, and this is ${ids.length}.`, 400);

  const rows = await prisma.issue.findMany({ where: { id: { in: ids } }, include: TRANSFER_INCLUDE });
  const issues = ids.map((id) => rows.find((r) => r.id === id)!);
  const target = await transferTarget(targetProjectId);
  if (options.status !== undefined && !target.statuses.some((s) => s.name === options.status)) {
    throw new AuthError(`"${options.status}" is not a status in ${target.project.name}'s workflow.`, 400);
  }

  const sources = new Map<string, { statuses: Awaited<ReturnType<typeof getWorkflowStatuses>>; refuses: (issue: TransferIssue) => string | null }>();
  for (const projectId of new Set(issues.map((i) => i.projectId))) {
    sources.set(projectId, { statuses: await getWorkflowStatuses(projectId), refuses: await refusal(projectId, targetProjectId, kind, user) });
  }

  const plans = new Map<string, TransferPlan>();
  const refused: { id: string; key: string; error: string }[] = [];
  for (const issue of issues) {
    const source = sources.get(issue.projectId)!;
    const error = source.refuses(issue);
    if (error) {
      // Nothing about an issue the caller can't see, its key included.
      refused.push({ id: issue.id, key: error === NOT_FOUND ? "?" : issue.key, error });
      continue;
    }
    plans.set(issue.id, planTransfer(issue, source.statuses, target, options));
  }
  return { user, target, issues, plans, refused };
}

const NOT_FOUND = "You do not have access to this project.";

/**
 * Why an issue can't leave its project. Moving takes an issue away from
 * everyone there, so it needs what deleting one does.
 */
async function refusal(projectId: string, targetProjectId: string, kind: "copy" | "move", user: SessionUser) {
  const reason = (error: unknown) => {
    if (error instanceof AuthError) return error.message;
    throw error;
  };
  if (kind === "copy") {
    const error = await requireProjectAccess(projectId).then(() => null, reason);
    return () => (error ? NOT_FOUND : null);
  }
  if (projectId === targetProjectId) return () => "It's already in this project.";
  if (!(await checkProjectPermission(user.id, projectId, "VIEW_PROJECT")).allowed) return () => NOT_FOUND;
  try {
    const auth = await requireProjectPermission(projectId, "DELETE_ISSUE");
    const moderator = await canModerateProject(auth);
    return (issue: TransferIssue) =>
      moderator || issue.reporterId === user.id ? null : "Only project administrators or the issue's reporter can move this issue.";
  } catch (error) {
    const message = reason(error);
    return () => message;
  }
}

export interface TransferPreview {
  success: true;
  /** Issues going, those beneath the chosen ones included when asked for. */
  count: number;
  /** How many more there are beneath the chosen ones. */
  childCount: number;
  statuses: string[];
  /** Where each status ends up, for the ones that change. */
  statusChanges: { from: string; to: string; count: number }[];
  /** What the project has no place for, most common first. */
  leftBehind: { what: string; count: number }[];
  /** Required fields that some of the issues have nothing for. */
  missingFields: CustomField[];
  refused: { key: string; error: string }[];
}

/** What copying or moving these issues would do, before doing it. */
export async function previewTransfer(
  issueIds: string[],
  targetProjectId: string,
  kind: "copy" | "move",
  withChildren: boolean
): Promise<TransferPreview | Failure> {
  try {
    await requireProjectPermission(targetProjectId, "CREATE_ISSUE");
    const { target, issues, plans, refused } = await prepare(issueIds, targetProjectId, kind, { withChildren });
    const beneath = (await withDescendants(issueIds)).length - new Set(issueIds).size;

    const statusChanges = new Map<string, { from: string; to: string; count: number }>();
    const left = new Map<string, number>();
    for (const issue of issues) {
      const plan = plans.get(issue.id);
      if (!plan) continue;
      // A copy starts as new issues do.
      if (kind === "move" && plan.status !== issue.status) {
        const change = statusChanges.get(issue.status) ?? { from: issue.status, to: plan.status, count: 0 };
        change.count++;
        statusChanges.set(issue.status, change);
      }
      for (const what of plan.leftBehind) left.set(what, (left.get(what) ?? 0) + 1);
    }
    const missing = new Set([...plans.values()].flatMap((p) => p.missing.map((f) => f.id)));
    return {
      success: true,
      count: plans.size,
      childCount: Math.max(0, beneath),
      statuses: target.statuses.map((s) => s.name),
      statusChanges: [...statusChanges.values()],
      leftBehind: [...left].map(([what, count]) => ({ what, count })).sort((a, b) => b.count - a.count),
      missingFields: target.fields.filter((f) => missing.has(f.id)) as unknown as CustomField[],
      refused: refused.map(({ key, error }) => ({ key, error })),
    };
  } catch (error) {
    return toActionError(error, "Failed to check what would change");
  }
}

const missingText = (plan: TransferPlan, target: TransferTarget) =>
  `${plan.missing.map((f) => `"${f.name}"`).join(", ")} ${plan.missing.length === 1 ? "is" : "are"} required in ${target.project.name}.`;

/**
 * Move issues to another project. Each gets a new key; the old one keeps
 * leading to it. Comments, files, history, links and logged time go along.
 */
export async function moveIssues(issueIds: string[], targetProjectId: string, options: TransferOptions = {}): Promise<TransferResult | Failure> {
  try {
    await requireProjectPermission(targetProjectId, "CREATE_ISSUE");
    const { user, target, issues, plans, refused: failed } = await prepare(issueIds, targetProjectId, "move", options);
    for (const issue of issues) {
      const plan = plans.get(issue.id);
      if (!plan?.missing.length) continue;
      failed.push({ id: issue.id, key: issue.key, error: missingText(plan, target) });
      plans.delete(issue.id);
    }

    const done: TransferResult["done"] = [];
    const moved = new Set<string>();
    await groupNotifications(async () => {
      for (const issue of issues) {
        const plan = plans.get(issue.id);
        if (!plan) continue;
        try {
          const key = await moveOne(issue, plan, target, user, { parentMoved: !!issue.parentId && moved.has(issue.parentId), moving: new Set(plans.keys()) });
          moved.add(issue.id);
          done.push({ id: issue.id, from: issue.key, key });
        } catch (error) {
          console.error(`Failed to move ${issue.key}:`, error);
          if (issue.parentId && moved.has(issue.parentId)) await prisma.issue.update({ where: { id: issue.id }, data: { parentId: null } }).catch(() => {});
          failed.push({ id: issue.id, key: issue.key, error: "Something went wrong, so it stayed where it was." });
        }
      }
    });
    const touched = new Set([targetProjectId, ...issues.filter((i) => moved.has(i.id)).map((i) => i.projectId)]);
    if (moved.size > 0) touched.forEach(publishChange);
    revalidate();
    return { success: true, done, failed };
  } catch (error) {
    return toActionError(error, "Failed to move the issues");
  }
}

async function moveOne(
  issue: TransferIssue,
  plan: TransferPlan,
  target: TransferTarget,
  user: SessionUser,
  { parentMoved, moving }: { parentMoved: boolean; moving: Set<string> }
): Promise<string> {
  const { project } = target;
  const source = await prisma.project.findUniqueOrThrow({ where: { id: issue.projectId }, select: { id: true, key: true, name: true, allowAnonymousViewers: true } });
  const last = await prisma.issue.aggregate({ where: { projectId: project.id, status: plan.status, type: { not: "EPIC" } }, _max: { order: true } });
  // Someone watching from the old project may not be able to see this one.
  const open = (await prisma.project.findUniqueOrThrow({ where: { id: project.id }, select: { allowAnonymousViewers: true } })).allowAnonymousViewers;
  const parentId = parentMoved ? issue.parentId : null;

  const key = await createIssueWithKey(project.id, project.key, (newKey) =>
    prisma.$transaction(async (tx) => {
      // Its number stays spent, even if it was the project's newest issue.
      await tx.project.updateMany({
        where: { id: source.id, issueCounter: { lt: issueNumber(issue.key) } },
        data: { issueCounter: issueNumber(issue.key) },
      });
      await tx.issueFormerKey.upsert({
        where: { key: issue.key },
        create: { key: issue.key, issueId: issue.id },
        update: { issueId: issue.id },
      });
      const after = { sprintId: null, versionId: plan.versionId, parentId };
      await logFieldChanges([{ issueId: issue.id, before: issue, after }], user.id, tx);

      await tx.issue.update({
        where: { id: issue.id },
        data: {
          key: newKey,
          projectId: project.id,
          status: plan.status,
          order: issue.type === "EPIC" ? 0 : (last._max.order ?? -1) + 1,
          assigneeId: plan.assigneeId,
          ...after,
        },
      });

      // What stays loses its parent, which is no longer in its project.
      const staying = await tx.issue.findMany({
        where: { parentId: issue.id, projectId: source.id, id: { notIn: [...moving] } },
        select: { id: true, parentId: true },
      });
      await logFieldChanges(staying.map((c) => ({ issueId: c.id, before: c, after: { parentId: null } })), user.id, tx);
      await tx.issue.updateMany({ where: { id: { in: staying.map((c) => c.id) } }, data: { parentId: null } });

      await tx.issueLabel.deleteMany({ where: { issueId: issue.id } });
      for (const name of plan.labels) {
        const label = await tx.label.upsert({ where: { projectId_name: { projectId: project.id, name } }, create: { projectId: project.id, name }, update: {} });
        await tx.issueLabel.create({ data: { issueId: issue.id, labelId: label.id } });
      }
      await tx.issueComponent.deleteMany({ where: { issueId: issue.id } });
      await tx.issueComponent.createMany({ data: plan.componentIds.map((componentId) => ({ issueId: issue.id, componentId })) });
      await tx.customFieldValue.deleteMany({ where: { issueId: issue.id } });
      await tx.customFieldValue.createMany({ data: customFieldRows(issue.id, plan) });
      await tx.sprintUnfinishedIssue.deleteMany({ where: { issueId: issue.id } });
      if (!open) await tx.watcher.deleteMany({ where: { issueId: issue.id, userId: { notIn: [...target.people] } } });

      const entry = (action: string, field: string, oldValue: string | null, newValue: string) => ({ issueId: issue.id, userId: user.id, action, field, oldValue, newValue });
      await tx.activityLog.createMany({
        data: [
          entry("MOVED_PROJECT", "project", issue.key, newKey),
          ...(plan.status !== issue.status ? [entry("STATUS_CHANGED", "status", issue.status, plan.status)] : []),
          ...(plan.leftBehind.length ? [entry("LEFT_BEHIND", "project", null, plan.leftBehind.join("; "))] : []),
        ],
      });
      return newKey;
    })
  );

  const watchers = await prisma.watcher.findMany({ where: { issueId: issue.id }, select: { userId: true } });
  await notifyUsers(
    project.id,
    [plan.assigneeId, ...watchers.map((w) => w.userId)],
    { kind: "status", title: `${key} was moved here from ${source.name}`, message: `${issue.key}: ${issue.title}`, link: issueLink(project.key, key), groupTitle: (n) => `${n} issues were moved here from ${source.name}` },
    [user.id]
  );
  // To both projects' webhooks, so it says no more about the issue than each already knew.
  const data = { id: issue.id, key, previousKey: issue.key, title: issue.title, fromProject: source.key, toProject: project.key };
  const actor = { id: user.id, name: user.name, email: user.email, avatarUrl: user.avatarUrl };
  triggerWebhooks("issue:moved", data, project.id, { actor, issueId: issue.id });
  triggerWebhooks("issue:moved", data, source.id, { actor, issueId: issue.id });
  return key;
}

const customFieldRows = (issueId: string, plan: TransferPlan) =>
  Object.entries(plan.customFieldValues).map(([customFieldId, value]) => ({ issueId, customFieldId, value, numberValue: numberValueOf(value) }));

/**
 * Copy issues, into the same project or another. A copy has the original's
 * text, fields, labels and components, and its files when asked for; not its
 * comments, history, links, watchers or logged time.
 */
export async function copyIssues(
  issueIds: string[],
  targetProjectId: string,
  options: TransferOptions & { withAttachments?: boolean; /** For a single copy. */ title?: string } = {}
): Promise<TransferResult | Failure> {
  try {
    await requireProjectPermission(targetProjectId, "CREATE_ISSUE");
    const { user, target, issues, plans, refused: failed } = await prepare(issueIds, targetProjectId, "copy", options);
    const done: TransferResult["done"] = [];
    /** Each copy's id, by the original's. */
    const copies = new Map<string, string>();
    const day = (date: Date | null) => date?.toISOString() ?? null;

    await groupNotifications(async () => {
      for (const issue of issues) {
        const plan = plans.get(issue.id);
        if (!plan) continue;
        const fail = (error: string) => failed.push({ id: issue.id, key: issue.key, error });
        if (plan.missing.length) {
          fail(missingText(plan, target));
          continue;
        }
        const here = issue.projectId === target.project.id;
        const res = await createIssue({
          projectId: target.project.id,
          title: options.title?.trim() && issue.id === issueIds[0] ? options.title : issue.title,
          description: issue.description ?? undefined,
          type: issue.type as IssueType,
          priority: issue.priority as PriorityLevel,
          storyPoints: issue.storyPoints,
          startDate: day(issue.startDate),
          dueDate: day(issue.dueDate),
          // New work, so it starts where new issues do unless told otherwise.
          status: options.status,
          sprintId: here && issue.sprint && issue.sprint.status !== "COMPLETED" && target.project.boardType !== "KANBAN" ? issue.sprint.id : null,
          versionId: plan.versionId,
          assigneeId: plan.assigneeId,
          parentId: issue.parentId ? (copies.get(issue.parentId) ?? (here ? issue.parentId : null)) : null,
          customFieldValues: plan.customFieldValues,
          fromElsewhere: true,
        });
        if (!res.success || !res.issue) {
          fail(("error" in res && res.error) || "Failed to copy it.");
          continue;
        }
        const copy = res.issue;
        copies.set(issue.id, copy.id);
        done.push({ id: copy.id, from: issue.key, key: copy.key });

        for (const name of plan.labels) {
          const label = await prisma.label.upsert({
            where: { projectId_name: { projectId: target.project.id, name } },
            create: { projectId: target.project.id, name },
            update: {},
          });
          await prisma.issueLabel.create({ data: { issueId: copy.id, labelId: label.id } });
        }
        await prisma.issueComponent.createMany({ data: plan.componentIds.map((componentId) => ({ issueId: copy.id, componentId })) });
        const estimate = issue.originalEstimateSeconds;
        const description = options.withAttachments ? await copyAttachments(issue, copy.id, user.id) : null;
        await prisma.issue.update({
          where: { id: copy.id },
          data: {
            ...(estimate !== null && { originalEstimateSeconds: estimate, remainingEstimateSeconds: estimate }),
            ...(description !== null && { description }),
          },
        });
        await prisma.activityLog.create({ data: { issueId: copy.id, userId: user.id, action: "COPIED_FROM", field: "issue", newValue: issue.key } });
      }
    });
    if (done.length > 0) publishChange(targetProjectId);
    revalidate();
    return { success: true, done, failed };
  } catch (error) {
    return toActionError(error, "Failed to copy the issues");
  }
}

/** Copies an issue's files, and returns its description with any images in it pointing at the copies. */
async function copyAttachments(issue: TransferIssue, copyId: string, userId: string): Promise<string | null> {
  const files = await prisma.attachment.findMany({ where: { issueId: issue.id }, orderBy: { createdAt: "asc" } });
  let description = issue.description;
  for (const file of files) {
    try {
      const storedName = newStoredName();
      await writeAttachmentFile(copyId, storedName, await readAttachmentFile(issue.id, file.storedName));
      const copied = await prisma.attachment.create({
        data: { issueId: copyId, fileName: file.fileName, mimeType: file.mimeType, size: file.size, storedName, uploadedById: userId },
      });
      description = description?.replaceAll(`/attachments/${file.id}`, `/attachments/${copied.id}`) ?? null;
    } catch (error) {
      console.error(`Failed to copy ${file.fileName} of ${issue.key}:`, error);
    }
  }
  return description;
}

function revalidate() {
  try {
    revalidatePath("/projects", "layout");
  } catch {}
}
