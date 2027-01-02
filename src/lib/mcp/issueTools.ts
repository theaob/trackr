import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import prisma from "@/lib/db";
import type { SessionUser } from "@/lib/auth/publicUser";
import { requireProjectPermission } from "@/lib/auth/guards";
import { addComment, updateComment } from "@/lib/actions/comments";
import { addIssueComponent, removeIssueComponent } from "@/lib/actions/components";
import { setIssueCustomFieldValue } from "@/lib/actions/customFields";
import { createIssueLink, deleteIssueLink } from "@/lib/actions/issueLinks";
import { copyIssues, moveIssues } from "@/lib/actions/issueTransfer";
import { createIssue, updateIssue } from "@/lib/actions/issues";
import { addIssueLabel, removeIssueLabel } from "@/lib/actions/labels";
import { getWatchState, toggleWatch } from "@/lib/actions/watchers";
import { logWork } from "@/lib/actions/worklogs";
import { calendarDateKey, todayKey } from "@/lib/calendarDate";
import { formatDuration, parseDuration } from "@/lib/duration";
import { IssueLinkType, describeIssueLink } from "@/lib/issueLinks";
import { issueHref } from "@/lib/issueUrls";
import { isValidLabelName } from "@/lib/labels";
import { groupNotifications } from "@/lib/notify";
import { getBacklogStatusNames, getInitialStatusName } from "@/lib/workflow";
import {
  CustomFieldInput,
  Person,
  ToolError,
  componentsNamed,
  customFieldValuesByName,
  findIssue,
  findProject,
  matchPerson,
  projectPeople,
} from "./lookup";
import {
  CHANGES,
  MAX_BATCH,
  PRIORITIES,
  TYPES,
  date,
  duration,
  guarded,
  issueKey,
  messageOf,
  points,
  projectKey,
  reply,
  resolved,
  sprintNamed,
  statusNamed,
  title,
  unwrap,
  versionNamed,
} from "./shared";

const labelName = z.string().trim().max(100).refine(isValidLabelName, "Labels can't be empty or contain spaces.");
const labelNames = z.array(labelName).min(1).max(20).describe("New ones are made as needed. No spaces.");
const componentNames = z.array(z.string().min(1)).min(1).max(20).describe("Component names, from get_project");
const customFieldValue = z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]);

/** What can be changed on one issue or on several at once. */
const SHARED_CHANGES = {
  type: z.enum(TYPES).optional(),
  priority: z.enum(PRIORITIES).optional(),
  status: z.string().min(1).optional(),
  sprint: z.string().min(1).nullable().optional().describe('An open sprint\'s name or id, or "active"; null takes it out'),
  version: z.string().min(1).nullable().optional().describe("An unreleased version's name or id"),
  parent: issueKey.nullable().optional(),
  start_date: date.nullable().optional(),
  due_date: date.nullable().optional(),
  add_labels: labelNames.optional(),
  remove_labels: z.array(z.string().min(1)).min(1).max(20).optional(),
  add_components: componentNames.optional(),
  remove_components: componentNames.optional(),
};

interface IssueChanges {
  title?: string;
  description?: string | null;
  type?: (typeof TYPES)[number];
  priority?: (typeof PRIORITIES)[number];
  status?: string;
  sprint?: string | null;
  version?: string | null;
  parent?: string | null;
  story_points?: number | null;
  start_date?: string | null;
  due_date?: string | null;
  estimate?: string | null;
  remaining_estimate?: string | null;
  add_labels?: string[];
  remove_labels?: string[];
  add_components?: string[];
  remove_components?: string[];
  custom_fields?: Record<string, CustomFieldInput | null>;
}

const LINK_NAMES = ["blocks", "is_blocked_by", "relates_to", "duplicates", "is_duplicated_by"] as const;
type LinkName = (typeof LINK_NAMES)[number];
const LINKS: Record<LinkName, { type: IssueLinkType; inward: boolean }> = {
  blocks: { type: "BLOCKS", inward: false },
  is_blocked_by: { type: "BLOCKS", inward: true },
  relates_to: { type: "RELATES_TO", inward: false },
  duplicates: { type: "DUPLICATES", inward: false },
  is_duplicated_by: { type: "DUPLICATES", inward: true },
};

function requireSomeChange(changes: IssueChanges) {
  if (Object.values(changes).every((v) => v === undefined)) throw new ToolError("Nothing to change was given.");
}

/** Do the same to each issue, in turn: each is several writes, and SQLite takes one writer. */
async function oneByOne<R>(issues: string[], work: (key: string) => Promise<R>) {
  const keys = Array.from(new Set(issues.map((k) => k.trim().toUpperCase())));
  const results: (R | { key: string; error: string })[] = [];
  let failed = 0;
  for (const key of keys) {
    try {
      results.push(await work(key));
    } catch (error) {
      failed += 1;
      results.push({ key, error: messageOf(error) });
    }
  }
  return { done: keys.length - failed, failed, results };
}

/** The same, telling each person once about everything it changed for them. */
const allAtOnce: typeof oneByOne = (issues, work) => groupNotifications(() => oneByOne(issues, work));

const seconds = (value: string | null | undefined) => (value ? parseDuration(value) : (value as null | undefined));
const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Change one issue. Everything named is looked up first, so a typo changes nothing. */
async function changeIssue(user: SessionUser, key: string, changes: IssueChanges) {
  requireSomeChange(changes);
  const issue = await findIssue(user, key);
  const { id, projectId } = issue;
  await requireProjectPermission(projectId, "EDIT_ISSUE");

  const sprintId = await resolved(changes.sprint, (v) => sprintNamed(projectId, v));
  let status = changes.status && (await statusNamed(projectId, changes.status));
  // As in the issue view: joining a sprint takes an issue out of the backlog.
  if (sprintId && !status && (await getBacklogStatusNames(projectId)).includes(issue.status)) {
    status = await getInitialStatusName(projectId);
  }
  const fields = {
    title: changes.title,
    description: changes.description,
    type: changes.type,
    priority: changes.priority,
    status,
    sprintId,
    versionId: await resolved(changes.version, (v) => versionNamed(projectId, v)),
    parentId: await resolved(changes.parent, async (v) => (await findIssue(user, v)).id),
    storyPoints: changes.story_points,
    startDate: changes.start_date,
    dueDate: changes.due_date,
    originalEstimateSeconds: seconds(changes.estimate),
    remainingEstimateSeconds: seconds(changes.remaining_estimate),
  };
  const addComponents = await componentsNamed(projectId, changes.add_components ?? []);
  const removeComponents = await componentsNamed(projectId, changes.remove_components ?? []);
  const customFields = await customFieldValuesByName(projectId, changes.custom_fields ?? {});
  const labels = changes.add_labels || changes.remove_labels ? await prisma.label.findMany({ where: { projectId } }) : [];

  if (Object.values(fields).some((v) => v !== undefined)) unwrap(await updateIssue(id, fields));
  for (const name of changes.add_labels ?? []) {
    // "Backend" means the label already called "backend", not a second one.
    const existing = labels.find((l) => l.name === name) ?? labels.find((l) => sameName(l.name, name));
    unwrap(await addIssueLabel(id, existing?.name ?? name));
  }
  for (const label of labels.filter((l) => changes.remove_labels?.some((name) => sameName(l.name, name)))) {
    unwrap(await removeIssueLabel(id, label.id));
  }
  for (const component of addComponents) unwrap(await addIssueComponent(id, component.id));
  for (const component of removeComponents) unwrap(await removeIssueComponent(id, component.id));
  for (const [fieldId, value] of Object.entries(customFields)) unwrap(await setIssueCustomFieldValue(id, fieldId, value));

  const now = await findIssue(user, issue.key);
  return {
    key: now.key,
    title: now.title,
    status: now.status,
    priority: now.priority,
    assignee: now.assignee?.name ?? null,
    updated: Object.keys(changes).filter((k) => changes[k as keyof IssueChanges] !== undefined),
  };
}

export function registerIssueWrites(server: McpServer, user: SessionUser) {
  server.registerTool(
    "assign_issues",
    {
      title: "Assign issues",
      description: `Assign up to ${MAX_BATCH} issues to one person, or unassign them. The person is notified. Each issue succeeds or fails on its own; read the results.`,
      inputSchema: {
        issues: z.array(issueKey).min(1).max(MAX_BATCH).describe("Issue keys"),
        assignee: z
          .string()
          .min(1)
          .nullable()
          .describe('A name, email or user id from get_project, or "me". null unassigns.'),
      },
      annotations: { ...CHANGES, idempotentHint: true },
    },
    guarded(async ({ issues, assignee }: { issues: string[]; assignee: string | null }) => {
      const peopleByProject = new Map<string, Person[]>();
      const { done, failed, results } = await allAtOnce(issues, async (key) => {
        const issue = await findIssue(user, key);
        await requireProjectPermission(issue.projectId, "EDIT_ISSUE");
        let person: Person | null = null;
        if (assignee !== null) {
          const people = peopleByProject.get(issue.projectId) ?? (await projectPeople(issue.projectId));
          peopleByProject.set(issue.projectId, people);
          person = matchPerson(people, assignee, user);
        }
        const changed = issue.assigneeId !== (person?.id ?? null);
        if (changed) unwrap(await updateIssue(issue.id, { assigneeId: person?.id ?? null }));
        return {
          key: issue.key,
          title: issue.title,
          assignee: person?.name ?? null,
          previousAssignee: issue.assignee?.name ?? null,
          changed,
        };
      });
      return reply({ assigned: done, failed, results }, done === 0);
    })
  );

  server.registerTool(
    "create_issue",
    {
      title: "Create an issue",
      description: "Create an issue, optionally assigned to someone. You are its reporter.",
      inputSchema: {
        project: projectKey,
        title,
        description: z.string().max(100_000).optional().describe("Markdown. Follow the project's template for the type, if get_project shows one"),
        type: z.enum(TYPES).optional().describe("Default TASK"),
        priority: z.enum(PRIORITIES).optional().describe("Default MEDIUM"),
        status: z.string().min(1).optional().describe("Default: the backlog, or the first active status in a sprint"),
        assignee: z.string().min(1).optional().describe('A name, email or user id, or "me"'),
        sprint: z.string().min(1).optional().describe('An open sprint\'s name or id, or "active"'),
        version: z.string().min(1).optional().describe("An unreleased version's name or id"),
        parent: issueKey.optional().describe("Key of the parent issue or epic"),
        story_points: points.optional(),
        start_date: date.optional(),
        due_date: date.optional(),
        estimate: duration.optional(),
        labels: labelNames.optional(),
        components: componentNames.optional(),
        custom_fields: z
          .record(z.string(), customFieldValue)
          .optional()
          .describe("By field name, from get_project. Required ones must be given. Dates as YYYY-MM-DD; a list for MULTI_SELECT."),
      },
      annotations: { ...CHANGES, idempotentHint: false },
    },
    guarded(
      async (args: {
        project: string;
        title: string;
        description?: string;
        type?: (typeof TYPES)[number];
        priority?: (typeof PRIORITIES)[number];
        status?: string;
        assignee?: string;
        sprint?: string;
        version?: string;
        parent?: string;
        story_points?: number;
        start_date?: string;
        due_date?: string;
        estimate?: string;
        labels?: string[];
        components?: string[];
        custom_fields?: Record<string, CustomFieldInput>;
      }) => {
        const project = await findProject(user, args.project);
        await requireProjectPermission(project.id, "CREATE_ISSUE");
        const extras = { estimate: args.estimate, add_labels: args.labels, add_components: args.components };
        const hasExtras = Object.values(extras).some((v) => v !== undefined);
        // These are set on the issue once it exists, so make sure they can be.
        if (hasExtras) await requireProjectPermission(project.id, "EDIT_ISSUE");
        if (args.components) await componentsNamed(project.id, args.components);
        const { issue } = unwrap(
          await createIssue({
            projectId: project.id,
            title: args.title,
            description: args.description,
            type: args.type ?? "TASK",
            priority: args.priority,
            status: args.status && (await statusNamed(project.id, args.status)),
            assigneeId: args.assignee && matchPerson(await projectPeople(project.id), args.assignee, user).id,
            sprintId: args.sprint && (await sprintNamed(project.id, args.sprint)),
            versionId: args.version && (await versionNamed(project.id, args.version)),
            parentId: args.parent && (await findIssue(user, args.parent)).id,
            storyPoints: args.story_points,
            startDate: args.start_date,
            dueDate: args.due_date,
            customFieldValues: await customFieldValuesByName(project.id, args.custom_fields ?? {}),
          })
        );
        if (hasExtras) await changeIssue(user, issue.key, extras);
        return reply({
          key: issue.key,
          title: issue.title,
          status: issue.status,
          assignee: issue.assignee?.name ?? null,
          path: issueHref(project.key, issue.key),
        });
      }
    )
  );

  server.registerTool(
    "update_issue",
    {
      title: "Update an issue",
      description:
        "Change an issue's fields. Leave out what shouldn't change; null clears a field. A status change must be one the workflow allows (get_issue's canMoveTo). Use assign_issues to change the assignee, and update_issues to make the same change to several.",
      inputSchema: {
        issue: issueKey,
        title: title.optional(),
        description: z.string().max(100_000).nullable().optional().describe("Markdown. Replaces the whole description."),
        ...SHARED_CHANGES,
        story_points: points.nullable().optional(),
        estimate: duration.nullable().optional().describe('The original estimate, such as "2d" or "1h 30m"'),
        remaining_estimate: duration.nullable().optional(),
        custom_fields: z
          .record(z.string(), customFieldValue.nullable())
          .optional()
          .describe("By field name. Only the ones given change; null clears one. Dates as YYYY-MM-DD; a list for MULTI_SELECT."),
      },
      // Overwrites what was there, unlike the other tools.
      annotations: { ...CHANGES, destructiveHint: true, idempotentHint: true },
    },
    guarded(async ({ issue, ...changes }: { issue: string } & IssueChanges) => reply(await changeIssue(user, issue, changes)))
  );

  server.registerTool(
    "update_issues",
    {
      title: "Update several issues",
      description: `Make the same change to up to ${MAX_BATCH} issues: move them into a sprint or version, change their status or priority, label them. Each issue succeeds or fails on its own; read the results.`,
      inputSchema: { issues: z.array(issueKey).min(1).max(MAX_BATCH).describe("Issue keys"), ...SHARED_CHANGES },
      annotations: { ...CHANGES, destructiveHint: true, idempotentHint: true },
    },
    guarded(async ({ issues, ...changes }: { issues: string[] } & IssueChanges) => {
      requireSomeChange(changes);
      const { done, failed, results } = await allAtOnce(issues, (key) => changeIssue(user, key, changes));
      return reply({ updated: done, failed, results }, done === 0);
    })
  );

  server.registerTool(
    "add_comment",
    {
      title: "Comment on an issue",
      description:
        "Add a comment, in Markdown. The assignee, reporter and watchers are notified, and so is anyone mentioned as @[Full Name].",
      inputSchema: { issue: issueKey, text: z.string().trim().min(1).max(50_000) },
      annotations: { ...CHANGES, idempotentHint: false },
    },
    guarded(async ({ issue: key, text }: { issue: string; text: string }) => {
      const issue = await findIssue(user, key);
      const { comment } = unwrap(await addComment(issue.id, user.id, text));
      return reply({ issue: issue.key, comment: { id: comment.id, text: comment.content } });
    })
  );

  server.registerTool(
    "edit_comment",
    {
      title: "Edit a comment",
      description: "Replace the text of one of your own comments. get_issue and get_issue_history give comment ids.",
      inputSchema: { comment: z.string().min(1).describe("The comment's id"), text: z.string().trim().min(1).max(50_000) },
      annotations: { ...CHANGES, destructiveHint: true, idempotentHint: true },
    },
    guarded(async ({ comment: id, text }: { comment: string; text: string }) => {
      // Project admins can edit anyone's comment by hand, but not through here.
      const own = await prisma.comment.findFirst({
        where: { id, authorId: user.id },
        select: { issue: { select: { key: true } } },
      });
      if (!own) throw new ToolError("None of your comments has that id.");
      const { comment } = unwrap(await updateComment(id, text));
      return reply({ issue: own.issue.key, comment: { id: comment.id, text: comment.content } });
    })
  );

  const transferInput = {
    issues: z.array(issueKey).min(1).max(MAX_BATCH).describe("Issue keys"),
    status: z.string().min(1).optional().describe("A status of that project for all of them"),
    include_children: z.boolean().optional().describe("Take the issues beneath them along too"),
    custom_fields: z
      .record(z.string(), customFieldValue)
      .optional()
      .describe("That project's fields, by name, for issues that have nothing for them. Needed when one is required."),
  };
  interface TransferInput {
    issues: string[];
    to_project: string;
    status?: string;
    include_children?: boolean;
    custom_fields?: Record<string, CustomFieldInput>;
  }
  const transfer = async (kind: "copy" | "move", { issues, to_project, status, include_children, custom_fields }: TransferInput, extra: { withAttachments?: boolean } = {}) => {
    const project = await findProject(user, to_project);
    const ids: string[] = [];
    for (const key of issues) ids.push((await findIssue(user, key)).id);
    const options = {
      withChildren: include_children ?? false,
      status: status && (await statusNamed(project.id, status)),
      values: await customFieldValuesByName(project.id, custom_fields ?? {}),
      ...extra,
    };
    const res = unwrap(await (kind === "copy" ? copyIssues : moveIssues)(ids, project.id, options));
    return reply(
      {
        [kind === "copy" ? "copied" : "moved"]: res.done.map((d) => ({ from: d.from, key: d.key })),
        failed: res.failed.map(({ key, error }) => ({ key, error })),
      },
      res.done.length === 0
    );
  };

  server.registerTool(
    "copy_issues",
    {
      title: "Copy issues",
      description: `Copy up to ${MAX_BATCH} issues into the same project or another. A copy has the original's text, fields, labels and files, not its comments, history, links or logged time. What the project has no field, component or member for is left out.`,
      inputSchema: { ...transferInput, to_project: projectKey, attachments: z.boolean().optional().describe("Copy files too. Default true.") },
      annotations: CHANGES,
    },
    guarded(async ({ attachments, ...input }: TransferInput & { attachments?: boolean }) => transfer("copy", input, { withAttachments: attachments ?? true }))
  );

  server.registerTool(
    "move_issues",
    {
      title: "Move issues to another project",
      description: `Move up to ${MAX_BATCH} issues to another project. Each gets a new key, and the old one still leads to it. Comments, files and history go along; its sprint, and any component, version, field or assignee that project doesn't have, are left behind, so check with the person first. Needs the right to delete the issue where it is.`,
      inputSchema: { ...transferInput, to_project: projectKey },
      annotations: { ...CHANGES, destructiveHint: true },
    },
    guarded(async (input: TransferInput) => transfer("move", input))
  );

  server.registerTool(
    "link_issues",
    {
      title: "Link two issues",
      description: 'Link one issue to another, read as a sentence: issue "APOLLO-1", type "blocks", other "APOLLO-2".',
      inputSchema: { issue: issueKey, type: z.enum(LINK_NAMES), other: issueKey },
      annotations: { ...CHANGES, idempotentHint: false },
    },
    guarded(async (args: { issue: string; type: LinkName; other: string }) => {
      const [issue, other] = [await findIssue(user, args.issue), await findIssue(user, args.other)];
      const { type, inward } = LINKS[args.type];
      const [source, target] = inward ? [other, issue] : [issue, other];
      unwrap(await createIssueLink({ issueId: source.id, targetIssueId: target.id, type }));
      return reply({ issue: issue.key, link: describeIssueLink(type, inward ? "inward" : "outward"), other: other.key });
    })
  );

  server.registerTool(
    "unlink_issues",
    {
      title: "Unlink two issues",
      description: "Remove the link between two issues. The issues themselves stay.",
      inputSchema: {
        issue: issueKey,
        other: issueKey,
        type: z.enum(LINK_NAMES).optional().describe("Needed if they have more than one link"),
      },
      annotations: { ...CHANGES, destructiveHint: true, idempotentHint: false },
    },
    guarded(async (args: { issue: string; other: string; type?: LinkName }) => {
      const [issue, other] = [await findIssue(user, args.issue), await findIssue(user, args.other)];
      const between = await prisma.issueLink.findMany({
        where: {
          OR: [
            { sourceId: issue.id, targetId: other.id },
            { sourceId: other.id, targetId: issue.id },
          ],
        },
        orderBy: { createdAt: "asc" },
      });
      const sentence = (l: (typeof between)[number]) =>
        describeIssueLink(l.type, l.sourceId === issue.id ? "outward" : "inward");
      const wanted = args.type && LINKS[args.type];
      const matches = wanted
        ? between.filter((l) => sentence(l) === describeIssueLink(wanted.type, wanted.inward ? "inward" : "outward"))
        : between;
      if (matches.length === 0) throw new ToolError(`${issue.key} and ${other.key} don't have that link.`);
      if (matches.length > 1) {
        throw new ToolError(`They have more than one link, so give a type: ${matches.map((l) => sentence(l).replace(/ /g, "_")).join(", ")}.`);
      }
      unwrap(await deleteIssueLink(matches[0].id));
      return reply({ issue: issue.key, removed: sentence(matches[0]), other: other.key });
    })
  );

  server.registerTool(
    "log_work",
    {
      title: "Log work",
      description: "Record time you spent on an issue. It comes off the remaining estimate, if there is one.",
      inputSchema: {
        issue: issueKey,
        time: duration,
        description: z.string().max(5000).optional(),
        date: date.optional().describe("The day it was done, YYYY-MM-DD. Default: today"),
      },
      annotations: { ...CHANGES, idempotentHint: false },
    },
    guarded(async (args: { issue: string; time: string; description?: string; date?: string }) => {
      const issue = await findIssue(user, args.issue);
      const { worklog, remainingEstimateSeconds } = unwrap(
        await logWork(issue.id, {
          timeSpentSeconds: parseDuration(args.time)!,
          description: args.description,
          workDate: args.date ?? todayKey(),
        })
      );
      return reply({
        issue: issue.key,
        logged: formatDuration(worklog.timeSpentSeconds),
        date: calendarDateKey(worklog.workDate),
        remainingEstimate: remainingEstimateSeconds === null ? null : formatDuration(remainingEstimateSeconds),
      });
    })
  );

  server.registerTool(
    "watch_issue",
    {
      title: "Watch an issue",
      description: "Start or stop watching an issue. You're notified of what happens on the ones you watch.",
      inputSchema: { issue: issueKey, watch: z.boolean() },
      annotations: { ...CHANGES, idempotentHint: true },
    },
    guarded(async (args: { issue: string; watch: boolean }) => {
      const issue = await findIssue(user, args.issue);
      if ((await getWatchState(issue.id)).watching !== args.watch) unwrap(await toggleWatch(issue.id));
      return reply({ issue: issue.key, watching: args.watch });
    })
  );
}
