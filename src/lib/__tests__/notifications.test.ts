import { execFileSync } from "child_process";
import fs from "fs";
import path from "path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Who hears about what: runs the real actions against a throwaway database.
const dbFile = vi.hoisted(() => {
  const file = `${process.env.TMPDIR || "/tmp"}/tamam-notify-${process.pid}-${Date.now()}.db`;
  process.env.DATABASE_URL = `file:${file}`;
  return file;
});
const session = vi.hoisted(() => ({ userId: null as string | null }));

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth/session", async () => {
  const { PUBLIC_USER_SELECT } = await import("@/lib/auth/publicUser");
  const { default: prisma } = await import("@/lib/db");
  return {
    PUBLIC_USER_SELECT,
    SESSION_COOKIE: "tamam_session",
    startSession: vi.fn(),
    endSession: vi.fn(),
    getCurrentUser: vi.fn(async () =>
      session.userId
        ? prisma.user.findUnique({ where: { id: session.userId }, select: PUBLIC_USER_SELECT })
        : null
    ),
  };
});

import prisma from "@/lib/db";
import { seedDefaultWorkflow } from "@/lib/workflow";
import { getIssueByKeyOrId, updateIssueStatusAndOrder, updateIssue } from "@/lib/actions/issues";
import { addComment } from "@/lib/actions/comments";
import { completeSprint, moveIssueToSprint } from "@/lib/actions/sprints";
import { removeProjectMember } from "@/lib/actions/access";

let adminId: string;
let assigneeId: string;
let watcherId: string;
let leaverId: string;
let projectId: string;
let n = 0;

async function issue(status = "TODO", sprintId: string | null = null) {
  n++;
  const created = await prisma.issue.create({
    data: {
      key: `NOT-${n}`,
      title: `Issue ${n}`,
      status,
      sprintId,
      projectId,
      reporterId: adminId,
      assigneeId,
    },
  });
  await prisma.watcher.createMany({
    data: [watcherId, assigneeId].map((userId) => ({ issueId: created.id, userId })),
  });
  return created;
}

async function inbox(userId: string) {
  const rows = await prisma.notification.findMany({ where: { userId }, select: { title: true } });
  return rows.map((r) => r.title);
}

beforeAll(async () => {
  execFileSync(
    process.execPath,
    [path.resolve("node_modules/prisma/build/index.js"), "db", "push", "--skip-generate"],
    { env: { ...process.env, DATABASE_URL: `file:${dbFile}` }, stdio: "ignore" }
  );
  const [admin, assignee, watcher, leaver] = await Promise.all(
    ["admin", "assignee", "watcher", "leaver"].map((name) =>
      prisma.user.create({ data: { name, email: `${name}@x.dev` } })
    )
  );
  const project = await prisma.project.create({ data: { name: "Notify", key: "NOT", leadId: admin.id } });
  await prisma.projectMember.createMany({
    data: [admin, assignee, watcher, leaver].map((u) => ({
      projectId: project.id,
      userId: u.id,
      role: u.id === admin.id ? "ADMIN" : "MEMBER",
    })),
  });
  await seedDefaultWorkflow(prisma, project.id);
  adminId = admin.id;
  assigneeId = assignee.id;
  watcherId = watcher.id;
  leaverId = leaver.id;
  projectId = project.id;
});

afterAll(async () => {
  await prisma.$disconnect();
  for (const f of [dbFile, `${dbFile}-journal`]) fs.rmSync(f, { force: true });
});

beforeEach(async () => {
  session.userId = adminId;
  await prisma.notification.deleteMany();
});

describe("status changes reach the assignee and watchers on every path (AUDIT-22)", () => {
  it("board drag", async () => {
    const i = await issue("TODO");
    expect((await updateIssueStatusAndOrder(i.id, "IN_PROGRESS", 0)).success).toBe(true);
    expect(await inbox(watcherId)).toEqual([`${i.key} moved to In Progress`]);
    // The assignee also watches, but hears about it once.
    expect(await inbox(assigneeId)).toEqual([`${i.key} moved to In Progress`]);
    // The person who moved it isn't told about their own change.
    expect(await inbox(adminId)).toEqual([]);
  });

  it("the issue's status field", async () => {
    const i = await issue("TODO");
    expect((await updateIssue(i.id, { status: "IN_PROGRESS" })).success).toBe(true);
    expect(await inbox(watcherId)).toEqual([`${i.key} moved to In Progress`]);
  });

  it("moving between backlog and a sprint", async () => {
    const s = await prisma.sprint.create({ data: { name: "S", status: "FUTURE", projectId } });
    const i = await issue("BACKLOG");
    expect((await moveIssueToSprint(i.id, s.id)).success).toBe(true);
    expect(await inbox(watcherId)).toEqual([`${i.key} moved to To Do`]);
  });

  it("completing a sprint", async () => {
    const s = await prisma.sprint.create({ data: { name: "S2", status: "ACTIVE", projectId } });
    const open = await issue("IN_PROGRESS", s.id);
    await issue("DONE", s.id);
    expect((await completeSprint(s.id)).success).toBe(true);
    // Only the issue that actually changed status.
    expect(await inbox(watcherId)).toEqual([`${open.key} moved to Backlog`]);
  });
});

describe("dragging a card to another lane is an edit like any other", () => {
  it("tells the new assignee and records who did it", async () => {
    const i = await issue("TODO");
    const res = await updateIssueStatusAndOrder(i.id, "TODO", 0, undefined, { assigneeId: leaverId, priority: "HIGHEST" });
    expect(res.success).toBe(true);
    expect(await inbox(leaverId)).toEqual([`You were assigned to ${i.key}`]);
    const log = await prisma.activityLog.findMany({ where: { issueId: i.id }, orderBy: { action: "asc" } });
    expect(log.map((l) => [l.action, l.oldValue, l.newValue, l.userId])).toEqual([
      ["ASSIGNMENT_CHANGED", assigneeId, leaverId, adminId],
      ["PRIORITY_CHANGED", "MEDIUM", "HIGHEST", adminId],
    ]);
  });

  it("doesn't notify or log when the lane stays the same", async () => {
    const i = await issue("TODO");
    expect((await updateIssueStatusAndOrder(i.id, "TODO", 3, undefined, { assigneeId })).success).toBe(true);
    expect(await inbox(assigneeId)).toEqual([]);
    expect(await prisma.activityLog.count({ where: { issueId: i.id } })).toBe(0);
  });

  it("needs permission to edit issues, not just to move them", async () => {
    const mover = await prisma.user.create({ data: { name: "mover", email: "mover@x.dev" } });
    const role = await prisma.customRole.create({
      data: { projectId, name: "Mover", permissions: JSON.stringify(["VIEW_PROJECT", "MOVE_ISSUE"]) },
    });
    await prisma.projectMember.create({
      data: { projectId, userId: mover.id, role: "Mover", customRoleId: role.id },
    });
    const i = await issue("TODO");
    session.userId = mover.id;

    for (const change of [{ assigneeId: leaverId }, { assigneeId: null }, { priority: "HIGHEST" as const }]) {
      expect((await updateIssueStatusAndOrder(i.id, "IN_PROGRESS", 0, undefined, change)).success).toBe(false);
    }
    expect(await prisma.issue.findUnique({ where: { id: i.id } })).toMatchObject({
      assigneeId,
      priority: "MEDIUM",
      status: "TODO",
    });

    // Moving within a lane is still theirs to do.
    expect((await updateIssueStatusAndOrder(i.id, "IN_PROGRESS", 0, undefined, {})).success).toBe(true);
  });

  it("can't put an issue under its own child", async () => {
    const parent = await issue();
    const child = await issue();
    await prisma.issue.update({ where: { id: child.id }, data: { parentId: parent.id } });
    const res = await updateIssueStatusAndOrder(parent.id, "TODO", 0, undefined, { parentId: child.id });
    expect(res).toMatchObject({ success: false, error: expect.stringContaining("circular") });
  });
});

describe("links to issues in other projects", () => {
  it("are shown only to people who can open them", async () => {
    const secretProject = await prisma.project.create({ data: { name: "Secret", key: "SEC", leadId: adminId } });
    await prisma.projectMember.create({ data: { projectId: secretProject.id, userId: adminId, role: "ADMIN" } });
    const [a, b] = await Promise.all(
      [1, 2].map((k) =>
        prisma.issue.create({ data: { key: `SEC-${k}`, title: `Secret ${k}`, status: "TODO", projectId: secretProject.id } })
      )
    );
    const i = await issue();
    const sibling = await issue();
    await prisma.issueLink.createMany({
      data: [
        { type: "BLOCKS", sourceId: i.id, targetId: a.id },
        { type: "BLOCKS", sourceId: b.id, targetId: i.id },
        { type: "BLOCKS", sourceId: i.id, targetId: sibling.id },
      ],
    });
    const linked = async () => {
      const seen = (await getIssueByKeyOrId(i.key))!;
      return [...seen.linksAsSource.map((l) => l.target.key), ...seen.linksAsTarget.map((l) => l.source.key)].sort();
    };

    expect(await linked()).toEqual([sibling.key, "SEC-1", "SEC-2"].sort());
    session.userId = watcherId;
    expect(await linked()).toEqual([sibling.key]);
  });
});

describe("only people who can still see the project are notified (AUDIT-19)", () => {
  it("removing a member stops their notifications and drops their watches", async () => {
    const i = await issue("TODO");
    await prisma.watcher.create({ data: { issueId: i.id, userId: leaverId } });

    expect((await removeProjectMember(projectId, leaverId)).success).toBe(true);
    expect(await prisma.watcher.count({ where: { userId: leaverId } })).toBe(0);

    // Even a watch that somehow survives is filtered when sending.
    await prisma.watcher.create({ data: { issueId: i.id, userId: leaverId } });
    await addComment(i.id, adminId, "a private detail");
    await updateIssueStatusAndOrder(i.id, "IN_REVIEW", 0);

    expect(await inbox(leaverId)).toEqual([]);
    expect(await inbox(watcherId)).toHaveLength(2);
  });
});
