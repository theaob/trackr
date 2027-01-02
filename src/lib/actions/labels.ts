"use server";

import prisma from "@/lib/db";
import { publishChange } from "@/lib/live";
import { revalidatePath } from "next/cache";
import {
  projectIdForIssue,
  projectIdForLabel,
  requireProjectAccess,
  requireProjectPermission,
  toActionError,
} from "@/lib/auth/guards";
import { isValidLabelName, normalizeLabelName } from "@/lib/labels";

async function revalidateProject(projectId: string) {
  publishChange(projectId);
  try {
    const project = await prisma.project.findUnique({ where: { id: projectId }, select: { key: true } });
    if (project) revalidatePath(`/projects/${project.key}`);
  } catch {}
}

/** A project's labels, for the autocomplete list -- every label ever used, not just ones currently attached. */
export async function getProjectLabels(projectId: string) {
  try {
    await requireProjectAccess(projectId);
    return await prisma.label.findMany({
      where: { projectId },
      orderBy: { name: "asc" },
    });
  } catch (error) {
    console.error("Failed to fetch project labels:", error);
    return [];
  }
}

export async function addIssueLabel(issueId: string, rawName: string) {
  try {
    const projectId = await projectIdForIssue(issueId);
    const { user } = await requireProjectPermission(projectId, "EDIT_ISSUE");

    const name = normalizeLabelName(rawName);
    if (!isValidLabelName(name)) {
      return { success: false as const, error: "Labels can't be empty or contain spaces." };
    }

    const label = await prisma.label.upsert({
      where: { projectId_name: { projectId, name } },
      create: { projectId, name },
      update: {},
    });

    const existing = await prisma.issueLabel.findUnique({
      where: { issueId_labelId: { issueId, labelId: label.id } },
    });
    if (existing) {
      return { success: true as const, issueLabel: { ...existing, label } };
    }

    const issueLabel = await prisma.issueLabel.create({
      data: { issueId, labelId: label.id },
    });

    const issue = await prisma.issue.findUnique({ where: { id: issueId }, select: { key: true } });
    await prisma.activityLog.create({
      data: {
        issueId,
        userId: user.id,
        action: "LABEL_ADDED",
        field: "labels",
        newValue: name,
      },
    });

    await revalidateProject(projectId);
    return { success: true as const, issueLabel: { ...issueLabel, label }, issueKey: issue?.key };
  } catch (error) {
    return toActionError(error, "Failed to add label");
  }
}

const MAX_BULK_BATCH = 200;

/** Attaches one label (find-or-create) to many issues at once, e.g. from the Issues list's bulk toolbar. */
export async function bulkAddLabel(issueIds: string[], rawName: string) {
  const ids = Array.from(new Set(issueIds));
  if (ids.length === 0) return { success: true as const, succeeded: 0, failed: [] as { id: string; error: string }[] };
  if (ids.length > MAX_BULK_BATCH) {
    return { success: false as const, error: `Select at most ${MAX_BULK_BATCH} issues at a time.` };
  }

  const failed: { id: string; error: string }[] = [];
  let succeeded = 0;

  for (const id of ids) {
    const res = await addIssueLabel(id, rawName);
    if (res.success) {
      succeeded++;
    } else {
      failed.push({ id, error: res.error || "Failed to add label" });
    }
  }

  return { success: true as const, succeeded, failed };
}

export async function removeIssueLabel(issueId: string, labelId: string) {
  try {
    const projectId = await projectIdForIssue(issueId);
    const { user } = await requireProjectPermission(projectId, "EDIT_ISSUE");

    const issueLabel = await prisma.issueLabel.findUnique({
      where: { issueId_labelId: { issueId, labelId } },
      include: { label: true },
    });
    if (!issueLabel) return { success: true as const };

    await prisma.issueLabel.delete({ where: { id: issueLabel.id } });

    await prisma.activityLog.create({
      data: {
        issueId,
        userId: user.id,
        action: "LABEL_REMOVED",
        field: "labels",
        newValue: issueLabel.label.name,
      },
    });

    await revalidateProject(projectId);
    return { success: true as const };
  } catch (error) {
    return toActionError(error, "Failed to remove label");
  }
}

// ---- Looking after a project's labels (project settings) ---------------------------

/** A project's labels and how many issues use each, for project settings. */
export async function getLabelUsage(projectId: string) {
  try {
    await requireProjectAccess(projectId);
    const labels = await prisma.label.findMany({
      where: { projectId },
      select: { id: true, name: true, _count: { select: { issues: true } } },
    });
    return labels
      .map((l) => ({ id: l.id, name: l.name, issueCount: l._count.issues }))
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch (error) {
    console.error("Failed to fetch label usage:", error);
    return [];
  }
}

/**
 * Rename a label everywhere it's used. Refused when the name is taken: that
 * would be a merge, which can't be undone, so mergeLabels is asked for by name.
 */
export async function renameLabel(labelId: string, rawName: string) {
  try {
    const projectId = await projectIdForLabel(labelId);
    await requireProjectPermission(projectId, "PROJECT_ADMIN");

    const name = normalizeLabelName(rawName);
    if (!isValidLabelName(name)) {
      return { success: false as const, error: "Labels can't be empty or contain spaces." };
    }
    const taken = await prisma.label.findUnique({ where: { projectId_name: { projectId, name } } });
    if (taken && taken.id !== labelId) {
      return { success: false as const, error: `There's already a label called "${name}". Merge the two instead.` };
    }

    const label = await prisma.label.update({ where: { id: labelId }, data: { name } });
    await revalidateProject(projectId);
    return { success: true as const, label };
  } catch (error) {
    return toActionError(error, "Failed to rename label");
  }
}

/** Put a label's issues under another label of the project, and delete it. */
export async function mergeLabels(labelId: string, intoLabelId: string) {
  try {
    const projectId = await projectIdForLabel(labelId);
    const { user } = await requireProjectPermission(projectId, "PROJECT_ADMIN");

    const merged = await prisma.$transaction(async (tx) => {
      const [from, into] = await Promise.all(
        [labelId, intoLabelId].map((id) =>
          tx.label.findFirst({ where: { id, projectId }, include: { issues: { select: { issueId: true } } } })
        )
      );
      if (!from || !into || from.id === into.id) return null;

      const already = new Set(into.issues.map((i) => i.issueId));
      const moving = from.issues.map((i) => i.issueId).filter((id) => !already.has(id));
      const entry = { userId: user.id, field: "labels" };
      await tx.issueLabel.createMany({ data: moving.map((issueId) => ({ issueId, labelId: into.id })) });
      await tx.activityLog.createMany({
        data: [
          ...from.issues.map(({ issueId }) => ({ ...entry, issueId, action: "LABEL_REMOVED", newValue: from.name })),
          ...moving.map((issueId) => ({ ...entry, issueId, action: "LABEL_ADDED", newValue: into.name })),
        ],
      });
      await tx.label.delete({ where: { id: from.id } });
      return { id: into.id, name: into.name, issueCount: into.issues.length + moving.length };
    });
    if (!merged) return { success: false as const, error: "Choose another label of this project." };

    await revalidateProject(projectId);
    return { success: true as const, label: merged };
  } catch (error) {
    return toActionError(error, "Failed to merge labels");
  }
}

/** Delete a label, taking it off every issue that has it. */
export async function deleteLabel(labelId: string) {
  try {
    const projectId = await projectIdForLabel(labelId);
    const { user } = await requireProjectPermission(projectId, "PROJECT_ADMIN");

    await prisma.$transaction(async (tx) => {
      const label = await tx.label.findUniqueOrThrow({ where: { id: labelId }, include: { issues: { select: { issueId: true } } } });
      await tx.activityLog.createMany({
        data: label.issues.map(({ issueId }) => ({
          issueId,
          userId: user.id,
          action: "LABEL_REMOVED",
          field: "labels",
          newValue: label.name,
        })),
      });
      await tx.label.delete({ where: { id: labelId } });
    });

    await revalidateProject(projectId);
    return { success: true as const };
  } catch (error) {
    return toActionError(error, "Failed to delete label");
  }
}
