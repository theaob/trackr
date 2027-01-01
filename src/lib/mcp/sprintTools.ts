import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import prisma from "@/lib/db";
import type { SessionUser } from "@/lib/auth/publicUser";
import { requireProjectPermission } from "@/lib/auth/guards";
import { getEpicProgressReport, getProjectDistribution, getProjectVelocity, getSprintReport } from "@/lib/actions/reports";
import { completeSprint, createSprint, getSprintOptions, startSprint, updateSprint } from "@/lib/actions/sprints";
import { calendarDateKey, todayKey } from "@/lib/calendarDate";
import { getDoneStatusNames } from "@/lib/workflow";
import { ProjectRef, ToolError, findProject, matchNamed } from "./lookup";
import { CHANGES, MAX_LISTED, READ_ONLY, date, guarded, projectKey, reply, sprintNamed, unwrap } from "./shared";

const sprintName = z.string().trim().min(1).max(100);
const goal = z.string().max(1000);

interface SprintDates {
  startDate: Date | null;
  endDate: Date | null;
}

/** Unlike other dates, a sprint's are local times: from the start of one day to the end of another. */
const startOf = (day: string) => new Date(`${day}T00:00:00`);
const endOf = (day: string) => new Date(`${day}T23:59:59`);
const dayOf = (at: Date | null) => at && todayKey(at);

function sprintSummary(sprint: SprintDates & { id: string; name: string; status: string; goal: string | null }) {
  return {
    id: sprint.id,
    name: sprint.name,
    status: sprint.status,
    goal: sprint.goal,
    startDate: dayOf(sprint.startDate),
    endDate: dayOf(sprint.endDate),
  };
}

const sprintPath = (project: ProjectRef, page: "board" | "backlog") =>
  `/projects/${encodeURIComponent(project.key)}/${page}`;

function requireSprints(project: ProjectRef) {
  if (project.boardType === "KANBAN") throw new ToolError(`${project.key} is a Kanban project, which doesn't use sprints.`);
}

/** Refuses an open sprint's name, which would leave "Sprint 4" meaning two things. */
async function requireFreeSprintName(projectId: string, name: string, exceptId?: string) {
  const taken = (await getSprintOptions(projectId)).find(
    (s) => s.id !== exceptId && s.name.trim().toLowerCase() === name.trim().toLowerCase()
  );
  if (taken) throw new ToolError(`There's already an open sprint called "${taken.name}".`);
}

async function anySprintNamed(projectId: string, value: string) {
  if (value.trim().toLowerCase() === "active") return sprintNamed(projectId, value);
  const sprints = await prisma.sprint.findMany({ where: { projectId }, select: { id: true, name: true } });
  return matchNamed(sprints, value, "sprint").id;
}

export function registerSprintReads(server: McpServer, user: SessionUser) {
  server.registerTool(
    "get_sprint",
    {
      title: "Get a sprint",
      description:
        "How a sprint is going, or how it went: its goal, dates, progress, daily burndown, and its finished and unfinished issues.",
      inputSchema: {
        project: projectKey,
        sprint: z.string().min(1).optional().describe("A sprint's name or id, completed ones included. Default: the active one"),
      },
      annotations: READ_ONLY,
    },
    guarded(async (args: { project: string; sprint?: string }) => {
      const project = await findProject(user, args.project);
      requireSprints(project);
      const id = await anySprintNamed(project.id, args.sprint ?? "active");
      const [report, kept, left, doneNames] = await Promise.all([
        getSprintReport(id),
        prisma.issue.findMany({ where: { sprintId: id }, select: SPRINT_ISSUE, orderBy: { order: "asc" } }),
        prisma.sprintUnfinishedIssue.findMany({ where: { sprintId: id }, select: { issue: { select: SPRINT_ISSUE } } }),
        getDoneStatusNames(project.id),
      ]);
      if (!report) throw new ToolError("That sprint couldn't be loaded.");

      // What a completed sprint left unfinished has moved on since, so it's on record instead.
      const completed = report.sprint.status === "COMPLETED";
      const leftIds = new Set(left.map((l) => l.issue.id));
      const finished = kept.filter((i) => (completed ? !leftIds.has(i.id) : doneNames.includes(i.status)));
      const unfinished = completed ? left.map((l) => l.issue) : kept.filter((i) => !doneNames.includes(i.status));
      const listed = (issues: typeof kept) =>
        issues.slice(0, MAX_LISTED).map(({ id: _id, assignee, ...i }) => ({ ...i, assignee: assignee?.name ?? null }));

      return reply({
        ...sprintSummary(report.sprint),
        measuredIn: report.isIssueCount ? "issues" : "story points",
        total: report.totalPoints,
        completed: report.completedPoints,
        totalIssues: report.totalIssues,
        completedIssues: report.completedIssues,
        ...(!report.unfinishedKnown && {
          note: "Completed before Tamam 0.45.0, which didn't record unfinished issues: the totals count only finished ones.",
        }),
        burndown: report.burndown
          .filter((d) => d.remaining !== null)
          .map((d) => ({ date: todayKey(d.date), remaining: d.remaining, ideal: Math.round(d.ideal * 10) / 10 })),
        unfinishedIssues: listed(unfinished),
        finishedIssues: listed(finished),
      });
    })
  );

  server.registerTool(
    "get_report",
    {
      title: "Get a project report",
      description:
        "velocity: what the last 8 sprints took on and finished. epics: how far along each epic is. breakdown: issues by status, priority, type and assignee, for the project or one sprint.",
      inputSchema: {
        project: projectKey,
        report: z.enum(["velocity", "epics", "breakdown"]),
        sprint: z.string().min(1).optional().describe('breakdown only: a sprint\'s name or id, or "active"'),
      },
      annotations: READ_ONLY,
    },
    guarded(async (args: { project: string; report: "velocity" | "epics" | "breakdown"; sprint?: string }) => {
      const project = await findProject(user, args.project);
      if (args.sprint && args.report !== "breakdown") throw new ToolError("Only the breakdown report takes a sprint.");

      if (args.report === "velocity") {
        requireSprints(project);
        const sprints = await getProjectVelocity(project.id);
        return reply({
          sprints: sprints.map((s) => ({
            name: s.name,
            status: s.status,
            endDate: dayOf(s.endDate),
            committedPoints: s.committedPoints,
            completedPoints: s.completedPoints,
            committedIssues: s.committedIssues,
            completedIssues: s.completedIssues,
            // False: "committed" is only what it finished.
            unfinishedKnown: s.unfinishedKnown,
          })),
        });
      }
      if (args.report === "epics") {
        const epics = await getEpicProgressReport(project.id);
        return reply({
          total: epics.length,
          epics: epics.slice(0, MAX_LISTED).map((e) => ({
            key: e.key,
            title: e.title,
            status: e.status,
            priority: e.priority,
            dueDate: calendarDateKey(e.dueDate) || null,
            percentDone: e.completionPct,
            issues: { total: e.totalIssues, done: e.completedIssues, inProgress: e.inProgressIssues, todo: e.todoIssues },
            points: { total: e.totalPoints, done: e.completedPoints, inProgress: e.inProgressPoints, todo: e.todoPoints },
          })),
        });
      }
      const found = await getProjectDistribution(project.id, args.sprint && (await anySprintNamed(project.id, args.sprint)));
      if (!found) throw new ToolError("That report couldn't be loaded.");
      const counts = (rows: { name: string; count: number; points: number }[]) =>
        rows.map(({ name, count, points }) => ({ name, issues: count, points }));
      return reply({
        totalIssues: found.totalIssues,
        totalPoints: found.totalPoints,
        byStatus: counts(found.byStatus),
        byPriority: counts(found.byPriority),
        byType: counts(found.byType),
        byAssignee: found.byAssignee.map((a) => ({
          name: a.name,
          issues: a.count,
          points: a.points,
          completedIssues: a.completedCount,
          completedPoints: a.completedPoints,
        })),
      });
    })
  );
}

const SPRINT_ISSUE = {
  id: true,
  key: true,
  title: true,
  type: true,
  status: true,
  storyPoints: true,
  assignee: { select: { name: true } },
} as const;

export function registerSprintWrites(server: McpServer, user: SessionUser) {
  /** The project, once it's known that this person may manage its sprints. */
  const managed = async (key: string) => {
    const project = await findProject(user, key);
    await requireProjectPermission(project.id, "MANAGE_SPRINTS");
    requireSprints(project);
    return project;
  };

  server.registerTool(
    "create_sprint",
    {
      title: "Create a sprint",
      description: "Plan a sprint. It's empty and not started: put issues in it with update_issues, then use start_sprint.",
      inputSchema: {
        project: projectKey,
        name: sprintName,
        goal: goal.optional(),
        start_date: date.optional(),
        end_date: date.optional().describe("Its last day, YYYY-MM-DD"),
      },
      annotations: { ...CHANGES, idempotentHint: false },
    },
    guarded(async (args: { project: string; name: string; goal?: string; start_date?: string; end_date?: string }) => {
      const project = await managed(args.project);
      await requireFreeSprintName(project.id, args.name);
      if (args.start_date && args.end_date && args.end_date <= args.start_date) {
        throw new ToolError("The end date must come after the start date.");
      }
      let { sprint } = unwrap(await createSprint(project.id, args.name, args.goal?.trim()));
      if (args.start_date || args.end_date) {
        ({ sprint } = unwrap(
          await updateSprint(sprint.id, {
            startDate: args.start_date ? startOf(args.start_date) : undefined,
            endDate: args.end_date ? endOf(args.end_date) : undefined,
          })
        ));
      }
      return reply({ ...sprintSummary(sprint), path: sprintPath(project, "backlog") });
    })
  );

  server.registerTool(
    "update_sprint",
    {
      title: "Update a sprint",
      description: "Rename an open sprint, or change its goal or dates. Leave out what shouldn't change; null clears a field.",
      inputSchema: {
        project: projectKey,
        sprint: z.string().min(1).describe('An open sprint\'s name or id, or "active"'),
        name: sprintName.optional(),
        goal: goal.nullable().optional(),
        start_date: date.nullable().optional(),
        end_date: date.nullable().optional().describe("Its last day, YYYY-MM-DD"),
      },
      annotations: { ...CHANGES, destructiveHint: true, idempotentHint: true },
    },
    guarded(
      async (args: {
        project: string;
        sprint: string;
        name?: string;
        goal?: string | null;
        start_date?: string | null;
        end_date?: string | null;
      }) => {
        const { project: key, sprint: which, ...fields } = args;
        if (Object.values(fields).every((v) => v === undefined)) throw new ToolError("Nothing to change was given.");
        const project = await managed(key);
        const id = await sprintNamed(project.id, which);
        if (args.name) await requireFreeSprintName(project.id, args.name, id);
        const { sprint } = unwrap(
          await updateSprint(id, {
            name: args.name,
            goal: args.goal,
            startDate: args.start_date ? startOf(args.start_date) : (args.start_date as null | undefined),
            endDate: args.end_date ? endOf(args.end_date) : (args.end_date as null | undefined),
          })
        );
        return reply({ ...sprintSummary(sprint), path: sprintPath(project, "backlog") });
      }
    )
  );

  server.registerTool(
    "start_sprint",
    {
      title: "Start a sprint",
      description: "Start a planned sprint. A project has one active sprint at a time.",
      inputSchema: {
        project: projectKey,
        sprint: z.string().min(1).describe("The planned sprint's name or id"),
        start_date: date.optional().describe("YYYY-MM-DD. Default: the planned date, or today"),
        end_date: date.optional().describe("Its last day, YYYY-MM-DD. Needed unless one is planned"),
        goal: goal.optional(),
      },
      annotations: { ...CHANGES, idempotentHint: false },
    },
    guarded(async (args: { project: string; sprint: string; start_date?: string; end_date?: string; goal?: string }) => {
      const project = await managed(args.project);
      const id = await sprintNamed(project.id, args.sprint);
      const planned = await prisma.sprint.findUniqueOrThrow({ where: { id }, include: { _count: { select: { issues: true } } } });
      if (planned.status === "ACTIVE") throw new ToolError(`${planned.name} has already started.`);
      const endDate = args.end_date ? endOf(args.end_date) : planned.endDate;
      if (!endDate) throw new ToolError("This sprint has no end date yet. Give end_date.");
      const startDate = args.start_date ? startOf(args.start_date) : (planned.startDate ?? startOf(todayKey()));
      const { sprint } = unwrap(await startSprint(id, { startDate, endDate, goal: args.goal?.trim() }));
      return reply({ ...sprintSummary(sprint), issues: planned._count.issues, path: sprintPath(project, "board") });
    })
  );

  server.registerTool(
    "complete_sprint",
    {
      title: "Complete a sprint",
      description:
        "Complete the active sprint. This can't be undone. If it has unfinished issues, say where they go with move_unfinished_to; without it, nothing is completed and they are listed, so you can ask.",
      inputSchema: {
        project: projectKey,
        move_unfinished_to: z.string().min(1).optional().describe('"backlog", or a planned sprint\'s name or id'),
      },
      annotations: { ...CHANGES, destructiveHint: true, idempotentHint: false },
    },
    guarded(async (args: { project: string; move_unfinished_to?: string }) => {
      const project = await managed(args.project);
      const id = await sprintNamed(project.id, "active");
      const to = args.move_unfinished_to?.trim();
      const target = !to || to.toLowerCase() === "backlog" ? null : await sprintNamed(project.id, to);
      if (target === id) throw new ToolError("Unfinished issues can't move to the sprint being completed.");

      const unfinished = await prisma.issue.findMany({
        where: { sprintId: id, status: { notIn: await getDoneStatusNames(project.id) } },
        select: { key: true, title: true, status: true },
        orderBy: { order: "asc" },
      });
      if (unfinished.length > 0 && !to) {
        return reply(
          {
            error: `Not completed: ${unfinished.length} unfinished. Give move_unfinished_to: "backlog" or a planned sprint.`,
            unfinished: unfinished.slice(0, MAX_LISTED),
          },
          true
        );
      }
      unwrap(await completeSprint(id, target));
      const sprint = await prisma.sprint.findUniqueOrThrow({ where: { id } });
      return reply({
        ...sprintSummary(sprint),
        movedIssues: unfinished.map((i) => i.key),
        path: `/projects/${encodeURIComponent(project.key)}/reports`,
      });
    })
  );
}
