import crypto from "crypto";
import prisma from "@/lib/db";
import { runRules } from "@/lib/automation";
import { issueIdForKey } from "@/lib/issueKeys";
import { publishChange } from "@/lib/live";

/**
 * Linking GitHub's pull requests and commits to the issues they mention.
 *
 * GitHub sends them to a project's own address, signed with a secret that
 * project's administrator gave it. They're linked only to issues named by that
 * project's keys, so one project's connection can't reach into another.
 */

export type PullRequestState = "DRAFT" | "OPEN" | "MERGED" | "CLOSED";

/** Whether GitHub signed this body with the secret, from its X-Hub-Signature-256 header. */
export function signatureMatches(secret: string, body: Buffer, header: string | null): boolean {
  const expected = Buffer.from(`sha256=${crypto.createHmac("sha256", secret).update(body).digest("hex")}`);
  const given = Buffer.from(header ?? "");
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

/** The project's issue keys in a text, in capitals. Branch names often have them in small letters. */
export function issueKeysIn(text: string, projectKey: string): string[] {
  // Keys are letters and digits only, so they need no escaping.
  const pattern = new RegExp(`(?<![A-Za-z0-9])${projectKey}-\\d+(?![A-Za-z0-9])`, "gi");
  return [...new Set((text.match(pattern) ?? []).map((key) => key.toUpperCase()))];
}

const MAX_COMMITS = 500;
const MAX_KEYS = 20;

const text = (value: unknown) => (typeof value === "string" ? value : "");
const isWebAddress = (url: string) => /^https?:\/\//i.test(url);
const dateOf = (value: unknown) => {
  const date = new Date(text(value));
  return Number.isNaN(date.getTime()) ? new Date() : date;
};

interface Connection {
  id: string;
  projectId: string;
  project: { key: string };
}

async function issuesNamedIn(content: string, { project }: Connection): Promise<string[]> {
  const ids = await Promise.all(issueKeysIn(content, project.key).slice(0, MAX_KEYS).map(issueIdForKey));
  return [...new Set(ids.filter((id): id is string => !!id))];
}

/** Take in one event. Events of other kinds are fine, and do nothing. */
export async function receiveGithubEvent(connection: Connection, event: string, payload: any): Promise<void> {
  const repo = text(payload?.repository?.full_name);
  await prisma.githubConnection.update({
    where: { id: connection.id },
    data: { lastEventAt: new Date(), ...(repo && { lastRepo: repo }) },
  });
  if (event === "pull_request" && payload?.pull_request) await linkPullRequest(connection, repo, text(payload.action), payload.pull_request);
  if (event === "push" && Array.isArray(payload?.commits)) await linkCommits(connection, repo, payload.commits.slice(0, MAX_COMMITS));
}

async function linkPullRequest(connection: Connection, repo: string, action: string, pr: any) {
  const url = text(pr.html_url);
  if (!isWebAddress(url)) return;
  const state: PullRequestState = pr.merged || pr.merged_at ? "MERGED" : pr.state === "closed" ? "CLOSED" : pr.draft ? "DRAFT" : "OPEN";
  const happenedAt = dateOf(pr.updated_at);
  const data = { repo, ref: String(pr.number ?? ""), title: text(pr.title).slice(0, 500), state, author: text(pr.user?.login) || null, happenedAt };
  const issueIds = await issuesNamedIn([pr.title, pr.head?.ref, pr.body].map(text).join("\n"), connection);

  // Its text may have been edited, and no longer mention what it did.
  const dropped = await prisma.devLink.deleteMany({
    where: { kind: "PULL_REQUEST", url, issueId: { notIn: issueIds }, issue: { projectId: connection.projectId } },
  });
  for (const issueId of issueIds) {
    const before = await prisma.devLink.findUnique({ where: { issueId_url: { issueId, url } } });
    // GitHub doesn't promise to send events in order.
    if (before && before.happenedAt > happenedAt) continue;
    await prisma.devLink.upsert({
      where: { issueId_url: { issueId, url } },
      create: { issueId, kind: "PULL_REQUEST", url, ...data },
      update: data,
    });

    const opened = state === "OPEN" && before?.state !== "OPEN" && before?.state !== "MERGED";
    // Only as it happens: editing one merged long ago isn't news.
    const merged = state === "MERGED" && before?.state !== "MERGED" && action === "closed";
    if (!opened && !merged) continue;
    const issue = await prisma.issue.findUnique({ where: { id: issueId }, select: { projectId: true } });
    // One that has since moved to another project follows that project's rules, and its own connection.
    if (issue?.projectId !== connection.projectId) continue;
    await runRules({ projectId: connection.projectId, issueId, trigger: merged ? "PR_MERGED" : "PR_OPENED" });
  }
  await publishIssues(issueIds, dropped.count > 0 ? connection.projectId : null);
}

async function linkCommits(connection: Connection, repo: string, commits: any[]) {
  const linked = new Set<string>();
  for (const commit of commits) {
    const url = text(commit?.url);
    const message = text(commit?.message);
    if (!isWebAddress(url)) continue;
    for (const issueId of await issuesNamedIn(message, connection)) {
      await prisma.devLink.upsert({
        where: { issueId_url: { issueId, url } },
        create: {
          issueId,
          kind: "COMMIT",
          url,
          repo,
          ref: text(commit.id),
          title: message.split("\n")[0].trim().slice(0, 500),
          author: text(commit.author?.username) || text(commit.author?.name) || null,
          happenedAt: dateOf(commit.timestamp),
        },
        // The same commit arrives again when its branch is merged.
        update: {},
      });
      linked.add(issueId);
    }
  }
  await publishIssues([...linked], null);
}

/** Refresh the pages showing these issues. */
async function publishIssues(issueIds: string[], alsoProjectId: string | null) {
  const issues = await prisma.issue.findMany({ where: { id: { in: issueIds } }, select: { projectId: true }, distinct: ["projectId"] });
  const projectIds = new Set([...issues.map((i) => i.projectId), ...(alsoProjectId ? [alsoProjectId] : [])]);
  for (const projectId of projectIds) publishChange(projectId);
}
