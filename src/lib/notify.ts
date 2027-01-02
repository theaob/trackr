import { AsyncLocalStorage } from "async_hooks";
import { issueHref, projectKeyOfIssue } from "@/lib/issueUrls";
import prisma from "@/lib/db";
import { createNotifications, type NotificationKind } from "@/lib/emailNotifications";
import { actingRule } from "@/lib/auth/actingUser";
import { prettifyStatusName } from "@/lib/workflowDisplay";

/**
 * Every in-app notification about an issue goes through here, so the rule
 * about who may receive one lives in one place: only people who can still
 * see the project. Someone removed from a project, or a visitor who watched
 * an issue while the project was published, stops hearing about it.
 */

export interface NotificationContent {
  /** Which of someone's email settings covers it. */
  kind: NotificationKind;
  title: string;
  message: string;
  link: string;
  /** The title when it's one of several, for groupNotifications; otherwise its kind decides. */
  groupTitle?: (count: number) => string;
}

type MaybeId = string | null | undefined;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Notifications are never deleted by anyone, so trim as new ones arrive: read
 * ones after 90 days, and anything after a year.
 */
async function pruneNotifications(userIds: string[]) {
  const now = Date.now();
  try {
    await prisma.notification.deleteMany({
      where: {
        userId: { in: userIds },
        OR: [
          { read: true, createdAt: { lt: new Date(now - 90 * DAY_MS) } },
          { createdAt: { lt: new Date(now - 365 * DAY_MS) } },
        ],
      },
    });
  } catch (error) {
    console.error("Failed to prune notifications:", error);
  }
}

interface HeldNotification extends NotificationContent {
  userId: string;
}
const holding = new AsyncLocalStorage<HeldNotification[]>();

/**
 * Run a change to many issues so that each person hears about it once, rather
 * than once an issue: "You were assigned to 12 issues".
 */
export async function groupNotifications<T>(work: () => Promise<T>): Promise<T> {
  if (holding.getStore()) return work();
  const held: HeldNotification[] = [];
  try {
    return await holding.run(held, work);
  } finally {
    await sendHeld(held).catch((error) => console.error("Failed to send grouped notifications:", error));
  }
}

const GROUPED_TITLES: Partial<Record<NotificationKind, (count: number) => string>> = {
  assigned: (count) => `You were assigned to ${count} issues`,
  status: (count) => `${count} issues changed status`,
};
const KEYS_NAMED = 5;

async function sendHeld(held: HeldNotification[]) {
  const keyOf = (n: HeldNotification) => decodeURIComponent(n.link.slice(n.link.lastIndexOf("/") + 1));
  const groups = new Map<string, HeldNotification[]>();
  for (const n of held) {
    const group = `${n.userId} ${n.kind} ${projectKeyOfIssue(keyOf(n))} ${n.groupTitle?.(0) ?? ""}`;
    groups.set(group, [...(groups.get(group) ?? []), n]);
  }
  for (const group of groups.values()) {
    const { kind, userId, groupTitle } = group[0];
    const keys = [...new Set(group.map(keyOf))];
    const title = groupTitle ?? GROUPED_TITLES[kind];
    if (keys.length === 1 || !title) {
      await createNotifications(kind, group.map(({ title, message, link }) => ({ userId, title, message, link })));
      continue;
    }
    const others = keys.length - KEYS_NAMED;
    await createNotifications(kind, [
      {
        userId,
        title: title(keys.length),
        message: keys.slice(0, KEYS_NAMED).join(", ") + (others > 0 ? ` and ${others} more` : ""),
        link: `/projects/${encodeURIComponent(projectKeyOfIssue(keys[0]))}/issues?tql=${encodeURIComponent(`key in (${keys.join(", ")})`)}`,
      },
    ]);
  }
  await pruneNotifications([...new Set(held.map((n) => n.userId))]);
}

/** Of these users, the ones who can currently see the project. */
async function withProjectAccess(projectId: string, userIds: string[]): Promise<string[]> {
  if (userIds.length === 0) return [];
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { leadId: true, allowAnonymousViewers: true },
  });
  if (!project) return [];
  const active = new Set(
    (await prisma.user.findMany({ where: { id: { in: userIds }, deactivatedAt: null }, select: { id: true } })).map((u) => u.id)
  );
  // A published project is readable by anyone, members or not.
  if (project.allowAnonymousViewers) return userIds.filter((id) => active.has(id));

  const members = await prisma.projectMember.findMany({
    where: { projectId, userId: { in: userIds } },
    select: { userId: true },
  });
  const allowed = new Set(members.map((m) => m.userId));
  if (project.leadId) allowed.add(project.leadId);
  return userIds.filter((id) => active.has(id) && allowed.has(id));
}

/**
 * Notify each of these users once, skipping `exclude` (usually whoever made
 * the change) and anyone who can no longer see the project.
 */
export async function notifyUsers(
  projectId: string,
  recipients: MaybeId[],
  content: NotificationContent,
  exclude: MaybeId[] = []
): Promise<string[]> {
  // A rule acts as its owner, who didn't make the change: it's news to them, but not to whoever set it off.
  const rule = actingRule();
  const skip = new Set((rule ? [rule.causedById] : exclude).filter((id): id is string => !!id));
  const candidates = Array.from(
    new Set(recipients.filter((id): id is string => !!id && !skip.has(id)))
  );
  const userIds = await withProjectAccess(projectId, candidates);
  const held = holding.getStore();
  if (held) {
    held.push(...userIds.map((userId) => ({ userId, ...content })));
  } else if (userIds.length > 0) {
    const { kind, title, message, link } = content;
    await createNotifications(kind, userIds.map((userId) => ({ userId, title, message, link })));
    await pruneNotifications(userIds);
  }
  return userIds;
}

/** Notify an issue's watchers, except `exclude`. */
export async function notifyWatchers(
  issueId: string,
  exclude: MaybeId[],
  content: NotificationContent
) {
  const issue = await prisma.issue.findUnique({
    where: { id: issueId },
    select: { projectId: true, watchers: { select: { userId: true } } },
  });
  if (!issue) return;
  await notifyUsers(
    issue.projectId,
    issue.watchers.map((w) => w.userId),
    content,
    exclude
  );
}

export function issueLink(projectKey: string, issueKey: string): string {
  return issueHref(projectKey, issueKey);
}

/**
 * Tell an issue's assignee and watchers that its status changed. Every path
 * that changes a status calls this: the issue's own status field, a board
 * drag, moving between backlog and sprint, and completing or deleting a sprint.
 */
export async function notifyStatusChange(params: {
  issue: { id: string; key: string; projectId: string; assigneeId: string | null };
  projectKey: string;
  from: string;
  to: string;
  actorId: string | null;
}) {
  const { issue, projectKey, from, to, actorId } = params;
  const issueWithWatchers = await prisma.issue.findUnique({
    where: { id: issue.id },
    select: { watchers: { select: { userId: true } } },
  });
  await notifyUsers(
    issue.projectId,
    [issue.assigneeId, ...(issueWithWatchers?.watchers.map((w) => w.userId) ?? [])],
    {
      kind: "status",
      title: `${issue.key} moved to ${prettifyStatusName(to)}`,
      message: `Status changed from ${prettifyStatusName(from)} to ${prettifyStatusName(to)}`,
      link: issueLink(projectKey, issue.key),
    },
    [actorId]
  );
}
