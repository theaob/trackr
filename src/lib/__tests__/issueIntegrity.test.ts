import { execFileSync } from "child_process";
import fs from "fs";
import path from "path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// What gets saved, recorded and refused: real actions, throwaway database.
const dbFile = vi.hoisted(() => {
  const file = `${process.env.TMPDIR || "/tmp"}/tamam-integrity-${process.pid}-${Date.now()}.db`;
  process.env.DATABASE_URL = `file:${file}`;
  return file;
});
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined, set: () => {} }), headers: async () => new Headers() }));

import { NextRequest } from "next/server";
import { GET } from "@/app/api/live/route";
import prisma from "@/lib/db";
import { runAsUser } from "@/lib/auth/actingUser";
import { createIssue, getBacklogIssues, getBoardIssues, updateIssue, updateIssueStatusAndOrder } from "@/lib/actions/issues";
import { completeSprint, createSprint, deleteSprint, moveIssueToSprint } from "@/lib/actions/sprints";
import { getProjectDistribution, getProjectVelocity, getSprintReport } from "@/lib/actions/reports";
import { createVersion, deleteVersion } from "@/lib/actions/versions";
import { setIssueCustomFieldValue } from "@/lib/actions/customFields";
import { changePassword, signOutOtherSessions, updateSsoConfig } from "@/lib/actions/auth";
import { hashPassword } from "@/lib/auth/password";
import { getDoneStatusNames, getWorkflowStatuses, seedDefaultWorkflow } from "@/lib/workflow";
import { describeActivity } from "@/lib/issueActivity";

let ada: any;
let sam: any;
let projectId: string;
let n = 0;
const as = <T>(user: any, work: () => Promise<T>) => runAsUser(user, work);
const issue = (extra: object = {}) =>
  prisma.issue.create({ data: { key: `INT-${++n}`, title: `Issue ${n}`, status: "TODO", projectId, ...extra } });
const history = async (issueId: string) =>
  (await prisma.activityLog.findMany({ where: { issueId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] })).map((l) => [
    l.action,
    l.oldValue,
    l.newValue,
  ]);

beforeAll(async () => {
  execFileSync(process.execPath, [path.resolve("node_modules/prisma/build/index.js"), "db", "push", "--skip-generate"], {
    env: { ...process.env, DATABASE_URL: `file:${dbFile}` },
    stdio: "ignore",
  });
  ada = await prisma.user.create({
    data: { name: "Ada", email: "ada@x.dev", isInstanceAdmin: true, passwordHash: await hashPassword("old-password") },
  });
  sam = await prisma.user.create({ data: { name: "Sam", email: "sam@x.dev" } });
  const project = await prisma.project.create({ data: { name: "Integrity", key: "INT", leadId: ada.id, issueCounter: 5000 } });
  projectId = project.id;
  await prisma.projectMember.createMany({
    data: [
      { projectId, userId: ada.id, role: "ADMIN" },
      { projectId, userId: sam.id, role: "MEMBER" },
    ],
  });
  await seedDefaultWorkflow(prisma, projectId);
});

afterAll(async () => {
  await prisma.$disconnect();
  for (const f of [dbFile, `${dbFile}-journal`]) fs.rmSync(f, { force: true });
});

describe("history", () => {
  it("records every field, by name rather than id", async () => {
    const sprint = await prisma.sprint.create({ data: { name: "Sprint 1", projectId } });
    const version = await prisma.version.create({ data: { name: "1.0", projectId } });
    const epic = await issue({ type: "EPIC" });
    const i = await issue({ storyPoints: 0 });
    const res = await as(ada, () =>
      updateIssue(i.id, {
        title: "New title",
        description: "Words",
        type: "BUG",
        storyPoints: 3,
        startDate: "2027-01-02",
        dueDate: "2027-02-03",
        sprintId: sprint.id,
        versionId: version.id,
        parentId: epic.id,
      })
    );
    expect(res.success).toBe(true);
    expect(new Set((await history(i.id)).map((h) => h.join("|")))).toEqual(
      new Set([
        `TITLE_CHANGED|Issue ${n}|New title`,
        "DESCRIPTION_CHANGED||",
        "TYPE_CHANGED|TASK|BUG",
        "POINTS_CHANGED|0|3",
        "START_DATE_CHANGED||2027-01-02",
        "DUE_DATE_CHANGED||2027-02-03",
        "SPRINT_CHANGED||Sprint 1",
        "VERSION_CHANGED||1.0",
        `PARENT_CHANGED||${epic.key}`,
      ])
    );
    expect(describeActivity({ action: "SPRINT_CHANGED", oldValue: null, newValue: "Sprint 1" })).toEqual({
      verb: "changed the sprint",
      from: "None",
      to: "Sprint 1",
    });
  });

  it("says nothing when nothing changed", async () => {
    const i = await issue({ description: null });
    await as(ada, () => updateIssue(i.id, { title: i.title, description: "", storyPoints: null }));
    expect(await history(i.id)).toEqual([]);
  });

  it("covers moves made from the board, the backlog and releases", async () => {
    const sprint = await prisma.sprint.create({ data: { name: "Gone", projectId } });
    const epic = await issue({ type: "EPIC" });
    const i = await issue();
    await as(ada, () => updateIssueStatusAndOrder(i.id, "TODO", 0, undefined, { parentId: epic.id }));
    await as(ada, () => moveIssueToSprint(i.id, sprint.id));
    await as(ada, () => deleteSprint(sprint.id));
    const made = await as(ada, () => createVersion({ projectId, name: "2.0", issueIds: [i.id] }));
    await as(ada, () => deleteVersion((made as any).version.id));
    expect((await history(i.id)).filter(([action]) => action !== "STATUS_CHANGED")).toEqual([
      ["PARENT_CHANGED", null, epic.key],
      ["SPRINT_CHANGED", null, "Gone"],
      ["SPRINT_CHANGED", "Gone", null],
      ["VERSION_CHANGED", null, "2.0"],
      ["VERSION_CHANGED", "2.0", null],
    ]);
  });
});

describe("two people editing the same text", () => {
  it("refuses the edit that started from older text, and says who changed it", async () => {
    const i = await issue({ description: "Start" });
    const expected = { description: "Start" };
    expect((await as(ada, () => updateIssue(i.id, { description: "Ada's", expected }))).success).toBe(true);
    expect(await as(sam, () => updateIssue(i.id, { description: "Sam's", expected }))).toMatchObject({
      success: false,
      error: "Ada changed the description while you were editing it.",
      conflict: { field: "description", current: "Ada's" },
    });
    expect((await prisma.issue.findUnique({ where: { id: i.id } }))?.description).toBe("Ada's");
    // Choosing to replace it, knowing what's there now.
    const again = await as(sam, () => updateIssue(i.id, { description: "Sam's", expected: { description: "Ada's" } }));
    expect(again.success).toBe(true);
  });

  it("lets changes to other fields through", async () => {
    const i = await issue({ description: "Start" });
    await as(ada, () => updateIssue(i.id, { priority: "HIGH" }));
    expect((await as(sam, () => updateIssue(i.id, { title: "T", expected: { title: i.title } }))).success).toBe(true);
  });
});

describe("what can't be saved", () => {
  it("refuses blank titles and values that don't exist", async () => {
    const i = await issue();
    for (const change of [{ title: "  " }, { type: "BANANA" }, { priority: "URGENT" }, { storyPoints: -1 }, { dueDate: "soon" }]) {
      expect((await as(ada, () => updateIssue(i.id, change as any))).success, JSON.stringify(change)).toBe(false);
    }
    expect((await as(ada, () => updateIssueStatusAndOrder(i.id, "TODO", 0, undefined, { priority: "URGENT" as any }))).success).toBe(false);
    expect((await as(ada, () => createIssue({ projectId, title: "x", type: "BANANA" as any }))).success).toBe(false);
    expect((await as(ada, () => createSprint(projectId, " "))).success).toBe(false);
  });

  it("a failed attempt to turn on SSO isn't saved", async () => {
    expect((await as(ada, () => updateSsoConfig({ enabled: true, providerName: "Broken" }))).success).toBe(false);
    expect(await prisma.ssoConfig.findUnique({ where: { id: "default" } })).toMatchObject({ enabled: false });
    expect((await as(ada, () => updateSsoConfig({ enabled: true, clientSecret: "s3cret" }))).success).toBe(true);
  });
});

describe("required custom fields", () => {
  it("must be given when creating, and can't be emptied", async () => {
    const project = await prisma.project.create({ data: { name: "Req", key: "REQ", leadId: ada.id } });
    await prisma.projectMember.create({ data: { projectId: project.id, userId: ada.id, role: "ADMIN" } });
    const field = await prisma.customField.create({ data: { name: "Team", type: "TEXT", required: true, projectId: project.id } });
    const make = (customFieldValues?: Record<string, string>) =>
      as(ada, () => createIssue({ projectId: project.id, title: "x", type: "TASK", customFieldValues }));

    expect(await make()).toMatchObject({ success: false, missingField: "Team" });
    expect((await make({ [field.id]: " " })).success).toBe(false);
    expect((await make({ nope: "x" })).success).toBe(false);
    expect(await prisma.issue.count({ where: { projectId: project.id } })).toBe(0);

    const made: any = await make({ [field.id]: " Core " });
    expect(made.success).toBe(true);
    expect(await as(ada, () => setIssueCustomFieldValue(made.issue.id, field.id, ""))).toMatchObject({ success: false });
    expect(await prisma.customFieldValue.findFirst({ where: { issueId: made.issue.id } })).toMatchObject({ value: "Core" });
  });
});

describe("reports after completing a sprint", () => {
  it("keep what it had taken on, whatever happens to the issues later", async () => {
    const day = 24 * 60 * 60 * 1000;
    const sprint = await prisma.sprint.create({
      data: { name: "Real", status: "ACTIVE", projectId, startDate: new Date(Date.now() - 3 * day), endDate: new Date(Date.now() + 3 * day) },
    });
    const done = await issue({ sprintId: sprint.id, storyPoints: 5, status: "DONE" });
    const open = await issue({ sprintId: sprint.id, storyPoints: 8 });
    expect((await as(ada, () => completeSprint(sprint.id, null))).success).toBe(true);
    await new Promise((r) => setTimeout(r, 5));
    // Afterwards, each goes the other way.
    await prisma.workflowTransition.deleteMany();
    const statuses = await prisma.workflowStatus.findMany({ where: { projectId } });
    await prisma.workflowTransition.createMany({
      data: statuses.flatMap((a) => statuses.filter((b) => b.id !== a.id).map((b) => ({ projectId, fromId: a.id, toId: b.id }))),
    });
    expect((await as(ada, () => updateIssue(open.id, { status: "DONE", storyPoints: 1 }))).success).toBe(true);
    expect((await as(ada, () => updateIssue(done.id, { status: "TODO" }))).success).toBe(true);

    const velocity = (await as(ada, () => getProjectVelocity(projectId))).find((v) => v.id === sprint.id);
    expect(velocity).toMatchObject({ committedPoints: 13, completedPoints: 5, reliabilityPct: 38, unfinishedKnown: true });
    const report = await as(ada, () => getSprintReport(sprint.id));
    expect(report).toMatchObject({ totalPoints: 13, completedPoints: 5, totalIssues: 2, completedIssues: 1, unfinishedKnown: true });
    const today = report!.burndown.filter((p) => p.remaining !== null).at(-1);
    expect(today).toMatchObject({ remaining: 8, scope: 13 });
    expect((await history(open.id)).filter(([a]) => a === "SPRINT_CHANGED")).toEqual([["SPRINT_CHANGED", "Real", null]]);
  });

  it("mark sprints completed before this was recorded", async () => {
    const old = await prisma.sprint.create({ data: { name: "Old", status: "COMPLETED", projectId } });
    const velocity = await as(ada, () => getProjectVelocity(projectId));
    expect(velocity.find((v) => v.id === old.id)?.unfinishedKnown).toBe(false);
  });

  it("count subtasks by type", async () => {
    await issue({ type: "SUBTASK" });
    const report = await as(ada, () => getProjectDistribution(projectId));
    expect(report!.byType.reduce((sum, t) => sum + t.count, 0)).toBe(report!.totalIssues);
  });
});

describe("who may watch a project for changes", () => {
  it("is who may see it, signed in or not", async () => {
    const shut = await prisma.project.create({ data: { name: "Shut", key: "SHUT" } });
    const open = await prisma.project.create({ data: { name: "Open", key: "OPEN", allowAnonymousViewers: true } });
    const ask = async (id: string) => {
      const res = await GET(new NextRequest(`http://localhost/api/live?project=${id}`));
      await res.body?.cancel();
      return res.status;
    };
    expect([await ask(shut.id), await ask(open.id)]).toEqual([404, 200]);
    expect([await as(sam, () => ask(shut.id)), await as(sam, () => ask(projectId))]).toEqual([404, 200]);
  });
});

describe("a project without a workflow", () => {
  it("gets exactly one when asked about it several ways at once", async () => {
    const [one, two] = await Promise.all(["ONE", "TWO"].map((key) => prisma.project.create({ data: { name: key, key } })));
    const started = Date.now();
    const answers = await Promise.all([one, one, one, two, two].map((p) => getWorkflowStatuses(p.id)));
    await Promise.all([getDoneStatusNames(one.id), getDoneStatusNames(two.id)]);
    expect(new Set(answers.map((a) => a.map((s) => s.name).join())).size).toBe(1);
    expect(answers[0].length).toBeGreaterThan(0);
    // Locking each other out used to take until the transaction timed out.
    expect(Date.now() - started).toBeLessThan(4000);
  });
});

describe("large boards and backlogs", () => {
  it("say how much isn't shown, and leave out finished work first", async () => {
    const sprint = await prisma.sprint.create({ data: { name: "Huge", status: "ACTIVE", projectId } });
    await prisma.issue.createMany({
      data: Array.from({ length: 620 }, (_, k) => ({
        key: `BIG-${k}`,
        title: `Big ${k}`,
        projectId,
        sprintId: sprint.id,
        status: k < 300 ? "DONE" : "TODO",
        order: k,
      })),
    });
    const board = await as(ada, () => getBoardIssues(projectId, sprint.id));
    expect(board!.total).toBe(620);
    expect(board!.issues).toHaveLength(500);
    expect(board!.issues.filter((i) => i.status === "TODO")).toHaveLength(320);

    await as(ada, () => completeSprint(sprint.id, null));
    const backlog = await as(ada, () => getBacklogIssues(projectId));
    expect(backlog!.issues.some((i) => i.sprintId === sprint.id)).toBe(false);
    expect(backlog!.total).toBe(backlog!.issues.length);
  }, 20_000);

  it("say so when loading fails, rather than looking empty", async () => {
    vi.spyOn(console, "error").mockImplementationOnce(() => {});
    expect(await as(ada, () => getBoardIssues("nope"))).toBeNull();
  });
});

describe("access tokens", () => {
  it("are revoked with a password change or sign-out only when asked", async () => {
    const live = () => prisma.personalAccessToken.count({ where: { userId: ada.id, revokedAt: null } });
    const token = (k: string) =>
      prisma.personalAccessToken.create({ data: { name: k, tokenHash: k, tokenPrefix: "p", lastFour: "1234", userId: ada.id } });
    await token("a");
    expect(await as(ada, () => changePassword("old-password", "new-password"))).toMatchObject({ success: true, revokedTokens: 0 });
    expect(await live()).toBe(1);
    expect(await as(ada, () => changePassword("new-password", "newer-password", { revokeTokens: true }))).toMatchObject({ revokedTokens: 1 });
    expect(await live()).toBe(0);
    await token("b");
    expect(await as(ada, () => signOutOtherSessions({ revokeTokens: true }))).toMatchObject({ revokedTokens: 1 });
    expect(await live()).toBe(0);
  });
});
