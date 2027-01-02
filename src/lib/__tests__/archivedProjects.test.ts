import { execFileSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// An archived project can be read and not changed, through the real actions
// against a throwaway database.
const dbFile = vi.hoisted(() => {
  const file = `${process.env.TMPDIR || "/tmp"}/tamam-archived-${process.pid}-${Date.now()}.db`;
  process.env.DATABASE_URL = `file:${file}`;
  return file;
});
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => undefined }),
  headers: async () => new Headers(),
}));

import { GET as restIssues } from "@/app/api/v1/issues/route";
import prisma from "@/lib/db";
import { bulkEditIssues } from "@/lib/actions/bulkIssues";
import { runAsUser } from "@/lib/auth/actingUser";
import { addProjectMember, createCustomRole, removeProjectMember, updateProjectMemberRole } from "@/lib/actions/access";
import { deleteAttachment, uploadAttachment } from "@/lib/actions/attachments";
import { addComment, deleteComment, updateComment } from "@/lib/actions/comments";
import { createComponent, deleteComponent } from "@/lib/actions/components";
import { createCustomField, setIssueCustomFieldValue } from "@/lib/actions/customFields";
import { getHomeData, getMyOpenIssueCount } from "@/lib/actions/home";
import { createIssueLink, searchLinkableIssues } from "@/lib/actions/issueLinks";
import {
  createIssue,
  deleteIssue,
  getIssueByKeyOrId,
  getPaginatedIssues,
  updateIssue,
  updateIssueStatusAndOrder,
} from "@/lib/actions/issues";
import { addIssueLabel } from "@/lib/actions/labels";
import { getAllProjectsWithStats, getProjectByKey, getProjects, setProjectArchived, updateProject } from "@/lib/actions/projects";
import { getSpotlightIssueActions, getSpotlightProjects, searchSpotlightIssues } from "@/lib/actions/search";
import { createSprint, moveIssueToSprint } from "@/lib/actions/sprints";
import { createPersonalAccessToken } from "@/lib/actions/tokens";
import { createVersion, deleteVersion } from "@/lib/actions/versions";
import { createWebhook, getProjectWebhooks } from "@/lib/actions/webhooks";
import { createWorkflowStatus } from "@/lib/actions/workflows";
import { deleteWorklog, logWork } from "@/lib/actions/worklogs";

const ids: Record<string, string> = {};
let dataDir: string;
const as = async <T>(who: string, work: () => Promise<T>) =>
  runAsUser(await prisma.user.findUniqueOrThrow({ where: { id: ids[who] } }), work);

beforeAll(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tamam-archived-data-"));
  process.env.TAMAM_DATA_DIR = dataDir;
  execFileSync(
    process.execPath,
    [path.resolve("node_modules/prisma/build/index.js"), "db", "push", "--skip-generate"],
    { env: { ...process.env, DATABASE_URL: `file:${dbFile}` }, stdio: "ignore" }
  );
  for (const [id, name] of [["ada", "Ada Lead"], ["max", "Max Manager"], ["sam", "Sam Member"]]) {
    ids[id] = (await prisma.user.create({ data: { name, email: `${id}@team.dev` } })).id;
  }
  for (const key of ["OLD", "NOW"]) {
    const project = await prisma.project.create({
      data: {
        name: `${key} project`,
        key,
        leadId: ids.ada,
        customRoles: { create: { name: "Manager", permissions: JSON.stringify(["VIEW_PROJECT", "PROJECT_ADMIN"]) } },
        members: { create: [{ userId: ids.ada, role: "ADMIN" }, { userId: ids.sam, role: "MEMBER" }, { userId: ids.max, role: "Manager" }] },
      },
    });
    ids[key] = project.id;
    const made = (await as("ada", () =>
      createIssue({ title: `Findable in ${key}`, type: "TASK", projectId: project.id, assigneeId: ids.ada, dueDate: new Date() } as never)
    )) as { issue: { id: string } };
    ids[`${key}-1`] = made.issue.id;
  }
  const issueId = ids["OLD-1"];
  ids.comment = (await prisma.comment.create({ data: { content: "mine", issueId, authorId: ids.ada } })).id;
  ids.worklog = (await prisma.worklog.create({ data: { issueId, authorId: ids.ada, timeSpentSeconds: 60, workDate: new Date() } as never })).id;
  ids.attachment = (
    await prisma.attachment.create({
      data: { issueId, fileName: "a.txt", storedName: "a", mimeType: "text/plain", size: 1, uploadedById: ids.ada },
    })
  ).id;
  ids.version = (await prisma.version.create({ data: { name: "v1", projectId: ids.OLD } })).id;
  ids.component = (await prisma.component.create({ data: { name: "API", projectId: ids.OLD } })).id;
  ids.field = (await prisma.customField.create({ data: { name: "Team", type: "TEXT", projectId: ids.OLD } })).id;
  await prisma.webhook.create({ data: { name: "W", url: "https://example.com/hook", events: "[]", enabled: false, projectId: ids.OLD } });

  await as("sam", async () => expect(await setProjectArchived(ids.OLD, true)).toMatchObject({ success: false }));
  await as("ada", async () => expect(await setProjectArchived(ids.OLD, true)).toMatchObject({ success: true }));
});

afterAll(async () => {
  await prisma.$disconnect();
  for (const f of [dbFile, `${dbFile}-journal`]) fs.rmSync(f, { force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
});

/** Everything in the database that isn't bookkeeping, to show that nothing changed. */
async function contents() {
  const tables = ["issue", "comment", "worklog", "attachment", "version", "component", "customField", "customFieldValue", "sprint",
    "label", "issueLink", "webhook", "workflowStatus", "projectMember", "customRole", "activityLog", "notification", "project"] as const;
  return Object.fromEntries(
    await Promise.all(tables.map(async (t) => [t, await (prisma[t] as never as { findMany: (a: object) => Promise<unknown[]> }).findMany({ orderBy: { id: "asc" } })]))
  );
}

describe("an archived project", () => {
  const file = () => {
    const form = new FormData();
    form.set("file", new File(["x"], "x.txt"));
    return form;
  };
  const issue = () => ids["OLD-1"];

  it.each<[string, () => Promise<unknown>]>([
    ["create an issue", () => createIssue({ title: "New", type: "TASK", projectId: ids.OLD })],
    ["edit an issue", () => updateIssue(issue(), { title: "Changed" })],
    ["move an issue", () => updateIssueStatusAndOrder(issue(), "DONE", 0)],
    ["delete an issue", () => deleteIssue(issue())],
    ["comment", () => addComment(issue(), ids.ada, "hello")],
    ["edit their own comment", () => updateComment(ids.comment, "changed")],
    ["delete their own comment", () => deleteComment(ids.comment)],
    ["log work", () => logWork(issue(), { timeSpentSeconds: 60 })],
    ["delete their own logged work", () => deleteWorklog(ids.worklog)],
    ["attach a file", () => uploadAttachment(issue(), file())],
    ["delete their own attachment", () => deleteAttachment(ids.attachment)],
    ["add a label", () => addIssueLabel(issue(), "new")],
    ["link an issue", () => createIssueLink({ issueId: issue(), targetIssueId: ids["NOW-1"], type: "RELATES_TO" })],
    ["link to it from another project", () => createIssueLink({ issueId: ids["NOW-1"], targetIssueId: issue(), type: "RELATES_TO" })],
    ["fill in a custom field", () => setIssueCustomFieldValue(issue(), ids.field, "x")],
    ["create a sprint", () => createSprint(ids.OLD, "S")],
    ["plan an issue", () => moveIssueToSprint(issue(), null, 0)],
    ["create a version", () => createVersion({ projectId: ids.OLD, name: "v2" })],
    ["delete a version", () => deleteVersion(ids.version)],
    ["create a component", () => createComponent({ projectId: ids.OLD, name: "Web" })],
    ["delete a component", () => deleteComponent(ids.component)],
    ["create a custom field", () => createCustomField({ projectId: ids.OLD, name: "F", type: "TEXT" } as never)],
    ["create a status", () => createWorkflowStatus(ids.OLD, { name: "X", category: "TODO", color: "#000000" } as never)],
    ["create a webhook", () => createWebhook({ projectId: ids.OLD, name: "W2", url: "https://example.com/x", events: ["issue:created"] } as never)],
    ["add a member", () => addProjectMember(ids.OLD, ids.max, "MEMBER")],
    ["change a role", () => updateProjectMemberRole(ids.OLD, ids.sam, "VIEWER")],
    ["remove a member", () => removeProjectMember(ids.OLD, ids.sam)],
    ["create a role", () => createCustomRole(ids.OLD, { name: "R", permissions: ["VIEW_PROJECT"] } as never)],
    ["change its details", () => updateProject(ids.OLD, { name: "Renamed", allowAnonymousViewers: true })],
  ])("doesn't let its lead %s", async (_what, attempt) => {
    const before = await contents();
    expect(await as("ada", attempt)).toMatchObject({ success: false, error: expect.stringContaining("archived") });
    expect(await contents()).toEqual(before);
  });

  it("doesn't change in bulk either", async () => {
    const before = await contents();
    await as("ada", () => bulkEditIssues([issue()], { fields: { priority: "LOW" } }));
    expect(await contents()).toEqual(before);
  });

  it("can still be read, settings included", async () => {
    await as("ada", async () => {
      expect(await getProjectByKey("OLD")).toMatchObject({ key: "OLD", archivedAt: expect.any(Date) });
      expect(await getIssueByKeyOrId(issue())).toMatchObject({ key: "OLD-1" });
      expect((await getPaginatedIssues({ projectId: ids.OLD })).totalCount).toBe(1);
      expect(await getProjectWebhooks(ids.OLD)).toHaveLength(1);
      expect(await getSpotlightIssueActions("OLD-1")).toMatchObject({ canEdit: false, moves: [] });
    });
  });

  it("is left out of lists and searches, except by name", async () => {
    await as("ada", async () => {
      expect((await getProjects()).map((p) => p.key)).toEqual(["NOW"]);
      expect((await getSpotlightProjects()).map((p) => p.key)).toEqual(["NOW"]);
      // The directory has them all, marked.
      expect((await getAllProjectsWithStats()).map((p) => [p.key, !!p.archivedAt]).sort()).toEqual([["NOW", false], ["OLD", true]]);

      expect((await getHomeData()).assigned.map((i) => i.key)).toEqual(["NOW-1"]);
      expect((await getHomeData()).dueSoon.map((i) => i.key)).toEqual(["NOW-1"]);
      expect(await getMyOpenIssueCount()).toBe(1);

      expect((await searchSpotlightIssues("findable")).map((i) => i.key)).toEqual(["NOW-1"]);
      expect((await searchSpotlightIssues("old-1")).map((i) => i.key)).toEqual(["OLD-1"]);
      expect((await searchLinkableIssues("none", "findable")).map((i) => i.key)).toEqual(["NOW-1"]);
    });
  });

  it.each([
    ["type = TASK", ["NOW-1"]],
    ['summary ~ "OLD"', []],
    ["project = NOW AND summary ~ \"OLD\"", []],
    ["project = OLD", ["OLD-1"]],
    ['project = "old"', ["OLD-1"]],
    ["project IN (NOW, OLD)", ["NOW-1", "OLD-1"]],
    ["key = OLD-1", ["OLD-1"]],
  ])("is searched with TQL only when the query names it: %s", async (tql, keys) => {
    const found = await as("ada", () => getPaginatedIssues({ projectId: "ALL", tql }));
    expect((found as { error?: string }).error).toBeUndefined();
    expect(found.issues.map((i: { key: string }) => i.key).sort()).toEqual(keys);
  });

  it("is the same over the REST API", async () => {
    const made = await as("ada", () => createPersonalAccessToken({ name: "t", expirationDays: null }));
    const keys = async (query: string) => {
      const res = await restIssues(new NextRequest(`http://localhost/api/v1/issues${query}`, { headers: { authorization: `Bearer ${made.token}` } }));
      return (await res.json()).issues.map((i: { key: string }) => i.key);
    };
    expect(await keys("")).toEqual(["NOW-1"]);
    expect(await keys("?projectKey=OLD")).toEqual(["OLD-1"]);
    expect(await keys(`?tql=${encodeURIComponent("project = OLD")}`)).toEqual(["OLD-1"]);
  });
});

describe("restoring", () => {
  it("is for the project's administrators, and makes it editable again", async () => {
    const res = (who: string) => as(who, () => setProjectArchived(ids.OLD, false));
    expect(await res("sam")).toMatchObject({ success: false });
    // A custom role with the Project Admin permission counts too.
    expect(await res("max")).toMatchObject({ success: true, archivedAt: null });
    await as("ada", async () => {
      expect(await updateIssue(ids["OLD-1"], { title: "Changed" })).toMatchObject({ success: true });
      expect((await getProjects()).map((p) => p.key).sort()).toEqual(["NOW", "OLD"]);
    });
  });
});

describe("every change to a project", () => {
  // Being able to see a project isn't enough to change it, archived or not:
  // actions for your own things ask with requireOpenProject. Watching an issue
  // is a setting of yours and changes nothing in the project.
  it("asks for more than read access, or for an open project", () => {
    const dir = path.resolve("src/lib/actions");
    const asking = fs
      .readdirSync(dir)
      .filter((f) => /requireProjectPermission\([^)]*"VIEW_PROJECT"/.test(fs.readFileSync(path.join(dir, f), "utf8")));
    expect(asking).toEqual(["watchers.ts"]);
  });
});
