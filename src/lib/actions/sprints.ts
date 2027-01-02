"use server";

import prisma from "@/lib/db";
import { publishChange } from "@/lib/live";
import { revalidatePath } from "next/cache";
import { triggerWebhooks } from "@/lib/webhookEvents";
import { DISPLAY_USER_SELECT } from "@/lib/auth/publicUser";
import {
  projectIdForSprint,
  requireProjectAccess,
  requireProjectPermission,
  toActionError,
} from "@/lib/auth/guards";
import {
  getBacklogStatusNames,
  getDoneStatusNames,
  getInitialStatusName,
  getPrimaryBacklogStatusName,
} from "@/lib/workflow";
import { planColumnOrder } from "@/lib/boardOrder";
import { runRules } from "@/lib/automation";
import { notifyStatusChange } from "@/lib/notify";
import { logFieldChanges } from "@/lib/fieldHistory";


/** Sprint issues per sprint, bounded so a large backlog cannot be loaded whole. */
const SPRINT_ISSUE_LIMIT = 200;

/**
 * History entries for moving issues to `newStatus` in bulk. The burndown and
 * flow reports rebuild the past from these, so a status change made by a
 * sprint operation must be recorded just like one made on the issue itself.
 */
type MovedIssue = { id: string; key: string; projectId: string; assigneeId: string | null; status: string };
const MOVED_ISSUE_SELECT = { id: true, key: true, projectId: true, assigneeId: true, status: true } as const;

/** Tell assignees and watchers about issues a sprint operation moved to a new status. */
async function notifyMoved(moved: MovedIssue[], newStatus: string, projectKey: string, actorId: string) {
  for (const issue of moved) {
    if (issue.status === newStatus) continue;
    await notifyStatusChange({ issue, projectKey, from: issue.status, to: newStatus, actorId });
  }
}

function statusChangeEntries(
  issues: { id: string; status: string }[],
  newStatus: string,
  userId: string
) {
  return issues
    .filter((issue) => issue.status !== newStatus)
    .map((issue) => ({
      issueId: issue.id,
      userId,
      action: "STATUS_CHANGED",
      field: "status",
      oldValue: issue.status,
      newValue: newStatus,
    }));
}

/** Everything showing the project is out of date, in this browser and everyone else's. */
function revalidateProjectRoutes(projectKey: string, projectId: string) {
  publishChange(projectId);
  try {
    revalidatePath(`/projects/${projectKey}`);
    revalidatePath(`/projects/${projectKey}/board`);
    revalidatePath(`/projects/${projectKey}/backlog`);
    revalidatePath(`/projects/${projectKey}/reports`);
    revalidatePath(`/projects/${projectKey}/issues`);
  } catch {}
}

/**
 * A project's open sprints as picker options: no issues, just what a sprint
 * dropdown shows. The project layout loads this on every page, so it must stay
 * light -- getProjectSprints carries every sprint's issues.
 */
export async function getSprintOptions(projectId: string) {
  try {
    await requireProjectAccess(projectId);
    return await prisma.sprint.findMany({
      where: { projectId, status: { not: "COMPLETED" } },
      select: { id: true, name: true, goal: true, status: true, projectId: true, startDate: true, endDate: true },
      orderBy: { createdAt: "desc" },
    });
  } catch (error) {
    console.error("Failed to fetch sprint options:", error);
    return [];
  }
}

export async function getProjectSprints(projectId: string) {
  try {
    await requireProjectAccess(projectId);

    const project = await prisma.project.findUnique({
      where: { id: projectId },
      select: { boardType: true },
    });
    if (project?.boardType === "KANBAN") {
      return [];
    }

    return await prisma.sprint.findMany({
      where: { projectId },
      include: {
        issues: {
          include: {
            assignee: { select: DISPLAY_USER_SELECT },
            parent: {
              select: { id: true, key: true, title: true, type: true },
            },
          },
          orderBy: [{ order: "asc" }, { createdAt: "asc" }],
          take: SPRINT_ISSUE_LIMIT,
        },
      },
      orderBy: { createdAt: "desc" },
    });
  } catch (error) {
    console.error("Failed to fetch sprints:", error);
    return [];
  }
}

export async function createSprint(projectId: string, name: string, goal?: string) {
  try {
    const { user } = await requireProjectPermission(projectId, "MANAGE_SPRINTS");

    const project = await prisma.project.findUnique({
      where: { id: projectId },
      select: { key: true, boardType: true },
    });

    if (!project) throw new Error("Project not found");

    if (project.boardType === "KANBAN") {
      return { success: false, error: "Kanban projects do not use sprints" };
    }

    if (!name?.trim()) {
      return { success: false, error: "Sprint name cannot be empty" };
    }

    const sprint = await prisma.sprint.create({
      data: {
        name: name.trim(),
        goal: goal || null,
        status: "FUTURE",
        projectId,
      },
    });

    revalidateProjectRoutes(project.key, projectId);
    triggerWebhooks("sprint:created", sprint, projectId, {
      actor: { id: user.id, name: user.name, email: user.email, avatarUrl: user.avatarUrl },
    });
    return { success: true as const, sprint };
  } catch (error) {
    return toActionError(error, "Failed to create sprint");
  }
}

export async function startSprint(
  sprintId: string,
  data: { startDate: Date; endDate: Date; goal?: string; name?: string }
) {
  try {
    const projectId = await projectIdForSprint(sprintId);
    const { user } = await requireProjectPermission(projectId, "MANAGE_SPRINTS");

    const sprint = await prisma.sprint.findUnique({
      where: { id: sprintId },
      include: { project: true },
    });

    if (!sprint) throw new Error("Sprint not found");

    if (sprint.project.boardType === "KANBAN") {
      return { success: false, error: "Kanban projects do not use sprints" };
    }

    if (sprint.status === "COMPLETED") {
      return { success: false, error: "A completed sprint cannot be started again." };
    }

    // A board shows exactly one active sprint, so refuse to create a second.
    const otherActive = await prisma.sprint.findFirst({
      where: { projectId, status: "ACTIVE", id: { not: sprintId } },
      select: { name: true },
    });
    if (otherActive) {
      return {
        success: false,
        error: `${otherActive.name} is already active. Complete it before starting another sprint.`,
      };
    }

    if (data.endDate <= data.startDate) {
      return { success: false, error: "The sprint end date must come after its start date." };
    }

    const updated = await prisma.sprint.update({
      where: { id: sprintId },
      data: {
        status: "ACTIVE",
        startDate: data.startDate,
        endDate: data.endDate,
        ...(data.name?.trim() && { name: data.name.trim() }),
        ...(data.goal !== undefined && { goal: data.goal }),
      },
    });

    revalidateProjectRoutes(sprint.project.key, sprint.projectId);
    triggerWebhooks("sprint:started", updated, sprint.projectId, {
      actor: { id: user.id, name: user.name, email: user.email, avatarUrl: user.avatarUrl },
    });
    return { success: true as const, sprint: updated };
  } catch (error) {
    return toActionError(error, "Failed to start sprint");
  }
}

export async function completeSprint(sprintId: string, moveToSprintId?: string | null) {
  try {
    const projectId = await projectIdForSprint(sprintId);
    const { user } = await requireProjectPermission(projectId, "MANAGE_SPRINTS");

    const sprint = await prisma.sprint.findUnique({
      where: { id: sprintId },
      select: { id: true, name: true, projectId: true, status: true, project: true },
    });

    if (!sprint) throw new Error("Sprint not found");
    if (sprint.project.boardType === "KANBAN") {
      return { success: false, error: "Kanban projects do not use sprints" };
    }
    if (sprint.status === "COMPLETED") {
      return { success: false, error: "This sprint is already complete." };
    }

    if (moveToSprintId) {
      const target = await prisma.sprint.findUnique({
        where: { id: moveToSprintId },
        select: { projectId: true, status: true },
      });
      if (!target || target.projectId !== projectId) {
        return { success: false, error: "Target sprint not found in this project" };
      }
      if (target.status === "COMPLETED") {
        return { success: false, error: "Cannot roll issues into a finished sprint" };
      }
    }

    const [doneNames, backlogStatusName] = await Promise.all([
      getDoneStatusNames(projectId),
      moveToSprintId ? Promise.resolve(null) : getPrimaryBacklogStatusName(projectId),
    ]);

    // Closing the sprint and rolling its issues over is one unit of work: a
    // failure partway through must not leave a closed sprint holding open
    // issues.
    const moved = await prisma.$transaction(async (tx): Promise<MovedIssue[]> => {
      await tx.sprint.update({
        where: { id: sprintId },
        data: { status: "COMPLETED", completedAt: new Date() },
      });

      const unfinished = { sprintId, status: { notIn: doneNames } };
      const moving = await tx.issue.findMany({
        where: unfinished,
        select: { ...MOVED_ISSUE_SELECT, storyPoints: true },
      });
      await tx.sprintUnfinishedIssue.createMany({
        data: moving.map((i) => ({ sprintId, issueId: i.id, storyPoints: i.storyPoints, status: i.status })),
      });
      await logFieldChanges(
        moving.map((i) => ({ issueId: i.id, before: { sprintId }, after: { sprintId: moveToSprintId ?? null } })),
        user.id,
        tx
      );
      if (moveToSprintId) {
        await tx.issue.updateMany({ where: unfinished, data: { sprintId: moveToSprintId } });
        return [];
      }

      // Back to the backlog, which means the backlog status too -- otherwise
      // the issues reappear on the board with no sprint.
      await tx.issue.updateMany({
        where: { id: { in: moving.map((i) => i.id) } },
        data: { sprintId: null, status: backlogStatusName! },
      });
      await tx.activityLog.createMany({
        data: statusChangeEntries(moving, backlogStatusName!, user.id),
      });
      return moving;
    });

    if (backlogStatusName) await notifyMoved(moved, backlogStatusName, sprint.project.key, user.id);

    revalidateProjectRoutes(sprint.project.key, sprint.projectId);
    triggerWebhooks(
      "sprint:completed",
      { id: sprint.id, name: sprint.name, projectId: sprint.projectId },
      sprint.projectId,
      {
        actor: { id: user.id, name: user.name, email: user.email, avatarUrl: user.avatarUrl },
      }
    );
    return { success: true as const };
  } catch (error) {
    return toActionError(error, "Failed to complete sprint");
  }
}


export async function moveIssueToSprint(
  issueId: string,
  sprintId: string | null,
  newOrder?: number,
  orderedIssueIds?: string[]
) {
  try {
    const issue = await prisma.issue.findUnique({
      where: { id: issueId },
      include: { project: true },
    });

    if (!issue) throw new Error("Issue not found");

    const { user } = await requireProjectPermission(issue.projectId, "MOVE_ISSUE");

    if (sprintId) {
      if (issue.project.boardType === "KANBAN") {
        return { success: false, error: "Kanban projects do not use sprints" };
      }
      if (issue.type === "EPIC") {
        return { success: false, error: "Epics cannot be assigned to a sprint" };
      }
      const targetSprint = await prisma.sprint.findUnique({
        where: { id: sprintId },
        select: { projectId: true, status: true },
      });
      if (!targetSprint || targetSprint.projectId !== issue.projectId) {
        return { success: false, error: "Sprint not found in this project" };
      }
      if (targetSprint.status === "COMPLETED") {
        return { success: false, error: "Cannot add items to finished sprints" };
      }
    }

    const backlogNames = await getBacklogStatusNames(issue.projectId);
    const backlogStatusName = await getPrimaryBacklogStatusName(issue.projectId);
    const isFromBacklog = backlogNames.some(
      (b) => b.toLowerCase() === issue.status.toLowerCase()
    );
    const newStatus = sprintId
      ? isFromBacklog
        ? await getInitialStatusName(issue.projectId)
        : issue.status
      : backlogStatusName;

    const statusChanged = issue.status !== newStatus;
    const sprintChanged = issue.sprintId !== sprintId;

    if (orderedIssueIds && orderedIssueIds.length > 0 && newOrder !== undefined) {
      // Validate sibling IDs belong to the same project
      const siblingIds = orderedIssueIds
        .filter((id) => id !== issueId)
        .slice(0, 500);

      const validSiblingIds = siblingIds.length
        ? (
            await prisma.issue.findMany({
              where: { id: { in: siblingIds }, projectId: issue.projectId },
              select: { id: true },
            })
          ).map((row) => row.id)
        : [];

      const { resolvedOrder, siblingWrites } = planColumnOrder(
        issueId,
        orderedIssueIds,
        validSiblingIds,
        newOrder
      );

      await prisma.$transaction([
        prisma.issue.update({
          where: { id: issueId },
          data: {
            sprintId,
            status: newStatus,
            order: resolvedOrder,
          },
        }),
        ...siblingWrites.map(({ id, order }) =>
          prisma.issue.update({ where: { id }, data: { order } })
        ),
      ]);
    } else {
      await prisma.issue.update({
        where: { id: issueId },
        data: {
          sprintId,
          status: newStatus,
        },
      });
    }

    await logFieldChanges([{ issueId, before: issue, after: { sprintId } }], user.id);
    if (statusChanged) {
      await prisma.activityLog.createMany({
        data: statusChangeEntries([issue], newStatus, user.id),
      });
      await notifyMoved([issue], newStatus, issue.project.key, user.id);
    }

    revalidateProjectRoutes(issue.project.key, issue.projectId);

    if (statusChanged || sprintChanged) {
      triggerWebhooks(
        "issue:updated",
        { issueId, sprintId, status: newStatus },
        issue.projectId
      );
    }
    if (statusChanged) await runRules({ projectId: issue.projectId, issueId, trigger: "STATUS", value: newStatus });

    return { success: true as const };
  } catch (error) {
    return toActionError(error, "Failed to move issue to sprint");
  }
}

export async function reorderBacklogIssue(
  issueId: string,
  targetSprintId: string | null,
  newOrder: number,
  orderedIssueIds: string[]
) {
  return moveIssueToSprint(issueId, targetSprintId, newOrder, orderedIssueIds);
}

export async function updateSprint(
  sprintId: string,
  data: {
    name?: string;
    startDate?: Date | null;
    endDate?: Date | null;
    goal?: string | null;
  }
) {
  try {
    const projectId = await projectIdForSprint(sprintId);
    const { user } = await requireProjectPermission(projectId, "MANAGE_SPRINTS");

    const sprint = await prisma.sprint.findUnique({
      where: { id: sprintId },
      include: { project: true },
    });

    if (!sprint) throw new Error("Sprint not found");

    if (sprint.project.boardType === "KANBAN") {
      return { success: false, error: "Kanban projects do not use sprints" };
    }

    const trimmedName = data.name !== undefined ? data.name.trim() : undefined;
    if (trimmedName !== undefined && !trimmedName) {
      return { success: false, error: "Sprint name cannot be empty" };
    }

    if (sprint.status === "ACTIVE" && (data.startDate === null || data.endDate === null)) {
      return { success: false, error: "An active sprint must have both a start date and an end date." };
    }

    const newStart = data.startDate !== undefined ? data.startDate : sprint.startDate;
    const newEnd = data.endDate !== undefined ? data.endDate : sprint.endDate;

    if (newStart && newEnd && newEnd <= newStart) {
      return { success: false, error: "The sprint end date must come after its start date." };
    }

    const updated = await prisma.sprint.update({
      where: { id: sprintId },
      data: {
        ...(trimmedName !== undefined && { name: trimmedName }),
        ...(data.startDate !== undefined && { startDate: data.startDate }),
        ...(data.endDate !== undefined && { endDate: data.endDate }),
        ...(data.goal !== undefined && { goal: data.goal ? data.goal.trim() : null }),
      },
      include: { project: true },
    });

    revalidateProjectRoutes(sprint.project.key, sprint.projectId);
    triggerWebhooks("sprint:updated", updated, sprint.projectId, {
      actor: { id: user.id, name: user.name, email: user.email, avatarUrl: user.avatarUrl },
    });
    return { success: true as const, sprint: updated };
  } catch (error) {
    return toActionError(error, "Failed to update sprint");
  }
}

export async function renameSprint(sprintId: string, name: string) {
  return updateSprint(sprintId, { name });
}

export async function deleteSprint(sprintId: string) {
  try {
    const projectId = await projectIdForSprint(sprintId);
    const { user } = await requireProjectPermission(projectId, "MANAGE_SPRINTS");

    const sprint = await prisma.sprint.findUnique({
      where: { id: sprintId },
      select: { id: true, name: true, status: true, project: true },
    });

    if (!sprint) throw new Error("Sprint not found");
    if (sprint.project.boardType === "KANBAN") {
      return { success: false, error: "Kanban projects do not use sprints" };
    }
    if (sprint.status === "ACTIVE") {
      return { success: false, error: "Cannot delete an active sprint. Complete it first." };
    }
    if (sprint.status === "COMPLETED") {
      return {
        success: false,
        error: "Completed sprints can't be deleted: their velocity and burndown history depend on them.",
      };
    }

    const [backlogStatusName, doneNames] = await Promise.all([
      getPrimaryBacklogStatusName(projectId),
      getDoneStatusNames(projectId),
    ]);

    // Return the sprint's issues to the backlog, then remove it, as one unit.
    // Finished issues keep their status: leaving a sprint doesn't undo work.
    const moved = await prisma.$transaction(async (tx) => {
      const unfinished = await tx.issue.findMany({
        where: { sprintId, status: { notIn: doneNames } },
        select: MOVED_ISSUE_SELECT,
      });
      await tx.issue.updateMany({
        where: { id: { in: unfinished.map((i) => i.id) } },
        data: { sprintId: null, status: backlogStatusName },
      });
      await tx.activityLog.createMany({
        data: statusChangeEntries(unfinished, backlogStatusName, user.id),
      });
      const leaving = await tx.issue.findMany({ where: { OR: [{ sprintId }, { id: { in: unfinished.map((i) => i.id) } }] }, select: { id: true } });
      await logFieldChanges(
        leaving.map((i) => ({ issueId: i.id, before: { sprintId }, after: { sprintId: null } })),
        user.id,
        tx
      );
      await tx.issue.updateMany({ where: { sprintId }, data: { sprintId: null } });
      await tx.sprint.delete({ where: { id: sprintId } });
      return unfinished;
    });

    await notifyMoved(moved, backlogStatusName, sprint.project.key, user.id);

    revalidateProjectRoutes(sprint.project.key, sprint.project.id);
    triggerWebhooks(
      "sprint:deleted",
      { id: sprint.id, name: sprint.name, projectId },
      projectId,
      {
        actor: { id: user.id, name: user.name, email: user.email, avatarUrl: user.avatarUrl },
      }
    );
    return { success: true as const };
  } catch (error) {
    return toActionError(error, "Failed to delete sprint");
  }
}
