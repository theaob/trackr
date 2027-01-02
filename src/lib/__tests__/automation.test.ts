import crypto from "crypto";
import { execFileSync } from "child_process";
import fs from "fs";
import path from "path";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Automation rules, GitHub, webhook retries, issue templates and limited
// access tokens, through the real actions and routes against a throwaway
// database. Webhook requests go to a stand-in.
const dbFile = vi.hoisted(() => {
  const file = `${process.env.TMPDIR || "/tmp"}/tamam-automation-${process.pid}-${Date.now()}.db`;
  process.env.DATABASE_URL = `file:${file}`;
  process.env.TAMAM_DATA_DIR = `${file}-data`;
  return file;
});
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }), headers: async () => new Headers() }));
vi.mock("@/lib/webhookUrl", () => ({ checkWebhookUrl: async () => ({ ok: true }) }));
const receiver = vi.hoisted(() => ({ status: 200, sent: [] as { body: any; headers: Record<string, string> }[] }));
vi.mock("@/lib/webhookDelivery", () => ({
  postWebhook: async (_url: string, body: string, { headers }: { headers: Record<string, string> }) => {
    receiver.sent.push({ body: JSON.parse(body), headers });
    if (receiver.status === 0) throw new Error("connect ECONNREFUSED");
    return { status: receiver.status, body: "" };
  },
}));

import { GET as listIssues } from "@/app/api/v1/issues/route";
import { POST as github } from "@/app/api/github/[id]/route";
import { runAsUser } from "@/lib/auth/actingUser";
import { validatePersonalAccessToken } from "@/lib/auth/tokens";
import { accessibleProjectIds } from "@/lib/auth/guards";
import { deleteAutomationRule, getAutomationRules, saveAutomationRule, setAutomationRuleEnabled } from "@/lib/actions/automation";
import { bulkEditIssues, undoBulkEdit } from "@/lib/actions/bulkIssues";
import { addIssueComponent } from "@/lib/actions/components";
import { connectGithub, disconnectGithub, getGithubConnection } from "@/lib/actions/github";
import { createIssue, getIssueByKeyOrId, updateIssue, updateIssueStatusAndOrder } from "@/lib/actions/issues";
import { getIssueTemplates, saveIssueTemplate } from "@/lib/actions/issueTemplates";
import { addIssueLabel } from "@/lib/actions/labels";
import { getInboxNotifications, getUnreadNotificationCount } from "@/lib/actions/notifications";
import { moveIssueToSprint } from "@/lib/actions/sprints";
import { createPersonalAccessToken } from "@/lib/actions/tokens";
import { resendWebhookDelivery } from "@/lib/actions/webhooks";
import { describeRule, type RuleInput } from "@/lib/automationRules";
import prisma from "@/lib/db";
import { issueKeysIn } from "@/lib/github";
import { deliverWebhook, retryDueDeliveries, triggerWebhooks } from "@/lib/webhookEvents";
import { MAX_ATTEMPTS, RETRY_DELAYS_MS } from "@/lib/webhookRetry";
import { seedDefaultWorkflow } from "@/lib/workflow";

const ids: Record<string, string> = {};
const as = async <T>(who: string, work: () => Promise<T>) =>
  runAsUser(await prisma.user.findUniqueOrThrow({ where: { id: ids[who] } }), work);

beforeAll(async () => {
  execFileSync(process.execPath, [path.resolve("node_modules/prisma/build/index.js"), "db", "push", "--skip-generate"], {
    env: { ...process.env, DATABASE_URL: `file:${dbFile}` },
    stdio: "ignore",
  });
  for (const who of ["ada", "sam", "bo", "vic"]) ids[who] = (await prisma.user.create({ data: { name: who, email: `${who}@x.dev` } })).id;
});

/** A and B are ada's. In A, sam and bo are members and vic reads; B has sam too. */
beforeEach(async () => {
  await prisma.project.deleteMany({});
  await prisma.notification.deleteMany({});
  await prisma.user.updateMany({ data: { deactivatedAt: null } });
  receiver.status = 200;
  receiver.sent.length = 0;
  for (const [key, members] of [["A", ["ada", "sam", "bo", "vic"]], ["B", ["ada", "sam"]]] as const) {
    ids[key] = (await prisma.project.create({ data: { key, name: `Project ${key}`, leadId: ids.ada } })).id;
    await seedDefaultWorkflow(prisma, ids[key]);
    await prisma.projectMember.createMany({
      data: members.map((who) => ({ projectId: ids[key], userId: ids[who], role: who === "ada" ? "ADMIN" : who === "vic" ? "VIEWER" : "MEMBER" })),
    });
  }
  ids.api = (await prisma.component.create({ data: { projectId: ids.A, name: "API", leadId: ids.sam } })).id;
  ids.web = (await prisma.component.create({ data: { projectId: ids.A, name: "Web" } })).id;
});
afterAll(async () => {
  await prisma.$disconnect();
  for (const f of [dbFile, `${dbFile}-journal`, `${dbFile}-data`]) fs.rmSync(f, { recursive: true, force: true });
});

const make = async (who: string, extra: object = {}, project = "A") => {
  const res = await as(who, () => createIssue({ projectId: ids[project], title: "Work", type: "TASK", status: "TODO", ...extra }));
  if (!res.success || !res.issue) throw new Error(JSON.stringify(res));
  return res.issue;
};
const read = (id: string) => prisma.issue.findUniqueOrThrow({ where: { id }, include: { labels: { include: { label: true } } } });
const statusId = async (name: string) => (await prisma.workflowStatus.findFirstOrThrow({ where: { projectId: ids.A, name } })).id;
const rule = (input: Partial<RuleInput> = {}): RuleInput => ({
  name: "Rule",
  trigger: "CREATED",
  triggerValue: null,
  tql: null,
  actions: [{ type: "PRIORITY", priority: "HIGH" }],
  ...input,
});
const addRule = async (input: Partial<RuleInput>, who = "ada") => {
  const res = await as(who, () => saveAutomationRule(ids.A, null, rule(input)));
  if (!res.success) throw new Error(res.error);
  return res.rule;
};
const problemWith = async (input: Partial<RuleInput>, who = "ada") => {
  const res = await as(who, () => saveAutomationRule(ids.A, null, rule(input)));
  return res.success ? null : res.error;
};
const rules = () => as("ada", () => getAutomationRules(ids.A));

describe("automation rules", () => {
  it("give a bug to its component's lead, tell them, and say in the history which rule did it", async () => {
    await addRule({
      name: "Bugs to leads",
      trigger: "COMPONENT",
      tql: "type = BUG AND assignee IS EMPTY",
      actions: [{ type: "ASSIGN", to: "component-lead" }],
    });
    const bug = await make("bo", { type: "BUG" });
    const task = await make("bo");
    await as("bo", () => addIssueComponent(bug.id, ids.api));
    await as("bo", () => addIssueComponent(task.id, ids.api));

    expect((await read(bug.id)).assigneeId).toBe(ids.sam);
    expect((await read(task.id)).assigneeId).toBeNull();
    const log = await prisma.activityLog.findFirstOrThrow({ where: { issueId: bug.id, action: "ASSIGNMENT_CHANGED" } });
    expect(log.via).toBe("Bugs to leads");
    expect((await prisma.notification.findMany()).map((n) => [n.userId, n.title])).toEqual([[ids.sam, `You were assigned to ${bug.key}`]]);
    expect(await rules()).toMatchObject([{ runCount: 1, lastError: null, owner: { name: "ada" } }]);
    // A change someone makes themselves isn't marked.
    await as("bo", () => updateIssue(bug.id, { assigneeId: ids.bo }));
    expect((await prisma.activityLog.findMany({ where: { issueId: bug.id, action: "ASSIGNMENT_CHANGED", via: null } })).length).toBe(1);
  });

  it("uses the lead of the component just added, and leaves the issue alone when it has none", async () => {
    await addRule({ trigger: "COMPONENT", actions: [{ type: "ASSIGN", to: "component-lead" }] });
    const other = await prisma.component.create({ data: { projectId: ids.A, name: "Zed", leadId: ids.bo } });
    const issue = await make("ada");
    await as("ada", () => addIssueComponent(issue.id, ids.web));
    expect((await read(issue.id)).assigneeId).toBeNull();
    await as("ada", () => addIssueComponent(issue.id, ids.api));
    await as("ada", () => addIssueComponent(issue.id, other.id));
    expect((await read(issue.id)).assigneeId).toBe(ids.bo);
    expect((await rules())[0].lastError).toBeNull();
  });

  it("returns a new issue as its rules left it, whoever isn't allowed to do that themselves", async () => {
    await addRule({ tql: "type = BUG", actions: [{ type: "ASSIGN", to: ids.sam }, { type: "LABEL", label: "triage" }, { type: "STATUS", statusId: await statusId("IN_REVIEW") }] });
    await prisma.projectMember.updateMany({ where: { projectId: ids.A, userId: ids.bo }, data: { role: "REPORTER" } });
    await prisma.customRole.create({ data: { projectId: ids.A, name: "REPORTER", permissions: JSON.stringify(["VIEW_PROJECT", "CREATE_ISSUE"]) } });
    const bug = await make("bo", { type: "BUG" });
    expect(bug).toMatchObject({ assigneeId: ids.sam, status: "IN_REVIEW", reporterId: ids.bo });
    expect((await read(bug.id)).labels.map((l) => l.label.name)).toEqual(["triage"]);
  });

  it("run on every way a status changes, only for the status they wait for, and follow its renames", async () => {
    const review = await statusId("IN_REVIEW");
    await addRule({ trigger: "STATUS", triggerValue: review });
    const [a, b, c] = [await make("bo"), await make("bo"), await make("bo", { status: "BACKLOG" })];
    await as("bo", () => updateIssue(a.id, { status: "IN_PROGRESS" }));
    expect((await read(a.id)).priority).toBe("MEDIUM");
    const edited = await as("bo", () => updateIssue(a.id, { status: "IN_REVIEW" }));
    expect(edited.success && edited.issue?.priority).toBe("HIGH");

    await prisma.workflowStatus.update({ where: { id: review }, data: { name: "Checking" } });
    await prisma.issue.updateMany({ where: { status: "IN_REVIEW" }, data: { status: "Checking" } });
    const dragged = await as("bo", () => updateIssueStatusAndOrder(b.id, "Checking", 0));
    expect(dragged.success && dragged.issue?.priority).toBe("HIGH");

    await addRule({ trigger: "STATUS", triggerValue: await statusId("TODO"), actions: [{ type: "LABEL", label: "started" }] });
    const sprint = await prisma.sprint.create({ data: { projectId: ids.A, name: "S", status: "ACTIVE" } });
    await as("bo", () => moveIssueToSprint(c.id, sprint.id));
    expect((await read(c.id)).labels.map((l) => l.label.name)).toEqual(["started"]);
  });

  it("never set off another rule", async () => {
    await addRule({ trigger: "LABEL", triggerValue: "x", actions: [{ type: "LABEL", label: "y" }] });
    await addRule({ trigger: "LABEL", triggerValue: "y", actions: [{ type: "LABEL", label: "x" }, { type: "PRIORITY", priority: "LOWEST" }] });
    const issue = await make("bo");
    await as("bo", () => addIssueLabel(issue.id, "x"));
    const after = await read(issue.id);
    expect(after.labels.map((l) => l.label.name).sort()).toEqual(["x", "y"]);
    expect(after.priority).toBe("MEDIUM");
  });

  it("keep to the workflow and say what stopped them, while the rest still happens", async () => {
    await prisma.workflowTransition.deleteMany({ where: { projectId: ids.A, toId: await statusId("DONE") } });
    await addRule({ actions: [{ type: "STATUS", statusId: await statusId("DONE") }, { type: "SPRINT" }, { type: "PRIORITY", priority: "LOW" }] });
    const issue = await make("bo");
    expect(issue).toMatchObject({ status: "TODO", priority: "LOW" });
    expect((await rules())[0].lastError).toBe(`${issue.key}: This project's workflow doesn't allow moving from "TODO" to "DONE". No sprint is active.`);
  });

  it("put an issue in the active sprint, out of the backlog", async () => {
    const sprint = await prisma.sprint.create({ data: { projectId: ids.A, name: "S", status: "ACTIVE" } });
    await addRule({ actions: [{ type: "SPRINT" }] });
    expect(await make("bo", { status: "BACKLOG" })).toMatchObject({ sprintId: sprint.id, status: "TODO" });
  });

  it("stop when their owner can't do it any more, or they're turned off", async () => {
    const made = await addRule({});
    await prisma.user.update({ where: { id: ids.ada }, data: { deactivatedAt: new Date() } });
    expect((await make("bo")).priority).toBe("MEDIUM");
    expect((await prisma.automationRule.findUniqueOrThrow({ where: { id: made.id } })).lastError).toContain("ada's account is deactivated");

    await prisma.user.update({ where: { id: ids.ada }, data: { deactivatedAt: null } });
    await as("ada", () => setAutomationRuleEnabled(ids.A, made.id, false));
    expect((await make("bo")).priority).toBe("MEDIUM");
    await as("ada", () => setAutomationRuleEnabled(ids.A, made.id, true));
    expect((await make("bo")).priority).toBe("HIGH");
    expect((await rules())[0].lastError).toBeNull();
  });

  it("leave out issues copied or imported, and undoing", async () => {
    await addRule({});
    expect((await make("bo", { fromElsewhere: true })).priority).toBe("MEDIUM");

    await addRule({ trigger: "STATUS", triggerValue: await statusId("TODO"), actions: [{ type: "LABEL", label: "again" }] });
    const issue = await make("bo", { fromElsewhere: true });
    const done = await as("bo", () => bulkEditIssues([issue.id], { fields: { status: "DONE" } }));
    if (!done.success) throw new Error("no");
    await as("bo", () => undoBulkEdit(done.undo));
    const after = await read(issue.id);
    expect([after.status, after.labels.length]).toEqual(["TODO", 0]);
  });

  it("are for project administrators, and checked before they're saved", async () => {
    expect(await problemWith({}, "sam")).toContain("role does not allow");
    expect(await as("sam", () => getAutomationRules(ids.A))).toEqual([]);
    const elsewhere = (await prisma.workflowStatus.findFirstOrThrow({ where: { projectId: ids.B } })).id;
    expect(await problemWith({ name: " " })).toContain("name");
    expect(await problemWith({ tql: "nonsense = (" })).toContain("isn't understood");
    expect(await problemWith({ actions: [] })).toContain("Choose what");
    expect(await problemWith({ actions: [{ type: "STATUS", statusId: elsewhere }] })).toContain("isn't in this project");
    expect(await problemWith({ trigger: "STATUS", triggerValue: elsewhere })).toContain("isn't in this project");
    expect(await problemWith({ actions: [{ type: "ASSIGN", to: "stranger" }] })).toContain("isn't a member");
    expect(await problemWith({ actions: [{ type: "ASSIGN", to: "component-lead" }] })).toContain("no component yet");
    expect(await problemWith({ actions: [{ type: "LABEL", label: "two words" }] })).toContain("without spaces");

    const made = await addRule({ name: "Mine" });
    const changed = await as("ada", () => saveAutomationRule(ids.A, made.id, rule({ name: "Yours" })));
    expect(changed.success && changed.rule.name).toBe("Yours");
    expect((await as("ada", () => saveAutomationRule(ids.B, made.id, rule()))).success).toBe(false);
    await as("ada", () => deleteAutomationRule(ids.B, made.id));
    expect(await rules()).toHaveLength(1);
    await as("ada", () => deleteAutomationRule(ids.A, made.id));
    expect(await rules()).toHaveLength(0);
  });

  it("read as a sentence", () => {
    const names = { status: () => "Done", component: () => "API", person: () => undefined };
    expect(
      describeRule({ trigger: "STATUS", triggerValue: "s", actions: [{ type: "ASSIGN", to: "nobody" }, { type: "LABEL", label: "x" }, { type: "ASSIGN", to: "gone" }] }, names)
    ).toBe("When an issue moves to Done, unassign it, add the label x and assign it to someone who has left.");
  });
});

describe("GitHub", () => {
  let address = "";
  let secret = "";
  beforeEach(async () => {
    const res = await as("ada", () => connectGithub(ids.A));
    if (!res.success) throw new Error(res.error);
    address = res.connection.path.split("/").pop()!;
    secret = res.secret;
  });

  const send = async (event: string, payload: object, { key = secret, to = address, form = false } = {}) => {
    const json = JSON.stringify({ repository: { full_name: "acme/app" }, ...payload });
    const body = form ? new URLSearchParams({ payload: json }).toString() : json;
    const signature = `sha256=${crypto.createHmac("sha256", key).update(body).digest("hex")}`;
    const request = new NextRequest(`http://localhost/api/github/${to}`, {
      method: "POST",
      body,
      headers: {
        "x-github-event": event,
        "x-hub-signature-256": signature,
        "content-type": form ? "application/x-www-form-urlencoded" : "application/json",
      },
    });
    return (await github(request, { params: Promise.resolve({ id: to }) })).status;
  };
  const pull = (title: string, { action = "opened", at = 0, ...extra }: { action?: string; at?: number; [k: string]: unknown } = {}) => ({
    action,
    pull_request: {
      number: 7,
      html_url: "https://github.com/acme/app/pull/7",
      title,
      body: null,
      state: "open",
      draft: false,
      merged: false,
      user: { login: "octo" },
      head: { ref: "main" },
      updated_at: new Date(Date.UTC(2027, 0, 1, 0, at)).toISOString(),
      ...extra,
    },
  });
  const linksOf = async (key: string, who = "ada") => ((await as(who, () => getIssueByKeyOrId(key)))?.devLinks ?? []).map((l) => [l.kind, l.ref, l.state]);

  it("finds issue keys however they're written, and only this project's", () => {
    expect(issueKeysIn("A-1, a-2 and feature/a-3-thing; A-1 again. BA-4, A-5x, B-6, (A-7)", "A")).toEqual(["A-1", "A-2", "A-3", "A-7"]);
  });

  it("only listens to what its secret signed", async () => {
    await make("ada");
    expect(await send("pull_request", pull("A-1"), { key: "wrong" })).toBe(401);
    expect(await send("pull_request", pull("A-1"), { to: "nowhere" })).toBe(401);
    const unsigned = new NextRequest(`http://localhost/api/github/${address}`, { method: "POST", body: "{}" });
    expect((await github(unsigned, { params: Promise.resolve({ id: address }) })).status).toBe(401);
    expect(await linksOf("A-1")).toEqual([]);
    expect((await as("ada", () => getGithubConnection(ids.A)))?.lastEventAt).toBeNull();

    expect(await send("ping", {})).toBe(200);
    expect(await as("ada", () => getGithubConnection(ids.A))).toMatchObject({ lastRepo: "acme/app", lastEventAt: expect.any(Date) });
    // A new secret ends the old one.
    await as("ada", () => connectGithub(ids.A));
    expect(await send("ping", {})).toBe(401);
  });

  it("links pull requests by title, branch and description, and follows what happens to them", async () => {
    for (let i = 0; i < 3; i++) await make("ada");
    expect(await send("pull_request", pull("Fix A-1", { head: { ref: "a-2-fix" }, body: "Also A-3", draft: true }), { form: true })).toBe(200);
    for (const key of ["A-1", "A-2", "A-3"]) expect(await linksOf(key)).toEqual([["PULL_REQUEST", "7", "DRAFT"]]);

    await send("pull_request", pull("Fix A-1", { action: "closed", at: 9, state: "closed", merged: true }));
    expect(await linksOf("A-1")).toEqual([["PULL_REQUEST", "7", "MERGED"]]);
    // No longer mentioned.
    expect(await linksOf("A-3")).toEqual([]);
    // One that arrives late changes nothing.
    await send("pull_request", pull("Fix A-1", { at: 5 }));
    expect(await linksOf("A-1")).toEqual([["PULL_REQUEST", "7", "MERGED"]]);
  });

  it("links commits once, and refuses addresses that aren't web pages", async () => {
    await make("ada");
    const commit = { id: "abcdef1234", message: "A-1 Fix it\n\nProperly", url: "https://github.com/acme/app/commit/abcdef1234", timestamp: "2027-01-01T00:00:00Z", author: { username: "octo" } };
    await send("push", { commits: [commit, { ...commit, url: "javascript:alert(1)" }] });
    await send("push", { commits: [commit] });
    expect(await linksOf("A-1")).toEqual([["COMMIT", "abcdef1234", null]]);
    expect((await prisma.devLink.findFirstOrThrow()).title).toBe("A-1 Fix it");
  });

  it("shows them to the project's team, not to visitors of a published project", async () => {
    await make("ada");
    await send("pull_request", pull("A-1"));
    await prisma.project.update({ where: { id: ids.A }, data: { allowAnonymousViewers: true } });
    const stranger = await prisma.user.create({ data: { name: "stranger", email: `s${Date.now()}@x.dev` } });
    ids.stranger = stranger.id;
    expect(await linksOf("A-1", "vic")).toHaveLength(1);
    expect(await as("stranger", () => getIssueByKeyOrId("A-1"))).toMatchObject({ key: "A-1", devLinks: [] });
  });

  it("can't reach another project's issues, except ones that moved there", async () => {
    await make("ada", {}, "B");
    const mine = await make("ada");
    await prisma.issue.update({ where: { id: mine.id }, data: { projectId: ids.B, key: "B-2" } });
    await prisma.issueFormerKey.create({ data: { key: "A-1", issueId: mine.id } });
    await send("pull_request", pull("B-1 and A-1"));
    expect(await linksOf("B-1")).toEqual([]);
    expect(await linksOf("B-2")).toHaveLength(1);
  });

  it("sets off rules when a pull request is opened or merged, once each", async () => {
    await addRule({ name: "Opened", trigger: "PR_OPENED", actions: [{ type: "STATUS", statusId: await statusId("IN_REVIEW") }] });
    await addRule({ name: "Merged", trigger: "PR_MERGED", actions: [{ type: "STATUS", statusId: await statusId("DONE") }] });
    const issue = await make("bo", { assigneeId: ids.bo });
    const status = async () => (await read(issue.id)).status;
    await send("pull_request", pull("A-1", { draft: true }));
    expect(await status()).toBe("TODO");
    await send("pull_request", pull("A-1", { action: "ready_for_review", at: 1 }));
    expect(await status()).toBe("IN_REVIEW");
    await as("bo", () => updateIssue(issue.id, { status: "TODO" }));
    await send("pull_request", pull("A-1 better title", { action: "edited", at: 2 }));
    expect(await status()).toBe("TODO");
    const merged = { state: "closed", merged: true };
    await send("pull_request", pull("A-1", { action: "closed", at: 3, ...merged }));
    expect(await status()).toBe("DONE");
    expect((await prisma.notification.findMany({ where: { userId: ids.bo } })).map((n) => n.title)).toEqual(["A-1 moved to In Review", "A-1 moved to Done"]);

    // One merged long ago, whose text is edited now, isn't news.
    const other = await make("bo");
    await send("pull_request", pull(`A-1 ${other.key}`, { action: "edited", at: 4, ...merged }));
    expect((await read(other.id)).status).toBe("TODO");
  });

  it("is for project administrators, and stops when disconnected", async () => {
    await make("ada");
    expect((await as("sam", () => connectGithub(ids.A))).success).toBe(false);
    expect(await as("sam", () => getGithubConnection(ids.A))).toBeNull();
    await send("pull_request", pull("A-1"));
    await as("ada", () => disconnectGithub(ids.A));
    expect(await send("ping", {})).toBe(401);
    expect(await linksOf("A-1")).toHaveLength(1);
  });
});

describe("failed webhooks", () => {
  const hook = (extra: object = {}) =>
    prisma.webhook.create({ data: { name: "h", url: "https://hooks.example.com", events: '["issue:created"]', projectId: ids.A, secret: "s", ...extra } });
  const only = () => prisma.webhookDelivery.findFirstOrThrow();

  it("are tried again with growing waits, as the same delivery, until they work", async () => {
    const webhook = await hook();
    receiver.status = 0;
    const before = Date.now();
    await deliverWebhook(webhook, "issue:created", { n: 1 }, { retry: true });
    const first = await only();
    expect(first).toMatchObject({ success: false, attempts: 1 });
    expect(first.nextAttemptAt!.getTime() - before).toBeGreaterThanOrEqual(RETRY_DELAYS_MS[0]);

    await retryDueDeliveries(new Date(before));
    expect(receiver.sent).toHaveLength(1);

    receiver.status = 503;
    const second = first.nextAttemptAt!;
    await retryDueDeliveries(second);
    expect(await only()).toMatchObject({ attempts: 2, status: 503, nextAttemptAt: new Date(second.getTime() + RETRY_DELAYS_MS[1]) });

    receiver.status = 204;
    await retryDueDeliveries((await only()).nextAttemptAt!);
    expect(await only()).toMatchObject({ attempts: 3, status: 204, success: true, error: null, nextAttemptAt: null });
    expect(new Set(receiver.sent.map((s) => s.headers["X-Tamam-Delivery"]))).toEqual(new Set([first.id]));
    expect(new Set(receiver.sent.map((s) => s.headers["X-Hub-Signature-256"])).size).toBe(1);
  });

  it("are given up after the last attempt", async () => {
    const webhook = await hook();
    receiver.status = 500;
    await deliverWebhook(webhook, "issue:created", {}, { retry: true });
    for (let due = (await only()).nextAttemptAt; due; due = (await only()).nextAttemptAt) await retryDueDeliveries(due);
    expect((await only()).attempts).toBe(MAX_ATTEMPTS);
    expect(receiver.sent).toHaveLength(MAX_ATTEMPTS);
  });

  it("are dropped while the webhook is paused", async () => {
    const webhook = await hook();
    receiver.status = 500;
    await deliverWebhook(webhook, "issue:created", {}, { retry: true });
    await prisma.webhook.update({ where: { id: webhook.id }, data: { enabled: false } });
    await retryDueDeliveries((await only()).nextAttemptAt!);
    expect(await only()).toMatchObject({ attempts: 1, nextAttemptAt: null });
  });

  it("keep waiting ones when the log is trimmed", async () => {
    const webhook = await hook();
    receiver.status = 500;
    await deliverWebhook(webhook, "issue:created", { waiting: true }, { retry: true });
    const row = { webhookId: webhook.id, event: "e", url: "u", status: 200, success: true, durationMs: 1, requestPayload: "{}" };
    await prisma.webhookDelivery.createMany({ data: Array.from({ length: 120 }, () => row) });
    receiver.status = 200;
    await deliverWebhook(webhook, "issue:created", {});
    expect(await prisma.webhookDelivery.count({ where: { nextAttemptAt: null } })).toBe(100);
    expect(await prisma.webhookDelivery.count({ where: { nextAttemptAt: { not: null } } })).toBe(1);
  });

  it("can be sent again by hand, by who looks after the webhook", async () => {
    const webhook = await hook();
    receiver.status = 500;
    await deliverWebhook(webhook, "issue:created", { n: 1 }, { retry: true });
    const failed = await only();
    expect((await as("sam", () => resendWebhookDelivery(failed.id))).success).toBe(false);
    expect(await as("ada", () => resendWebhookDelivery(failed.id))).toEqual({ success: true, delivered: false });
    expect((await prisma.webhookDelivery.findUniqueOrThrow({ where: { id: failed.id } })).nextAttemptAt).not.toBeNull();
    receiver.status = 200;
    expect(await as("ada", () => resendWebhookDelivery(failed.id))).toEqual({ success: true, delivered: true });
    expect((await prisma.webhookDelivery.findUniqueOrThrow({ where: { id: failed.id } })).nextAttemptAt).toBeNull();
    expect(receiver.sent.every((s) => s.body.n === 1)).toBe(true);
  });

  it("are retried for events, and events name the rule behind them", async () => {
    await hook({ events: '["issue:transitioned"]' });
    receiver.status = 500;
    await addRule({ name: "Start", actions: [{ type: "STATUS", statusId: await statusId("IN_PROGRESS") }] });
    await make("bo");
    await vi.waitFor(async () => expect((await only()).nextAttemptAt).not.toBeNull());
    expect(receiver.sent[0].body).toMatchObject({ event: "issue:transitioned", automation: "Start", actor: { name: "ada" } });
    await triggerWebhooks("issue:created", {}, ids.A);
  });
});

describe("issue templates", () => {
  it("are kept per type, set by administrators and read by the team", async () => {
    expect((await as("ada", () => saveIssueTemplate(ids.A, "BUG", "## Steps"))).success).toBe(true);
    expect((await as("sam", () => saveIssueTemplate(ids.A, "TASK", "no"))).success).toBe(false);
    expect((await as("ada", () => saveIssueTemplate(ids.A, "NOPE" as never, "x"))).success).toBe(false);
    expect(await as("vic", () => getIssueTemplates(ids.A))).toEqual({ BUG: "## Steps" });
    expect(await as("vic", () => getIssueTemplates(ids.B))).toEqual({});
    await as("ada", () => saveIssueTemplate(ids.A, "BUG", "  "));
    expect(await as("ada", () => getIssueTemplates(ids.A))).toEqual({});
  });
});

describe("access tokens limited to projects", () => {
  const mint = async (who: string, projectIds: string[] | null) => as(who, () => createPersonalAccessToken({ name: "t", expirationDays: null, canWrite: true, projectIds }));

  it("only takes projects its owner can see", async () => {
    expect((await mint("sam", [])).error).toContain("at least one");
    expect((await mint("bo", [ids.B])).error).toContain("don't have access");
    expect((await mint("sam", [ids.B])).success).toBe(true);
  });

  it("reaches those projects' issues and nothing else", async () => {
    await make("ada");
    await make("ada", {}, "B");
    const ask = async (token: string, query = "") => {
      const res = await listIssues(new NextRequest(`http://localhost/api/v1/issues${query}`, { headers: { authorization: `Bearer ${token}` } }));
      const body = await res.json();
      return res.status === 200 ? body.issues.map((i: { key: string }) => i.key).sort() : res.status;
    };
    const limited = (await mint("sam", [ids.B])).token!;
    expect(await ask(limited)).toEqual(["B-1"]);
    expect(await ask(limited, "?projectKey=A")).toBe(404);
    expect(await ask(limited, `?tql=${encodeURIComponent("project = A")}`)).toEqual([]);
    expect(await ask((await mint("sam", null)).token!)).toEqual(["A-1", "B-1"]);
  });

  it("can't change or hear about the others, or do what isn't any one project's", async () => {
    const token = await validatePersonalAccessToken((await mint("ada", [ids.B])).token!);
    if (!token.valid) throw new Error(token.error);
    const limited = <T>(work: () => Promise<T>) => runAsUser(token.user, work, { projectIds: token.token.projectIds });
    const issue = await make("bo");
    expect((await limited(() => updateIssue(issue.id, { title: "x" }))).success).toBe(false);
    expect(await limited(() => getIssueByKeyOrId("A-1"))).toBeNull();
    expect(await limited(() => accessibleProjectIds(ids.ada))).toEqual([ids.B]);
    expect((await limited(() => createIssue({ projectId: ids.B, title: "ok", type: "TASK" }))).success).toBe(true);

    await prisma.notification.createMany({
      data: ["A", "B"].map((key) => ({ userId: ids.ada, title: key, message: "", link: `/projects/${key}/issues/${key}-1` })),
    });
    expect((await limited(() => getInboxNotifications())).items.map((n) => n.title)).toEqual(["B"]);
    expect(await limited(() => getUnreadNotificationCount())).toBe(1);

    // With the project gone it reaches nothing, rather than everything.
    await prisma.project.delete({ where: { id: ids.B } });
    expect(await limited(() => accessibleProjectIds(ids.ada))).toEqual([]);
    expect(await limited(() => getUnreadNotificationCount())).toBe(0);
  });
});
