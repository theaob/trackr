import { execFileSync } from "child_process";
import fs from "fs";
import path from "path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Subtasks and their parents, through the real actions against a throwaway database.
const dbFile = vi.hoisted(() => {
  const file = `${process.env.TMPDIR || "/tmp"}/tamam-subtasks-${process.pid}-${Date.now()}.db`;
  process.env.DATABASE_URL = `file:${file}`;
  return file;
});
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => undefined }),
  headers: async () => new Headers(),
}));

import prisma from "@/lib/db";
import { runAsUser } from "@/lib/auth/actingUser";
import { createIssue, deleteIssue, getBacklogIssues, getBoardIssues, getIssueByKeyOrId, getPaginatedIssues, updateIssue } from "@/lib/actions/issues";
import { createSprint, startSprint } from "@/lib/actions/sprints";

const ids: Record<string, string> = {};
const ada = async <T>(work: () => Promise<T>) =>
  runAsUser(await prisma.user.findUniqueOrThrow({ where: { id: ids.ada } }), work);
const create = (title: string, type: string, extra: object = {}) =>
  ada(async () => {
    const res = (await createIssue({ projectId: ids.project, title, type, ...extra } as never)) as {
      success: boolean;
      error?: string;
      issue: { id: string; key: string };
    };
    if (!res.success) throw new Error(res.error);
    return res.issue;
  });
const row = (id: string) => prisma.issue.findUniqueOrThrow({ where: { id } });

beforeAll(async () => {
  execFileSync(
    process.execPath,
    [path.resolve("node_modules/prisma/build/index.js"), "db", "push", "--skip-generate"],
    { env: { ...process.env, DATABASE_URL: `file:${dbFile}` }, stdio: "ignore" }
  );
  ids.ada = (await prisma.user.create({ data: { name: "Ada", email: "ada@team.dev" } })).id;
});

beforeEach(async () => {
  await prisma.project.deleteMany({});
  const project = (key: string) =>
    prisma.project.create({
      data: { name: key, key, leadId: ids.ada, members: { create: { userId: ids.ada, role: "ADMIN" } } },
    });
  ids.project = (await project("SUB")).id;
  ids.other = (await project("OTH")).id;
});

afterAll(async () => {
  await prisma.$disconnect();
  for (const f of [dbFile, `${dbFile}-journal`]) fs.rmSync(f, { force: true });
});

describe("a subtask", () => {
  it("shows under its parent, and names it", async () => {
    const parent = await create("Parent", "STORY");
    const sub = await create("Sub", "SUBTASK", { parentId: parent.id });
    await ada(async () => {
      expect((await getIssueByKeyOrId(parent.key))?.children.map((c) => c.key)).toEqual([sub.key]);
      expect((await getIssueByKeyOrId(sub.key))?.parent?.key).toBe(parent.key);
      const found = await getPaginatedIssues({ projectId: ids.project, tql: `parent = ${parent.key}` });
      expect(found.issues.map((i: { key: string }) => i.key)).toEqual([sub.key]);
    });
  });

  it("is an issue like any other: on the backlog, and on the board once in the sprint", async () => {
    const parent = await create("Parent", "STORY");
    const sub = await create("Sub", "SUBTASK", { parentId: parent.id });
    await ada(async () => {
      expect((await getBacklogIssues(ids.project))!.issues.map((i) => i.key)).toContain(sub.key);
      const made = (await createSprint(ids.project, "S")) as unknown as { sprint: { id: string } };
      const sprintId = made.sprint.id;
      expect(await updateIssue(sub.id, { sprintId })).toMatchObject({ success: true });
      await startSprint(sprintId, { startDate: new Date(), endDate: new Date(Date.now() + 7 * 86_400_000) });
      expect((await getBoardIssues(ids.project, sprintId))!.issues.map((i) => i.key)).toEqual([sub.key]);
    });
  });

  it("can move to another parent or none, which its history records", async () => {
    const [one, two] = [await create("One", "STORY"), await create("Two", "STORY")];
    const sub = await create("Sub", "SUBTASK", { parentId: one.id });
    await ada(() => updateIssue(sub.id, { parentId: two.id }));
    await ada(() => updateIssue(sub.id, { parentId: null }));
    expect((await row(sub.id)).parentId).toBeNull();
    const log = await prisma.activityLog.findMany({ where: { issueId: sub.id, field: "parent" }, orderBy: { createdAt: "asc" } });
    expect(log.map((l) => [l.oldValue, l.newValue])).toEqual([[one.key, two.key], [two.key, null]]);
  });

  it("can't be above itself, or under another project's issue", async () => {
    const parent = await create("Parent", "STORY");
    const sub = await create("Sub", "SUBTASK", { parentId: parent.id });
    const subsub = await create("Subsub", "SUBTASK", { parentId: sub.id });
    const foreign = await create("Theirs", "STORY", { projectId: ids.other });
    await ada(async () => {
      for (const [id, parentId] of [[parent.id, parent.id], [parent.id, sub.id], [parent.id, subsub.id], [sub.id, foreign.id]]) {
        expect(await updateIssue(id, { parentId })).toMatchObject({ success: false });
      }
      expect(await createIssue({ projectId: ids.project, title: "x", type: "SUBTASK", parentId: foreign.id })).toMatchObject({ success: false });
    });
    expect((await row(parent.id)).parentId).toBeNull();
  });

  it("keeps its own status when its parent is done, and outlives it", async () => {
    const parent = await create("Parent", "STORY");
    const sub = await create("Sub", "SUBTASK", { parentId: parent.id });
    const before = (await row(sub.id)).status;
    await ada(() => updateIssue(parent.id, { status: "DONE" }));
    expect((await row(sub.id)).status).toBe(before);
    await ada(() => deleteIssue(parent.id));
    expect(await row(sub.id)).toMatchObject({ parentId: null, title: "Sub" });
  });
});
