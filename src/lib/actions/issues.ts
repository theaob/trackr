"use server";

import prisma from "@/lib/db";
import { publishChange } from "@/lib/live";
import type { Prisma } from "@prisma/client";
import { priorityPage } from "@/lib/prioritySort";
import { IssueStatus, IssueType, PriorityLevel, WebhookActor, WebhookChangelogItem } from "@/types";
import { revalidatePath } from "next/cache";
import { triggerWebhooks } from "@/lib/webhookEvents";
import { issueLink, notifyStatusChange, notifyUsers } from "@/lib/notify";
import { deleteIssueAttachmentDir } from "@/lib/attachmentStorage";
import { DISPLAY_USER_SELECT } from "@/lib/auth/publicUser";
import {
  accessibleProjectIds,
  listedProjectIds,
  AuthError,
  projectIdForIssue,
  teamProjectIds,
  requireProjectAccess,
  requireProjectPermission,
  toActionError,
  canModerateProject,
  isProjectTeamMember,
} from "@/lib/auth/guards";
import { closedVersionError } from "@/lib/versionRules";
import { getCurrentUser } from "@/lib/auth/session";
import { notifyMentions } from "@/lib/mentions";
import { createIssueWithKey, issueIdForKey } from "@/lib/issueKeys";
import { attachStatusColors } from "@/lib/statusColorLookup";
import { planColumnOrder } from "@/lib/boardOrder";
import {
  getBacklogStatusNames,
  getDoneStatusNames,
  getInitialStatusName,
  getPrimaryBacklogStatusName,
  getWorkflowStatuses,
  isTransitionAllowed,
} from "@/lib/workflow";
import { prepareTql } from "@/lib/tql/prepare";
import { logFieldChanges } from "@/lib/fieldHistory";
import { runRules } from "@/lib/automation";
import { actingRule } from "@/lib/auth/actingUser";
import { MAX_BULK_SELECTION } from "@/lib/bulkIssues";
import { issueFieldError } from "@/lib/issueRules";
import { isBlankFieldValue, missingRequiredField, numberValueOf } from "@/lib/customFieldValues";

const USER_SELECT = { select: DISPLAY_USER_SELECT } as const;

/** Everything showing the project is out of date, in this browser and everyone else's. */
function revalidateProjectRoutes(projectKey: string, projectId: string) {
  publishChange(projectId);
  try {
    revalidatePath(`/projects/${projectKey}`);
    revalidatePath(`/projects/${projectKey}/board`);
    revalidatePath(`/projects/${projectKey}/backlog`);
    revalidatePath(`/projects/${projectKey}/reports`);
    revalidatePath(`/projects/${projectKey}/issues`);
    revalidatePath(`/projects/${projectKey}/releases`);
  } catch {}
}

const LINKED_ISSUE_SELECT = {
  id: true,
  key: true,
  title: true,
  type: true,
  status: true,
  projectId: true,
  project: { select: { key: true, name: true } },
} as const;

// An issue carries only its latest comments and activity; "Show older" pages
// through the rest with getOlderIssueHistory. The counts say how many exist.
const HISTORY_PAGE_SIZE = 50;
const HISTORY_ORDER = [{ createdAt: "desc" as const }, { id: "desc" as const }];
const RECENT_HISTORY_INCLUDE = {
  comments: { include: { author: USER_SELECT }, orderBy: HISTORY_ORDER, take: HISTORY_PAGE_SIZE },
  activityLogs: { include: { user: USER_SELECT }, orderBy: HISTORY_ORDER, take: HISTORY_PAGE_SIZE },
  _count: { select: { comments: true, activityLogs: true } },
} as const;

/** Pull requests and commits shown on an issue: the latest. */
const MAX_DEV_LINKS = 100;

/** What an issue is returned with after creating or moving it, and after editing it. */
const SUMMARY_INCLUDE = {
  assignee: USER_SELECT,
  reporter: USER_SELECT,
  version: true,
  parent: { select: { id: true, key: true, title: true, type: true } },
} as const;
const UPDATED_INCLUDE = {
  ...SUMMARY_INCLUDE,
  children: { include: { assignee: USER_SELECT } },
  ...RECENT_HISTORY_INCLUDE,
} as const;

const LABELS_INCLUDE = {
  labels: { include: { label: true }, orderBy: { label: { name: "asc" } } },
} as const;

/**
 * Epics only, for the parent pickers in the project chrome. Kept separate so
 * the layout does not have to load the project's issues to find them.
 */
export async function getProjectEpics(projectId: string) {
  try {
    await requireProjectAccess(projectId);

    return await prisma.issue.findMany({
      where: { projectId, type: "EPIC" },
      select: {
        id: true,
        key: true,
        title: true,
        type: true,
        status: true,
        priority: true,
        projectId: true,
      },
      orderBy: { createdAt: "desc" },
      take: 200,
    });
  } catch (error) {
    console.error("Failed to fetch project epics:", error);
    return [];
  }
}

/**
 * Find candidate issues in the project that can be linked to an epic (including other epics).
 */
export async function searchProjectIssuesForEpic(projectId: string, epicId: string, query: string) {
  try {
    await requireProjectAccess(projectId);
    const trimmed = query.trim();

    // Prevent circular parenting: an epic cannot link itself, nor any issue/epic
    // that is an ancestor of this epic (which would create a cycle).
    const forbiddenIds = new Set<string>([epicId]);
    let currentParentId: string | null | undefined = epicId;
    while (currentParentId) {
      const issue: { parentId: string | null } | null = await prisma.issue.findUnique({
        where: { id: currentParentId },
        select: { parentId: true },
      });
      if (issue?.parentId) {
        forbiddenIds.add(issue.parentId);
        currentParentId = issue.parentId;
      } else {
        currentParentId = null;
      }
    }

    return await prisma.issue.findMany({
      where: {
        projectId,
        id: { notIn: Array.from(forbiddenIds) },
        OR: [
          { parentId: null },
          { parentId: { not: epicId } },
        ],
        ...(trimmed
          ? {
              AND: [
                {
                  OR: [
                    { key: { contains: trimmed } },
                    { title: { contains: trimmed } },
                  ],
                },
              ],
            }
          : {}),
      },
      select: {
        id: true,
        key: true,
        title: true,
        type: true,
        status: true,
        priority: true,
        storyPoints: true,
        assignee: USER_SELECT,
      },
      orderBy: { createdAt: "desc" },
      take: 10,
    });
  } catch (error) {
    console.error("Failed to search issues for epic:", error);
    return [];
  }
}

/** Cards a board loads. More than this is slow to drag around and impossible to read. */
const BOARD_ISSUE_LIMIT = 500;
/** Rows the backlog loads from open sprints, and again from the backlog itself. */
const BACKLOG_ISSUE_LIMIT = 1000;

const CARD_INCLUDE = {
  project: true,
  assignee: USER_SELECT,
  reporter: USER_SELECT,
  version: true,
  parent: { select: { id: true, key: true, title: true, type: true } },
  ...LABELS_INCLUDE,
} satisfies Prisma.IssueInclude;

/**
 * A board's cards, and how many issues belong on it in all. Past the limit,
 * open work comes first and the longest-finished issues are left out. Null
 * when it couldn't be loaded, so the caller can keep what it has.
 *
 * A Kanban board also leaves out issues that were done longer ago than the
 * project wants to see, unless asked for them; `hiddenDone` says how many.
 */
export async function getBoardIssues(projectId: string, activeSprintId?: string | null, options: { withOldDone?: boolean } = {}) {
  try {
    await requireProjectAccess(projectId);

    const [project, backlogNames, doneNames] = await Promise.all([
      prisma.project.findUniqueOrThrow({ where: { id: projectId }, select: { boardType: true, hideDoneAfterDays: true } }),
      activeSprintId ? [] : getBacklogStatusNames(projectId),
      getDoneStatusNames(projectId),
    ]);
    const onBoard: Prisma.IssueWhereInput = activeSprintId
      ? { projectId, sprintId: activeSprintId }
      : { projectId, sprintId: null, status: { notIn: backlogNames } };

    const days = project.boardType === "KANBAN" && !activeSprintId ? project.hideDoneAfterDays : null;
    const cutoff = days ? new Date(Date.now() - days * 24 * 60 * 60 * 1000) : null;
    // Done, and not moved since: it has been done at least that long.
    const oldDone: Prisma.IssueWhereInput | null = cutoff && {
      status: { in: doneNames },
      createdAt: { lt: cutoff },
      activityLogs: { none: { action: "STATUS_CHANGED", createdAt: { gte: cutoff } } },
    };
    const hiddenDone = oldDone ? await prisma.issue.count({ where: { AND: [onBoard, oldDone] } }) : 0;
    const where: Prisma.IssueWhereInput = oldDone && hiddenDone && !options.withOldDone ? { AND: [onBoard, { NOT: oldDone }] } : onBoard;

    const [total, open] = await Promise.all([
      prisma.issue.count({ where }),
      prisma.issue.findMany({
        where: { AND: [where, { status: { notIn: doneNames } }] },
        include: CARD_INCLUDE,
        orderBy: [{ order: "asc" }, { createdAt: "asc" }],
        take: BOARD_ISSUE_LIMIT,
      }),
    ]);
    const room = BOARD_ISSUE_LIMIT - open.length;
    const done = room
      ? await prisma.issue.findMany({
          where: { AND: [where, { status: { in: doneNames } }] },
          include: CARD_INCLUDE,
          orderBy: { updatedAt: "desc" },
          take: room,
        })
      : [];
    const issues = [...open, ...done].sort(
      (a, b) => a.order - b.order || a.createdAt.getTime() - b.createdAt.getTime()
    );
    return { issues, total, hiddenDone, hideDoneAfterDays: days };
  } catch (error) {
    console.error("Failed to fetch board issues:", error);
    return null;
  }
}

export async function getIssueByKeyOrId(keyOrId: string) {
  try {
    const id = await issueIdForKey(keyOrId);
    const issue = await prisma.issue.findUnique({
      where: { id: id ?? keyOrId },
      include: {
        project: true,
        assignee: USER_SELECT,
        reporter: USER_SELECT,
        version: true,
        sprint: true,
        parent: {
          select: {
            id: true,
            key: true,
            title: true,
            type: true,
          },
        },
        children: {
          include: {
            assignee: USER_SELECT,
          },
          orderBy: { createdAt: "asc" },
        },
        ...RECENT_HISTORY_INCLUDE,
        linksAsSource: {
          include: { target: { select: LINKED_ISSUE_SELECT } },
          orderBy: { createdAt: "asc" },
        },
        linksAsTarget: {
          include: { source: { select: LINKED_ISSUE_SELECT } },
          orderBy: { createdAt: "asc" },
        },
        attachments: {
          include: { uploadedBy: USER_SELECT },
          orderBy: { createdAt: "desc" },
        },
        components: {
          include: { component: { include: { lead: USER_SELECT } } },
          orderBy: { component: { name: "asc" } },
        },
        worklogs: {
          include: { author: USER_SELECT },
          orderBy: { workDate: "desc" },
        },
        devLinks: { orderBy: { happenedAt: "desc" }, take: MAX_DEV_LINKS },
        ...LABELS_INCLUDE,
      },
    });

    if (!issue) return null;
    const { user: reader } = await requireProjectAccess(issue.projectId);

    // Linked issues can live in other projects: leave out the ones this reader
    // couldn't open, and color the rest by their own workflow.
    const readable = new Set(await accessibleProjectIds(reader?.id ?? null));
    const asSource = issue.linksAsSource.filter((l) => readable.has(l.target.projectId));
    const asTarget = issue.linksAsTarget.filter((l) => readable.has(l.source.projectId));
    const [targets, sources] = await Promise.all([
      attachStatusColors(asSource.map((l) => l.target)),
      attachStatusColors(asTarget.map((l) => l.source)),
    ]);
    return {
      ...issue,
      // The repository may well be private, where the project is published for anyone to read.
      devLinks: (await isProjectTeamMember(reader?.id, issue.projectId)) ? issue.devLinks : [],
      linksAsSource: asSource.map((l, i) => ({ ...l, target: targets[i] })),
      linksAsTarget: asTarget.map((l, i) => ({ ...l, source: sources[i] })),
    };
  } catch (error) {
    console.error("Failed to fetch issue by key or id:", error);
    return null;
  }
}

/** The next page of an issue's comments or activity, older than `beforeId`. */
export async function getOlderIssueHistory(
  issueId: string,
  kind: "comments" | "activity",
  beforeId: string
) {
  try {
    const projectId = await projectIdForIssue(issueId);
    await requireProjectAccess(projectId);
    const page = { orderBy: HISTORY_ORDER, cursor: { id: beforeId }, skip: 1, take: HISTORY_PAGE_SIZE };
    if (kind === "comments") {
      return await prisma.comment.findMany({ where: { issueId }, include: { author: USER_SELECT }, ...page });
    }
    return await prisma.activityLog.findMany({ where: { issueId }, include: { user: USER_SELECT }, ...page });
  } catch (error) {
    if (!(error instanceof AuthError)) console.error("Failed to fetch older issue history:", error);
    return [];
  }
}

/** Issues in open sprints plus the backlog, and how many there are in all. Null when it couldn't be loaded. */
export async function getBacklogIssues(projectId: string) {
  try {
    await requireProjectAccess(projectId);

    const backlogNames = await getBacklogStatusNames(projectId);

    // Epics are excluded: epics span multiple sprints and are managed via roadmap/filters.
    const planned: Prisma.IssueWhereInput = {
      projectId,
      sprint: { status: { not: "COMPLETED" } },
      type: { not: "EPIC" },
    };
    const backlog: Prisma.IssueWhereInput = {
      projectId,
      sprintId: null,
      status: { in: backlogNames },
      type: { not: "EPIC" },
    };
    const page = {
      include: CARD_INCLUDE,
      orderBy: [{ order: "asc" }, { createdAt: "asc" }],
      take: BACKLOG_ISSUE_LIMIT,
    } satisfies Prisma.IssueFindManyArgs;
    const [plannedIssues, backlogIssues, total] = await Promise.all([
      prisma.issue.findMany({ where: planned, ...page }),
      prisma.issue.findMany({ where: backlog, ...page }),
      prisma.issue.count({ where: { OR: [planned, backlog] } }),
    ]);

    return { issues: [...plannedIssues, ...backlogIssues], total };
  } catch (error) {
    console.error("Failed to fetch backlog issues:", error);
    return null;
  }
}

export interface PaginatedIssuesParams {
  projectId?: string;
  page?: number;
  pageSize?: number;
  search?: string;
  currentUserId?: string;
  type?: string;
  status?: string;
  priority?: string;
  assigneeId?: string;
  reporterId?: string;
  sprintId?: string;
  versionId?: string;
  label?: string;
  tql?: string;
  sortField?: string;
  sortOrder?: "asc" | "desc";
}

/** The issues a list asks for, among those the caller can see. Null when that's none. */
async function issueQuery(params: PaginatedIssuesParams): Promise<{ where: any; orderBy: any } | { error: string } | null> {
  const user = await getCurrentUser();
  const accessibleIds: string[] = [];

  if (params.projectId && params.projectId !== "ALL") {
    await requireProjectAccess(params.projectId);
    accessibleIds.push(params.projectId);
  } else {
    const ids = await listedProjectIds(user?.id ?? null, params.tql);
    if (ids.length === 0) return null;
    accessibleIds.push(...ids);
  }

  let where: any = {};
  let orderBy: any = {};

  if (params.tql && params.tql.trim()) {
    const compiled = await prepareTql(params.tql, {
      projectIds: accessibleIds,
      userId: user?.id,
      emailMatchProjectIds: Array.from(await teamProjectIds(user?.id)),
    });
    if (!compiled.ok) return { error: compiled.error };
    where = compiled.where;
    if (compiled.orderBy.length > 0) {
      orderBy = compiled.orderBy;
    } else {
      orderBy = { createdAt: "desc" };
    }
  } else {
    where.projectId = params.projectId && params.projectId !== "ALL" ? params.projectId : { in: accessibleIds };

    if (params.type && params.type !== "ALL") {
      where.type = params.type;
    }

    if (params.status && params.status !== "ALL") {
      where.status = params.status;
    }

    if (params.priority && params.priority !== "ALL") {
      where.priority = params.priority;
    }

    if (params.assigneeId && params.assigneeId !== "ALL") {
      if (params.assigneeId === "UNASSIGNED") {
        where.assigneeId = null;
      } else {
        where.assigneeId = params.assigneeId;
      }
    }

    if (params.reporterId && params.reporterId !== "ALL") {
      where.reporterId = params.reporterId;
    }

    if (params.sprintId && params.sprintId !== "ALL") {
      if (params.sprintId === "BACKLOG") {
        where.sprintId = null;
      } else {
        where.sprintId = params.sprintId;
      }
    }

    if (params.versionId && params.versionId !== "ALL") {
      if (params.versionId === "UNASSIGNED") {
        where.versionId = null;
      } else {
        where.versionId = params.versionId;
      }
    }

    if (params.label && params.label !== "ALL") {
      where.labels = { some: { label: { name: params.label } } };
    }

    if (params.search && params.search.trim()) {
      const q = params.search.trim();
      where.OR = [
        { key: { contains: q } },
        { title: { contains: q } },
      ];
    }

    const sortField = params.sortField || "createdAt";
    const sortOrder = params.sortOrder || "desc";
    const allowedSortFields = ["key", "title", "status", "priority", "storyPoints", "dueDate", "createdAt", "updatedAt"];
    if (allowedSortFields.includes(sortField)) {
      orderBy[sortField] = sortOrder;
    } else {
      orderBy.createdAt = "desc";
    }
  }
  return { where, orderBy };
}

/** Every issue a list's search matches, for acting on all of them rather than one page. At most `MAX_BULK_SELECTION`. */
export async function getMatchingIssueIds(params: PaginatedIssuesParams) {
  try {
    const query = await issueQuery(params);
    if (!query) return { success: true as const, issues: [], totalCount: 0 };
    if ("error" in query) return { success: false as const, error: query.error };
    const [issues, totalCount] = await prisma.$transaction([
      prisma.issue.findMany({ where: query.where, select: { id: true, key: true }, orderBy: { createdAt: "desc" }, take: MAX_BULK_SELECTION }),
      prisma.issue.count({ where: query.where }),
    ]);
    return { success: true as const, issues, totalCount };
  } catch (error) {
    return toActionError(error, "The issues couldn't be loaded. Try again.");
  }
}

export async function getPaginatedIssues(params: PaginatedIssuesParams) {
  const empty = { issues: [], totalCount: 0, page: 1, pageSize: 50, totalPages: 0 };

  try {
    const query = await issueQuery(params);
    if (!query) return empty;
    if ("error" in query) return { ...empty, error: query.error };
    const { where, orderBy } = query;

    const page = Math.max(1, params.page || 1);
    const pageSize = Math.min(100, Math.max(10, params.pageSize || 50));
    const skip = (page - 1) * pageSize;

    const include = {
      project: true,
      assignee: USER_SELECT,
      reporter: USER_SELECT,
      version: true,
      sprint: { select: { id: true, name: true, status: true } },
      parent: {
        select: {
          id: true,
          key: true,
          title: true,
          type: true,
        },
      },
      // Comment and activity threads are loaded by the issue view, not
      // eagerly for every row of the table.
      _count: { select: { comments: true } },
      ...LABELS_INCLUDE,
    } satisfies Prisma.IssueInclude;

    // Priority is text; sorting it in the database would be alphabetical.
    const order: Record<string, "asc" | "desc">[] = Array.isArray(orderBy)
      ? orderBy
      : Object.keys(orderBy).length > 0
        ? [orderBy]
        : [];
    const priorityDirection = order[0] && Object.keys(order[0])[0] === "priority" ? order[0].priority : null;

    let issues;
    let totalCount: number;
    if (priorityDirection) {
      const then = order.length > 1 ? order.slice(1) : [{ createdAt: "desc" as const }];
      const groups = await prisma.issue.groupBy({ by: ["priority"], where, _count: { _all: true } });
      const counts = Object.fromEntries(groups.map((g) => [g.priority, g._count._all]));
      totalCount = groups.reduce((sum, g) => sum + g._count._all, 0);
      const slices = priorityPage(counts, priorityDirection, skip, pageSize);
      const parts = await prisma.$transaction(
        slices.map((slice) =>
          prisma.issue.findMany({
            where: { AND: [where, { priority: slice.priority }] },
            include,
            orderBy: then,
            skip: slice.skip,
            take: slice.take,
          })
        )
      );
      issues = parts.flat();
    } else {
      [issues, totalCount] = await prisma.$transaction([
        prisma.issue.findMany({ where, include, orderBy, skip, take: pageSize }),
        prisma.issue.count({ where }),
      ]);
    }

    const totalPages = Math.ceil(totalCount / pageSize);

    return {
      issues,
      totalCount,
      page,
      pageSize,
      totalPages,
    };
  } catch (error) {
    console.error("Failed to fetch paginated issues:", error);
    return { ...empty, error: "The issues couldn't be loaded. Try again." };
  }
}

export async function createIssue(data: {
  title: string;
  description?: string;
  type: IssueType;
  priority?: PriorityLevel;
  status?: IssueStatus;
  projectId: string;
  sprintId?: string | null;
  versionId?: string | null;
  assigneeId?: string | null;
  reporterId?: string | null;
  parentId?: string | null;
  storyPoints?: number | null;
  startDate?: string | null;
  dueDate?: string | null;
  order?: number;
  /** By custom field id. Every required field of the project must be here. */
  customFieldValues?: Record<string, string>;
  /** Copied or imported: its text isn't news, so the people it mentions aren't told. */
  fromElsewhere?: boolean;
}) {
  try {
    const { user } = await requireProjectPermission(data.projectId, "CREATE_ISSUE");

    const problem = issueFieldError({ ...data, title: data.title ?? "" });
    if (problem) return { success: false as const, error: problem };
    const title = data.title.trim();

    const values = data.customFieldValues ?? {};
    const customFields = await prisma.customField.findMany({
      where: { projectId: data.projectId },
      select: { id: true, name: true, required: true },
    });
    if (Object.keys(values).some((id) => !customFields.some((f) => f.id === id))) {
      return { success: false as const, error: "Custom field does not belong to this project" };
    }
    const missing = missingRequiredField(customFields, values);
    if (missing) {
      // The quick one-line forms open the full one when they see `missingField`.
      return {
        success: false as const,
        error: `"${missing.name}" is required in this project.`,
        missingField: missing.name,
      };
    }

    const project = await prisma.project.findUnique({
      where: { id: data.projectId },
      select: { key: true, boardType: true },
    });
    if (!project) throw new Error("Project not found");

    if (data.type === "EPIC" && data.sprintId) {
      return { success: false, error: "Epics cannot be assigned to a sprint" };
    }

    if (project.boardType === "KANBAN" && data.sprintId) {
      return { success: false, error: "Kanban projects do not use sprints" };
    }

    const related = await validateIssueRelations(data.projectId, {
      sprintId: data.sprintId,
      versionId: data.versionId,
      parentId: data.parentId,
      assigneeId: data.assigneeId,
    });
    if (related.error) return { success: false, error: related.error };

    let status = data.status;
    if (status === undefined) {
      if (project.boardType === "KANBAN" || !data.sprintId) {
        status =
          (await getPrimaryBacklogStatusName(data.projectId)) ??
          (await getInitialStatusName(data.projectId));
      } else {
        status = await getInitialStatusName(data.projectId);
      }
    } else {
      const workflowStatuses = await getWorkflowStatuses(data.projectId);
      if (!workflowStatuses.some((s) => s.name === status)) {
        return { success: false, error: `"${status}" is not a status in this project's workflow.` };
      }
    }

    // The reporter is always the caller: it is an audit field, not an input.
    const reporterId = user.id;

    let order = data.order;
    if (order === undefined) {
      if (data.type === "EPIC") {
        order = 0;
      } else if (data.sprintId) {
        const maxSprintOrder = await prisma.issue.aggregate({
          where: {
            projectId: data.projectId,
            sprintId: data.sprintId,
            type: { not: "EPIC" },
          },
          _max: { order: true },
        });
        order = (maxSprintOrder._max.order ?? -1) + 1;
      } else {
        const backlogNames = await getBacklogStatusNames(data.projectId);
        const isBacklog = backlogNames.some(
          (b) => b.toLowerCase() === status.toLowerCase()
        );
        if (isBacklog) {
          const maxBacklogOrder = await prisma.issue.aggregate({
            where: {
              projectId: data.projectId,
              sprintId: null,
              status: { in: backlogNames },
              type: { not: "EPIC" },
            },
            _max: { order: true },
          });
          order = (maxBacklogOrder._max.order ?? -1) + 1;
        } else {
          const maxBoardOrder = await prisma.issue.aggregate({
            where: {
              projectId: data.projectId,
              sprintId: null,
              status,
              type: { not: "EPIC" },
            },
            _max: { order: true },
          });
          order = (maxBoardOrder._max.order ?? -1) + 1;
        }
      }
    }

    const newIssue = await createIssueWithKey(data.projectId, project.key, (key) =>
      prisma.issue.create({
        data: {
          key,
          title,
          description: data.description || "",
          type: data.type,
          priority: data.priority || "MEDIUM",
          status,
          order,
          storyPoints: data.storyPoints ?? null,
          startDate: data.startDate ? new Date(data.startDate) : null,
          dueDate: data.dueDate ? new Date(data.dueDate) : null,
          projectId: data.projectId,
          sprintId: data.sprintId || null,
          versionId: data.versionId || null,
          assigneeId: data.assigneeId || null,
          reporterId,
          parentId: data.parentId || null,
          customFieldValues: {
            create: Object.entries(values)
              .filter(([, value]) => !isBlankFieldValue(value))
              .map(([customFieldId, value]) => ({ customFieldId, value: value.trim(), numberValue: numberValueOf(value) })),
          },
        },
        include: SUMMARY_INCLUDE,
      })
    );

    await prisma.activityLog.create({
      data: {
        issueId: newIssue.id,
        userId: reporterId,
        action: "CREATED",
        field: "issue",
        newValue: newIssue.key,
      },
    });

    await notifyUsers(
      data.projectId,
      [data.assigneeId],
      {
        kind: "assigned",
        title: `You were assigned to ${newIssue.key}`,
        message: newIssue.title,
        link: issueLink(project.key, newIssue.key),
      },
      [reporterId]
    );

    if (!data.fromElsewhere) {
      await notifyMentions({
        issue: { id: newIssue.id, key: newIssue.key, projectId: data.projectId, projectKey: project.key },
        text: data.description,
        actor: { id: reporterId, name: user.name },
        where: "description",
      });
    }

    revalidateProjectRoutes(project.key, data.projectId);

    triggerWebhooks("issue:created", newIssue, data.projectId, {
      actor: { id: user.id, name: user.name, email: user.email, avatarUrl: user.avatarUrl },
      issueId: newIssue.id,
    });
    if (!data.fromElsewhere && (await runRules({ projectId: data.projectId, issueId: newIssue.id, trigger: "CREATED" }))) {
      const changed = await prisma.issue.findUnique({ where: { id: newIssue.id }, include: SUMMARY_INCLUDE });
      if (changed) return { success: true as const, issue: changed };
    }
    return { success: true as const, issue: newIssue };
  } catch (error) {
    return toActionError(error, "Failed to create issue");
  }
}

/**
 * Confirm that every record an issue is being linked to belongs to the same
 * project, and that an assignee is actually a member of it. Without this, ids
 * from another project could be attached by a caller that crafts the request.
 */
async function validateIssueRelations(
  projectId: string,
  links: {
    sprintId?: string | null;
    versionId?: string | null;
    parentId?: string | null;
    assigneeId?: string | null;
  }
): Promise<{ error?: string }> {
  if (links.sprintId) {
    const project = await prisma.project.findUnique({
      where: { id: projectId },
      select: { boardType: true },
    });
    if (project?.boardType === "KANBAN") {
      return { error: "Kanban projects do not use sprints" };
    }
    const sprint = await prisma.sprint.findUnique({
      where: { id: links.sprintId },
      select: { projectId: true, status: true },
    });
    if (!sprint || sprint.projectId !== projectId) {
      return { error: "Sprint not found in this project" };
    }
    if (sprint.status === "COMPLETED") {
      return { error: "Cannot add items to finished sprints" };
    }
  }

  if (links.versionId) {
    const version = await prisma.version.findUnique({
      where: { id: links.versionId },
      select: { projectId: true, name: true, status: true },
    });
    if (!version || version.projectId !== projectId) {
      return { error: "Release version not found in this project" };
    }
    const closed = closedVersionError(version);
    if (closed) return { error: closed };
  }

  if (links.parentId) {
    const parent = await prisma.issue.findUnique({
      where: { id: links.parentId },
      select: { projectId: true },
    });
    if (!parent || parent.projectId !== projectId) {
      return { error: "Parent issue not found in this project" };
    }
  }

  if (links.assigneeId) {
    const [membership, project, person] = await Promise.all([
      prisma.projectMember.findUnique({
        where: { projectId_userId: { projectId, userId: links.assigneeId } },
        select: { userId: true },
      }),
      prisma.project.findUnique({ where: { id: projectId }, select: { leadId: true } }),
      prisma.user.findUnique({ where: { id: links.assigneeId }, select: { deactivatedAt: true } }),
    ]);
    if (!membership && project?.leadId !== links.assigneeId) {
      return { error: "Assignee is not a member of this project" };
    }
    if (person?.deactivatedAt) return { error: "That person's account is deactivated, so they can't be given work" };
  }

  return {};
}

/** Why an issue can't have this parent, or null when it can. */
async function parentCycleError(issueId: string, parentId: string): Promise<string | null> {
  if (parentId === issueId) return "An issue cannot be its own parent";
  let ancestorId: string | null = parentId;
  while (ancestorId) {
    if (ancestorId === issueId) return "Cannot set a child or descendant as parent (circular hierarchy)";
    const ancestor: { parentId: string | null } | null = await prisma.issue.findUnique({
      where: { id: ancestorId },
      select: { parentId: true },
    });
    ancestorId = ancestor?.parentId ?? null;
  }
  return null;
}

/** The fields logFieldChanges compares, without the rest of the row. */
function trackedFields(issue: {
  title: string;
  description: string | null;
  type: string;
  storyPoints: number | null;
  startDate: Date | null;
  dueDate: Date | null;
  sprintId: string | null;
  versionId: string | null;
  parentId: string | null;
}) {
  const { title, description, type, storyPoints, startDate, dueDate, sprintId, versionId, parentId } = issue;
  return { title, description, type, storyPoints, startDate, dueDate, sprintId, versionId, parentId };
}

interface AssignmentState {
  priority: string;
  assigneeId: string | null;
  assignee: { id: string; name: string } | null;
}

/**
 * Record a new assignee or priority and tell the new assignee. Used by every
 * path that can change them: an issue's own fields, and a card dragged to
 * another lane.
 */
async function recordAssignmentChanges(
  before: AssignmentState & { id: string; key: string; title: string; projectId: string; project: { key: string } },
  after: AssignmentState,
  actorId: string
) {
  if (after.priority !== before.priority) {
    await prisma.activityLog.create({
      data: {
        issueId: before.id,
        userId: actorId,
        via: actingRule()?.name,
        action: "PRIORITY_CHANGED",
        field: "priority",
        oldValue: before.priority,
        newValue: after.priority,
      },
    });
  }

  if (after.assigneeId !== before.assigneeId) {
    await prisma.activityLog.create({
      data: {
        issueId: before.id,
        userId: actorId,
        via: actingRule()?.name,
        action: "ASSIGNMENT_CHANGED",
        field: "assignee",
        oldValue: before.assigneeId || "Unassigned",
        newValue: after.assigneeId || "Unassigned",
      },
    });

    await notifyUsers(
      before.projectId,
      [after.assigneeId],
      {
        kind: "assigned",
        title: `You were assigned to ${before.key}`,
        message: before.title,
        link: issueLink(before.project.key, before.key),
      },
      [actorId]
    );
  }
}

/** The same changes, as webhook changelog entries. */
function assignmentChangelog(before: AssignmentState, after: AssignmentState): WebhookChangelogItem[] {
  const changelog: WebhookChangelogItem[] = [];
  if (after.priority !== before.priority) {
    changelog.push({
      field: "priority",
      fieldId: "priority",
      from: before.priority,
      fromString: before.priority,
      to: after.priority,
      toString: after.priority,
    });
  }
  if (after.assigneeId !== before.assigneeId) {
    changelog.push({
      field: "assignee",
      fieldId: "assignee",
      from: before.assignee?.id || null,
      fromString: before.assignee?.name || "Unassigned",
      to: after.assignee?.id || null,
      toString: after.assignee?.name || "Unassigned",
    });
  }
  return changelog;
}

/** Send the webhook events for those changes; `issue:updated` is the caller's. */
function triggerAssignmentWebhooks(
  before: AssignmentState & { projectId: string },
  after: AssignmentState & { id: string },
  options: { actor: WebhookActor; changelog: WebhookChangelogItem[] }
) {
  if (after.assigneeId !== before.assigneeId) {
    triggerWebhooks(
      "issue:assigned",
      { issue: after, previousAssignee: before.assignee, newAssignee: after.assignee },
      before.projectId,
      { ...options, issueId: after.id }
    );
  }
  if (after.priority !== before.priority) {
    triggerWebhooks(
      "issue:priority_changed",
      { issue: after, fromPriority: before.priority, toPriority: after.priority },
      before.projectId,
      { ...options, issueId: after.id }
    );
  }
}

export async function updateIssue(
  id: string,
  data: {
    title?: string;
    description?: string | null;
    status?: IssueStatus;
    priority?: PriorityLevel;
    type?: IssueType;
    storyPoints?: number | null;
    originalEstimateSeconds?: number | null;
    remainingEstimateSeconds?: number | null;
    startDate?: string | Date | null;
    dueDate?: string | Date | null;
    assigneeId?: string | null;
    sprintId?: string | null;
    versionId?: string | null;
    parentId?: string | null;
    /** Ignored: the actor is taken from the session. */
    updatedByUserId?: string;
    /**
     * The text this edit started from. If it has changed since, the edit is
     * refused instead of overwriting what someone else wrote.
     */
    expected?: { title?: string; description?: string | null };
  }
) {
  try {
    const projectId = await projectIdForIssue(id);
    const { user } = await requireProjectPermission(projectId, "EDIT_ISSUE");

    const problem = issueFieldError(data);
    if (problem) return { success: false as const, error: problem };

    const existing = await prisma.issue.findUnique({
      where: { id },
      include: { project: true, assignee: USER_SELECT },
    });

    if (!existing) throw new Error("Issue not found");

    for (const field of ["title", "description"] as const) {
      const expected = data.expected?.[field];
      if (expected === undefined || data[field] === undefined) continue;
      const now = existing[field] ?? "";
      if (now === (expected ?? "") || now === (data[field] ?? "")) continue;
      const last = await prisma.activityLog.findFirst({
        where: { issueId: id, field, action: `${field.toUpperCase()}_CHANGED` },
        orderBy: { createdAt: "desc" },
        select: { user: { select: { id: true, name: true } } },
      });
      const who = !last ? "Someone" : last.user.id === user.id ? "You" : last.user.name;
      return {
        success: false as const,
        error: `${who} changed the ${field} while you were editing it.`,
        conflict: { field, current: now },
      };
    }

    if (data.status !== undefined && data.status !== existing.status) {
      const allowed = await isTransitionAllowed(projectId, existing.status, data.status);
      if (!allowed) {
        return {
          success: false,
          error: `This project's workflow doesn't allow moving from "${existing.status}" to "${data.status}".`,
        };
      }
    }

    const willBeEpic = (data.type ?? existing.type) === "EPIC";
    if (willBeEpic && data.sprintId) {
      return { success: false, error: "Epics cannot be assigned to a sprint" };
    }

    if (existing.project.boardType === "KANBAN" && data.sprintId) {
      return { success: false, error: "Kanban projects do not use sprints" };
    }

    const related = await validateIssueRelations(projectId, {
      sprintId: data.sprintId !== existing.sprintId ? data.sprintId : null,
      versionId: data.versionId !== existing.versionId ? data.versionId : null,
      parentId: data.parentId !== existing.parentId ? data.parentId : null,
      assigneeId: data.assigneeId !== existing.assigneeId ? data.assigneeId : null,
    });
    if (related.error) return { success: false, error: related.error };

    if (data.parentId) {
      const cycle = await parentCycleError(id, data.parentId);
      if (cycle) return { success: false, error: cycle };
    }

    const actorId = user.id;

    // Setting an original estimate for the first time also seeds the
    // remaining estimate, so the time-tracking bar has something to show
    // before any work is logged. A later edit to either field is otherwise
    // independent -- Jira doesn't resync one from the other either.
    const shouldInitRemaining =
      data.originalEstimateSeconds !== undefined &&
      data.originalEstimateSeconds !== null &&
      existing.remainingEstimateSeconds === null &&
      data.remainingEstimateSeconds === undefined;

    const updated = await prisma.issue.update({
      where: { id },
      data: {
        ...(data.title !== undefined && { title: data.title.trim() }),
        ...(data.description !== undefined && { description: data.description }),
        ...(data.status !== undefined && { status: data.status }),
        ...(data.priority !== undefined && { priority: data.priority }),
        ...(data.type !== undefined && { type: data.type }),
        ...(data.storyPoints !== undefined && { storyPoints: data.storyPoints }),
        ...(data.originalEstimateSeconds !== undefined && {
          originalEstimateSeconds: data.originalEstimateSeconds,
        }),
        ...(data.remainingEstimateSeconds !== undefined && {
          remainingEstimateSeconds: data.remainingEstimateSeconds,
        }),
        ...(shouldInitRemaining && { remainingEstimateSeconds: data.originalEstimateSeconds }),
        ...(data.startDate !== undefined && { startDate: data.startDate ? new Date(data.startDate) : null }),
        ...(data.dueDate !== undefined && { dueDate: data.dueDate ? new Date(data.dueDate) : null }),
        ...(data.assigneeId !== undefined && { assigneeId: data.assigneeId }),
        ...(willBeEpic
          ? (existing.sprintId ? { sprintId: null } : {})
          : (data.sprintId !== undefined && { sprintId: data.sprintId })),
        ...(data.versionId !== undefined && { versionId: data.versionId }),
        ...(data.parentId !== undefined && { parentId: data.parentId }),
      },
      include: UPDATED_INCLUDE,
    });

    // Record activity logs for the changes that actually happened.
    {
      if (data.status && data.status !== existing.status) {
        await prisma.activityLog.create({
          data: {
            issueId: id,
            userId: actorId,
            via: actingRule()?.name,
            action: "STATUS_CHANGED",
            field: "status",
            oldValue: existing.status,
            newValue: data.status,
          },
        });

        await notifyStatusChange({
          issue: existing,
          projectKey: existing.project.key,
          from: existing.status,
          to: data.status,
          actorId,
        });
      }

      await recordAssignmentChanges(existing, updated, actorId);
      await logFieldChanges([{ issueId: id, before: existing, after: trackedFields(updated) }], actorId);

      // People newly mentioned in the description hear about it.
      if (data.description !== undefined && data.description !== existing.description && data.description) {
        await notifyMentions({
          issue: { id, key: existing.key, projectId, projectKey: existing.project.key },
          text: data.description,
          previousText: existing.description,
          actor: { id: actorId, name: user.name },
          where: "description",
        });
      }
    }

    revalidateProjectRoutes(existing.project.key, existing.projectId);

    const actor: WebhookActor = {
      id: user.id,
      name: user.name,
      email: user.email,
      avatarUrl: user.avatarUrl,
    };

    const changelog: WebhookChangelogItem[] = [];

    if (data.status !== undefined && data.status !== existing.status) {
      changelog.push({
        field: "status",
        fieldId: "status",
        from: existing.status,
        fromString: existing.status,
        to: updated.status,
        toString: updated.status,
      });
    }

    changelog.push(...assignmentChangelog(existing, updated));

    if (data.title !== undefined && data.title !== existing.title) {
      changelog.push({
        field: "title",
        fieldId: "title",
        from: existing.title,
        fromString: existing.title,
        to: updated.title,
        toString: updated.title,
      });
    }

    if (data.type !== undefined && data.type !== existing.type) {
      changelog.push({
        field: "type",
        fieldId: "type",
        from: existing.type,
        fromString: existing.type,
        to: updated.type,
        toString: updated.type,
      });
    }

    if (data.storyPoints !== undefined && data.storyPoints !== existing.storyPoints) {
      changelog.push({
        field: "storyPoints",
        fieldId: "storyPoints",
        from: existing.storyPoints !== null ? String(existing.storyPoints) : null,
        fromString: existing.storyPoints !== null ? String(existing.storyPoints) : null,
        to: updated.storyPoints !== null ? String(updated.storyPoints) : null,
        toString: updated.storyPoints !== null ? String(updated.storyPoints) : null,
      });
    }

    if (data.status !== undefined && data.status !== existing.status) {
      triggerWebhooks(
        "issue:transitioned",
        { issue: updated, fromStatus: existing.status, toStatus: updated.status },
        existing.projectId,
        { actor, changelog, issueId: updated.id }
      );
    }

    triggerAssignmentWebhooks(existing, updated, { actor, changelog });

    triggerWebhooks(
      "issue:updated",
      { issue: updated, changes: data },
      existing.projectId,
      { actor, changelog, issueId: updated.id }
    );
    if (updated.status !== existing.status && (await runRules({ projectId, issueId: id, trigger: "STATUS", value: updated.status }))) {
      const changed = await prisma.issue.findUnique({ where: { id }, include: UPDATED_INCLUDE });
      if (changed) return { success: true as const, issue: changed };
    }
    return { success: true as const, issue: updated };
  } catch (error) {
    return toActionError(error, "Failed to update issue");
  }
}

/** Guards against a caller submitting an unreasonable reordering payload. */
const MAX_REORDER_BATCH = BACKLOG_ISSUE_LIMIT;

export async function updateIssueStatusAndOrder(
  issueId: string,
  newStatus: IssueStatus,
  newOrder: number,
  /** Ignored: the actor is taken from the session. */
  userId?: string,
  extraData?: {
    assigneeId?: string | null;
    parentId?: string | null;
    priority?: PriorityLevel;
    sprintId?: string | null;
  },
  /**
   * Every issue in the destination column, in the order the board now shows
   * them. Supplying it persists the whole column; without it only the moved
   * issue's position is stored, which leaves its neighbours on stale values and
   * lets the board rearrange itself on the next load.
   */
  orderedIssueIds?: string[]
) {
  try {
    const projectId = await projectIdForIssue(issueId);
    const { user } = await requireProjectPermission(projectId, "MOVE_ISSUE");
    const actorId = user.id;

    const existing = await prisma.issue.findUnique({
      where: { id: issueId },
      include: { project: true, assignee: USER_SELECT },
    });

    if (!existing) throw new Error("Issue not found");

    if (extraData) {
      const problem = issueFieldError({ priority: extraData.priority });
      if (problem) return { success: false as const, error: problem };

      // Dropping a card in another lane edits the field the lanes group by,
      // which takes the same permission as editing it on the issue.
      const editsFields = (["assigneeId", "parentId", "priority"] as const).some(
        (field) => extraData[field] !== undefined && extraData[field] !== existing[field]
      );
      if (editsFields) await requireProjectPermission(projectId, "EDIT_ISSUE");

      const related = await validateIssueRelations(projectId, {
        parentId: extraData.parentId !== existing.parentId ? extraData.parentId : null,
        assigneeId:
          extraData.assigneeId !== existing.assigneeId ? extraData.assigneeId : null,
        sprintId:
          extraData.sprintId !== undefined && extraData.sprintId !== existing.sprintId
            ? extraData.sprintId
            : null,
      });
      if (related.error) return { success: false, error: related.error };

      if (extraData.parentId) {
        const cycle = await parentCycleError(issueId, extraData.parentId);
        if (cycle) return { success: false, error: cycle };
      }
    }

    const statusChanged = existing.status !== newStatus;

    if (statusChanged) {
      const allowed = await isTransitionAllowed(projectId, existing.status, newStatus);
      if (!allowed) {
        return {
          success: false,
          error: `This project's workflow doesn't allow moving from "${existing.status}" to "${newStatus}".`,
        };
      }
    }

    // Reordering is confined to the project being edited, whatever ids the
    // caller supplies.
    const siblingIds = (orderedIssueIds ?? [])
      .filter((id) => id !== issueId)
      .slice(0, MAX_REORDER_BATCH);

    const validSiblingIds = siblingIds.length
      ? (
          await prisma.issue.findMany({
            where: { id: { in: siblingIds }, projectId },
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

    const updatePayload: Record<string, any> = {
      status: newStatus,
      order: resolvedOrder,
    };

    if (extraData) {
      if (extraData.assigneeId !== undefined) {
        updatePayload.assigneeId = extraData.assigneeId;
      }
      if (extraData.parentId !== undefined) {
        updatePayload.parentId = extraData.parentId;
      }
      if (extraData.priority !== undefined) {
        updatePayload.priority = extraData.priority;
      }
      if (extraData.sprintId !== undefined) {
        if (existing.type !== "EPIC" || extraData.sprintId === null) {
          updatePayload.sprintId = extraData.sprintId;
        }
      }
    }

    // The moved issue and its new neighbours are written together: a partial
    // write would leave the column in an order nobody asked for.
    const [updated] = await prisma.$transaction([
      prisma.issue.update({
        where: { id: issueId },
        data: updatePayload,
        include: { project: true, ...SUMMARY_INCLUDE },
      }),
      ...siblingWrites.map(({ id, order }) =>
        prisma.issue.update({ where: { id }, data: { order } })
      ),
    ]);

    if (statusChanged) {
      await prisma.activityLog.create({
        data: {
          issueId,
          userId: actorId,
          action: "STATUS_CHANGED",
          field: "status",
          oldValue: existing.status,
          newValue: newStatus,
        },
      });

      await notifyStatusChange({
        issue: existing,
        projectKey: existing.project.key,
        from: existing.status,
        to: newStatus,
        actorId,
      });
    }

    await recordAssignmentChanges(existing, updated, actorId);
    await logFieldChanges([{ issueId, before: existing, after: trackedFields(updated) }], actorId);

    revalidateProjectRoutes(existing.project.key, existing.projectId);

    const actor: WebhookActor = {
      id: user.id,
      name: user.name,
      email: user.email,
      avatarUrl: user.avatarUrl,
    };
    const changelog: WebhookChangelogItem[] = [];

    if (statusChanged) {
      changelog.push({
        field: "status",
        fieldId: "status",
        from: existing.status,
        fromString: existing.status,
        to: newStatus,
        toString: newStatus,
      });
    }
    changelog.push(...assignmentChangelog(existing, updated));

    if (statusChanged) {
      triggerWebhooks(
        "issue:transitioned",
        { issue: updated, fromStatus: existing.status, toStatus: newStatus },
        existing.projectId,
        { actor, changelog, issueId: updated.id }
      );
    }

    triggerAssignmentWebhooks(existing, updated, { actor, changelog });

    triggerWebhooks(
      "issue:updated",
      { issueId, key: existing.key, status: newStatus, order: newOrder },
      existing.projectId,
      { actor, changelog, issueId: updated.id }
    );
    if (statusChanged && (await runRules({ projectId, issueId, trigger: "STATUS", value: newStatus }))) {
      const changed = await prisma.issue.findUnique({ where: { id: issueId }, include: { project: true, ...SUMMARY_INCLUDE } });
      if (changed) return { success: true as const, issue: changed };
    }
    return { success: true as const, issue: updated };
  } catch (error) {
    return toActionError(error, "Failed to update issue position");
  }
}

export async function deleteIssue(id: string) {
  try {
    const projectId = await projectIdForIssue(id);
    const auth = await requireProjectPermission(projectId, "DELETE_ISSUE");
    const { user } = auth;

    const issue = await prisma.issue.findUnique({
      where: { id },
      include: { project: true },
    });
    if (!issue) throw new Error("Issue not found");

    // An issue belongs to its reporter; project administrators can delete any issue.
    if (issue.reporterId !== user.id && !(await canModerateProject(auth))) {
      return {
        success: false as const,
        error: "Only project administrators or the issue's reporter can delete this issue.",
      };
    }

    await prisma.issue.delete({ where: { id } });
    // Attachment rows cascade with the issue; their files on disk don't.
    await deleteIssueAttachmentDir(id);

    revalidateProjectRoutes(issue.project.key, issue.projectId);

    triggerWebhooks(
      "issue:deleted",
      { id: issue.id, key: issue.key, title: issue.title },
      issue.projectId,
      {
        actor: { id: user.id, name: user.name, email: user.email, avatarUrl: user.avatarUrl },
        issueId: issue.id,
      }
    );
    return { success: true as const };
  } catch (error) {
    return toActionError(error, "Failed to delete issue");
  }
}
