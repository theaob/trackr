import { execFileSync } from "child_process";
import fs from "fs";
import path from "path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Copying, moving and importing issues, changing many at once, and deleting a
// project, through the real actions against a throwaway database.
const { dbFile, dataDir } = vi.hoisted(() => {
  const base = `${process.env.TMPDIR || "/tmp"}/tamam-moving-${process.pid}-${Date.now()}`;
  process.env.DATABASE_URL = `file:${base}.db`;
  process.env.TAMAM_DATA_DIR = `${base}-data`;
  return { dbFile: `${base}.db`, dataDir: `${base}-data` };
});
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }), headers: async () => new Headers() }));
const hooks = vi.hoisted(() => [] as { event: string; data: any; projectId: string }[]);
vi.mock("@/lib/webhookEvents", () => ({ triggerWebhooks: (event: string, data: any, projectId: string) => hooks.push({ event, data, projectId }) }));

import prisma from "@/lib/db";
import { newStoredName, readAttachmentFile, writeAttachmentFile } from "@/lib/attachmentStorage";
import { runAsUser } from "@/lib/auth/actingUser";
import { bulkDeleteIssues, bulkEditIssues, bulkWatch, undoBulkEdit } from "@/lib/actions/bulkIssues";
import { importIssues } from "@/lib/actions/issueImport";
import { copyIssues, getTransferProjects, moveIssues, previewTransfer } from "@/lib/actions/issueTransfer";
import { createIssue, getIssueByKeyOrId, getMatchingIssueIds } from "@/lib/actions/issues";
import { deleteProject } from "@/lib/actions/projects";
import { notificationTarget } from "@/lib/notificationLinks";
import { seedDefaultWorkflow } from "@/lib/workflow";

const ids: Record<string, string> = {};
const as = async <T>(who: string, work: () => Promise<T>) =>
  runAsUser(await prisma.user.findUniqueOrThrow({ where: { id: ids[who] } }), work);
const ada = <T>(work: () => Promise<T>) => as("ada", work);

beforeAll(async () => {
  execFileSync(process.execPath, [path.resolve("node_modules/prisma/build/index.js"), "db", "push", "--skip-generate"], {
    env: { ...process.env, DATABASE_URL: `file:${dbFile}` },
    stdio: "ignore",
  });
  for (const who of ["ada", "sam", "bo", "vic"]) ids[who] = (await prisma.user.create({ data: { name: who, email: `${who}@x.dev` } })).id;
});

/** A: ada leads, sam and bo are members, vic reads. B: ada leads, sam is a member. */
beforeEach(async () => {
  await prisma.project.deleteMany({});
  await prisma.notification.deleteMany({});
  hooks.length = 0;
  for (const [key, members] of [["A", ["ada", "sam", "bo", "vic"]], ["B", ["ada", "sam"]]] as const) {
    ids[key] = (await prisma.project.create({ data: { key, name: `Project ${key}`, leadId: ids.ada } })).id;
    await seedDefaultWorkflow(prisma, ids[key]);
    await prisma.projectMember.createMany({
      data: members.map((who) => ({ projectId: ids[key], userId: ids[who], role: who === "ada" ? "ADMIN" : who === "vic" ? "VIEWER" : "MEMBER" })),
    });
  }
});
afterAll(async () => {
  await prisma.$disconnect();
  for (const f of [dbFile, `${dbFile}-journal`]) fs.rmSync(f, { force: true });
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const make = async (who: string, project: string, extra: object = {}) => {
  const res = await as(who, () => createIssue({ projectId: ids[project], title: "Work", type: "TASK", status: "TODO", ...extra }));
  if (!res.success || !res.issue) throw new Error(JSON.stringify(res));
  return { id: res.issue.id, key: res.issue.key };
};
const read = (id: string) =>
  prisma.issue.findUniqueOrThrow({
    where: { id },
    include: { labels: { include: { label: true } }, components: { include: { component: true } }, customFieldValues: { include: { customField: true } }, watchers: true, comments: true, attachments: true },
  });
const field = (project: string, name: string, type: string, extra: object = {}) =>
  prisma.customField.create({ data: { projectId: ids[project], name, type, ...extra } });

describe("moving issues to another project", () => {
  /** An issue with one of everything, half of which B has too. */
  async function full() {
    const sprint = await prisma.sprint.create({ data: { name: "S1", projectId: ids.A, status: "ACTIVE" } });
    const [v, vB] = await Promise.all(["A", "B"].map((p) => prisma.version.create({ data: { name: "1.0", projectId: ids[p] } })));
    const api = await prisma.component.create({ data: { name: "API", projectId: ids.A } });
    const web = await prisma.component.create({ data: { name: "Web", projectId: ids.A } });
    await prisma.component.create({ data: { name: "api", projectId: ids.B } });
    const size = await field("A", "Size", "SELECT", { options: '["S","M"]' });
    await field("B", "size", "SELECT", { options: '["m","l"]' });
    const note = await field("A", "Note", "TEXT");
    const issue = await make("ada", "A", { sprintId: sprint.id, versionId: v.id, assigneeId: ids.bo, customFieldValues: { [size.id]: "M", [note.id]: "x" } });
    await prisma.issueComponent.createMany({ data: [api, web].map((c) => ({ issueId: issue.id, componentId: c.id })) });
    await ada(() => bulkEditIssues([issue.id], { addLabels: ["ui"] }));
    await prisma.comment.create({ data: { issueId: issue.id, authorId: ids.sam, content: "Hello" } });
    await ada(() => bulkWatch([issue.id], true));
    for (const who of ["sam", "vic"]) await as(who, () => bulkWatch([issue.id], true));
    return { ...issue, vB };
  }

  it("says first what would be left behind, and changes nothing", async () => {
    const issue = await full();
    const res = await ada(() => previewTransfer([issue.id], ids.B, "move", false));
    expect(res).toMatchObject({ success: true, count: 1, childCount: 0, statusChanges: [], missingFields: [], refused: [] });
    expect((res as any).leftBehind.map((l: any) => l.what).sort()).toEqual(["Assignee bo", 'Component "Web"', "Note: x", 'Sprint "S1"']);
    expect((await read(issue.id)).key).toBe(issue.key);
  });

  it("keeps the issue's own things, and what the project has by the same name", async () => {
    const issue = await full();
    await prisma.notification.deleteMany({});
    const res = await ada(() => moveIssues([issue.id], ids.B));
    expect(res).toMatchObject({ success: true, done: [{ id: issue.id, from: "A-1", key: "B-1" }], failed: [] });
    const moved = await read(issue.id);
    expect(moved).toMatchObject({ key: "B-1", projectId: ids.B, status: "TODO", sprintId: null, versionId: issue.vB.id, assigneeId: null });
    expect(moved.labels.map((l) => [l.label.name, l.label.projectId])).toEqual([["ui", ids.B]]);
    expect(moved.components.map((c) => [c.component.name, c.component.projectId])).toEqual([["api", ids.B]]);
    expect(moved.customFieldValues.map((v) => [v.customField.projectId, v.value])).toEqual([[ids.B, "m"]]);
    expect(moved.comments).toHaveLength(1);
    // vic can't see B.
    expect(moved.watchers.map((w) => w.userId).sort()).toEqual([ids.ada, ids.sam].sort());

    const log = (await prisma.activityLog.findMany({ where: { issueId: issue.id } })).map((l) => `${l.action} ${l.oldValue ?? ""}>${l.newValue ?? ""}`);
    expect(log).toContain("MOVED_PROJECT A-1>B-1");
    expect(log.find((l) => l.startsWith("LEFT_BEHIND"))).toContain("Note: x");
    const told = await prisma.notification.findMany({});
    expect(told.map((n) => [n.userId, n.title, n.link])).toEqual([[ids.sam, "B-1 was moved here from Project A", "/projects/B/issues/B-1"]]);
    expect(hooks.filter((h) => h.event === "issue:moved").map((h) => [h.projectId, h.data.previousKey, h.data.key])).toEqual([[ids.B, "A-1", "B-1"], [ids.A, "A-1", "B-1"]]);
  });

  it("leaves the old key leading to it, and never gives it to another", async () => {
    const issue = await make("ada", "A");
    await ada(() => moveIssues([issue.id], ids.B));
    expect((await ada(() => getIssueByKeyOrId("a-1")))?.key).toBe("B-1");
    expect((await make("ada", "A")).key).toBe("A-2");
    // Back again: a new key, and both old ones still work.
    await ada(() => moveIssues([issue.id], ids.A));
    for (const key of ["A-1", "B-1", "A-3"]) expect((await ada(() => getIssueByKeyOrId(key)))?.id, key).toBe(issue.id);
    expect(await as("vic", () => getIssueByKeyOrId("B-1"))).not.toBeNull();
  });

  it("doesn't tell people who can't see the new project where it went", async () => {
    const issue = await make("ada", "A");
    await ada(() => moveIssues([issue.id], ids.B));
    expect(await as("vic", () => getIssueByKeyOrId("A-1"))).toBeNull();
  });

  it("takes children along when asked, and lets go of them when not", async () => {
    const parent = await make("ada", "A", { type: "EPIC" });
    const child = await make("ada", "A", { parentId: parent.id });
    const grandchild = await make("ada", "A", { parentId: child.id, type: "SUBTASK" });
    expect(await ada(() => previewTransfer([parent.id], ids.B, "move", true))).toMatchObject({ count: 3, childCount: 2 });
    expect(await ada(() => moveIssues([parent.id], ids.B, { withChildren: true }))).toMatchObject({ done: [{ key: "B-1" }, { key: "B-2" }, { key: "B-3" }] });
    expect([(await read(child.id)).parentId, (await read(grandchild.id)).parentId]).toEqual([parent.id, child.id]);

    await ada(() => moveIssues([child.id], ids.A));
    expect([(await read(child.id)).parentId, (await read(grandchild.id)).parentId]).toEqual([null, null]);
  });

  it("tells someone once about several of theirs", async () => {
    const issues = [await make("ada", "A", { assigneeId: ids.sam }), await make("ada", "A", { assigneeId: ids.sam })];
    await prisma.notification.deleteMany({});
    await ada(() => moveIssues(issues.map((i) => i.id), ids.B));
    expect((await prisma.notification.findMany({})).map((n) => [n.userId, n.title, n.message])).toEqual([[ids.sam, "2 issues were moved here from Project A", "B-1, B-2"]]);
  });

  it("finds the closest status, or uses the one chosen", async () => {
    const status = await prisma.workflowStatus.findFirstOrThrow({ where: { projectId: ids.B, category: "IN_PROGRESS" }, orderBy: { order: "asc" } });
    await prisma.workflowStatus.updateMany({ where: { id: status.id }, data: { name: "DOING" } });
    const [a, b] = [await make("ada", "A", { status: status.name }), await make("ada", "A", { status: status.name })];
    await ada(() => moveIssues([a.id], ids.B));
    await ada(() => moveIssues([b.id], ids.B, { status: "DONE" }));
    const aNow = (await read(a.id)).status;
    const category = (await prisma.workflowStatus.findFirstOrThrow({ where: { projectId: ids.B, name: aNow } })).category;
    expect([category, (await read(b.id)).status]).toEqual(["IN_PROGRESS", "DONE"]);
    expect(await ada(() => moveIssues([a.id], ids.A, { status: "NOPE" }))).toMatchObject({ success: false });
  });

  it("asks for required fields, and leaves issues without them where they are", async () => {
    const team = await field("B", "Team", "TEXT", { required: true });
    const issue = await make("ada", "A");
    expect(await ada(() => previewTransfer([issue.id], ids.B, "move", false))).toMatchObject({ missingFields: [{ name: "Team" }] });
    expect(await ada(() => moveIssues([issue.id], ids.B))).toMatchObject({ done: [], failed: [{ key: "A-1", error: '"Team" is required in Project B.' }] });
    expect(await ada(() => moveIssues([issue.id], ids.B, { values: { [team.id]: "Core" } }))).toMatchObject({ done: [{ key: "B-1" }] });
  });

  it("needs the right to delete it here and create there", async () => {
    const adas = await make("ada", "A");
    const sams = await make("sam", "A");
    const res = await as("sam", () => moveIssues([adas.id, sams.id], ids.B));
    expect(res).toMatchObject({ done: [{ from: sams.key }], failed: [{ key: adas.key, error: expect.stringContaining("reporter") }] });
    for (const who of ["bo", "vic"]) expect(await as(who, () => moveIssues([adas.id], ids.B)), who).toMatchObject({ success: false });
    expect((await as("bo", () => getTransferProjects())).map((p) => p.key)).toEqual(["A"]);
    // An issue nobody showed them isn't named either.
    const secret = await make("ada", "B");
    expect(await as("bo", () => moveIssues([secret.id], ids.A))).toMatchObject({ done: [], failed: [{ key: "?" }] });
    expect(await as("bo", () => copyIssues([secret.id], ids.A))).toMatchObject({ done: [], failed: [{ key: "?" }] });
    expect(JSON.stringify(await as("bo", () => previewTransfer([secret.id], ids.A, "copy", true)))).not.toContain(secret.key);
  });
});

describe("copying issues", () => {
  it("copies the issue and its files, but not what happened to it", async () => {
    const component = await prisma.component.create({ data: { name: "API", projectId: ids.A } });
    const issue = await make("sam", "A", { assigneeId: ids.bo, storyPoints: 3, dueDate: "2027-02-01" });
    await prisma.issueComponent.create({ data: { issueId: issue.id, componentId: component.id } });
    await ada(() => bulkEditIssues([issue.id], { addLabels: ["ui"] }));
    await prisma.comment.create({ data: { issueId: issue.id, authorId: ids.sam, content: "Hello" } });
    const storedName = newStoredName();
    await writeAttachmentFile(issue.id, storedName, Buffer.from("file"));
    const file = await prisma.attachment.create({ data: { issueId: issue.id, fileName: "a.txt", mimeType: "text/plain", size: 4, storedName, uploadedById: ids.sam } });
    await prisma.issue.update({ where: { id: issue.id }, data: { description: `![a](/api/v1/attachments/${file.id})`, originalEstimateSeconds: 3600 } });

    const res: any = await ada(() => copyIssues([issue.id], ids.A, { title: "Again", withAttachments: true }));
    expect(res).toMatchObject({ success: true, done: [{ from: "A-1", key: "A-2" }], failed: [] });
    const copy = await read(res.done[0].id);
    expect(copy).toMatchObject({ title: "Again", reporterId: ids.ada, assigneeId: ids.bo, storyPoints: 3, originalEstimateSeconds: 3600, remainingEstimateSeconds: 3600, comments: [] });
    expect(copy.dueDate?.toISOString()).toBe("2027-02-01T00:00:00.000Z");
    expect([copy.labels[0].label.name, copy.components[0].component.name]).toEqual(["ui", "API"]);
    expect(copy.description).toBe(`![a](/api/v1/attachments/${copy.attachments[0].id})`);
    expect((await readAttachmentFile(copy.id, copy.attachments[0].storedName)).toString()).toBe("file");
    expect((await read(issue.id)).title).toBe("Work");
  });

  it("copies what's beneath it under the copy, and a reader may copy out", async () => {
    await prisma.projectMember.create({ data: { projectId: ids.B, userId: ids.vic, role: "MEMBER" } });
    const parent = await make("ada", "A", { type: "STORY" });
    await make("ada", "A", { type: "SUBTASK", parentId: parent.id });
    const res: any = await as("vic", () => copyIssues([parent.id], ids.B, { withChildren: true }));
    expect(res.done.map((d: any) => d.key)).toEqual(["B-1", "B-2"]);
    expect((await read(res.done[1].id)).parentId).toBe(res.done[0].id);
    expect(await as("vic", () => copyIssues([parent.id], ids.A))).toMatchObject({ success: false });
  });
});

describe("changing many issues at once", () => {
  it("changes several fields, says what failed, and puts back what it changed", async () => {
    const component = await prisma.component.create({ data: { name: "API", projectId: ids.A } });
    const size = await field("A", "Size", "NUMBER");
    const [one, two] = [await make("ada", "A", { priority: "LOW" }), await make("ada", "A", { priority: "HIGH", storyPoints: 2 })];
    const other = await make("ada", "B");
    const changes = { fields: { priority: "HIGH", storyPoints: null, dueDate: "2027-03-01" }, addLabels: ["ui"], addComponents: [component.id], customFields: { [size.id]: "5" } } as const;
    const res: any = await ada(() => bulkEditIssues([one.id, two.id, other.id], changes as never));
    expect(res).toMatchObject({ succeeded: 2, failed: [{ id: other.id, key: "B-1" }] });
    expect(await read(one.id)).toMatchObject({ priority: "HIGH", labels: [{}], components: [{}], customFieldValues: [{ value: "5", numberValue: 5 }] });

    // Changed again since, so that stays.
    await ada(() => bulkEditIssues([two.id], { fields: { dueDate: "2027-04-01" } }));
    expect(await ada(() => undoBulkEdit(res.undo))).toMatchObject({ failed: [] });
    expect(await read(one.id)).toMatchObject({ priority: "LOW", dueDate: null, labels: [], components: [], customFieldValues: [] });
    const twoNow = await read(two.id);
    expect([twoNow.priority, twoNow.storyPoints, twoNow.dueDate?.toISOString().slice(0, 10)]).toEqual(["HIGH", 2, "2027-04-01"]);
  });

  it("tells each person once", async () => {
    const issues = [await make("ada", "A"), await make("ada", "A"), await make("ada", "A")];
    await ada(() => bulkEditIssues(issues.map((i) => i.id), { fields: { assigneeId: ids.sam } }));
    const told = await prisma.notification.findMany({ where: { userId: ids.sam } });
    expect(told.map((n) => [n.title, n.message])).toEqual([["You were assigned to 3 issues", "A-1, A-2, A-3"]]);
    const target = notificationTarget(told[0]);
    const tql = new URL(target.href!, "http://x").searchParams.get("tql")!;
    expect(await as("sam", () => getMatchingIssueIds({ projectId: "ALL", tql }))).toMatchObject({ totalCount: 3 });

    await ada(() => bulkEditIssues([issues[0].id], { fields: { assigneeId: ids.bo } }));
    expect((await prisma.notification.findFirstOrThrow({ where: { userId: ids.bo } })).title).toBe("You were assigned to A-1");
  });

  it("lets nobody change, see or count what they couldn't one by one", async () => {
    const issue = await make("ada", "B");
    const here = await make("ada", "A");
    for (const [who, id] of [["bo", issue.id], ["vic", here.id]]) {
      const res: any = await as(who, () => bulkEditIssues([id], { fields: { priority: "LOW" } }));
      expect(res).toMatchObject({ succeeded: 0, failed: [{ id, key: null }], undo: [] });
      const undone: any = await as(who, () => undoBulkEdit([{ id, changes: { fields: { priority: "LOW" } }, from: { fields: { priority: "MEDIUM" }, customFields: {} } }]));
      expect(undone.succeeded).toBe(0);
    }
    expect(await as("bo", () => bulkWatch([issue.id], true))).toMatchObject({ succeeded: 0 });
    expect(await as("bo", () => bulkDeleteIssues([here.id]))).toMatchObject({ succeeded: 0 });
    expect(await as("bo", () => getMatchingIssueIds({ projectId: "ALL", tql: "type = TASK" }))).toMatchObject({ totalCount: 1 });
    expect((await ada(() => bulkEditIssues(Array.from({ length: 201 }, (_, i) => `x${i}`), {}))).success).toBe(false);
  });
});

describe("importing issues", () => {
  it("creates them with their parents, labels and fields, and says which failed", async () => {
    const size = await field("A", "Size", "NUMBER");
    const blank = { labels: [], componentIds: [], customFieldValues: {}, type: "TASK" as const };
    const existing = await make("ada", "A", { type: "EPIC" });
    const res: any = await ada(() =>
      importIssues(
        ids.A,
        [
          { ...blank, line: 2, title: "Epic", type: "EPIC", parentKey: undefined },
          { ...blank, line: 3, title: "Child", parentLine: 2, labels: ["ui"], estimateSeconds: 7200, customFieldValues: { [size.id]: "4" }, assigneeId: ids.sam, description: "Hi @bo" },
          { ...blank, line: 4, title: "Bad", customFieldValues: { [size.id]: "four" } },
          { ...blank, line: 5, title: "Known parent", parentKey: existing.key },
          { ...blank, line: 6, title: "Orphan", parentLine: 99 },
          { ...blank, line: 7, title: "Outsider", assigneeId: "nobody" },
        ],
        { label: "old" }
      )
    );
    expect(res.created.map((c: any) => [c.line, c.key])).toEqual([[2, "A-2"], [3, "A-3"], [5, "A-4"]]);
    expect(res.failed.map((f: any) => f.line)).toEqual([4, 6, 7]);
    const child = await read(res.created[1].id);
    expect(child).toMatchObject({ parentId: res.created[0].id, originalEstimateSeconds: 7200, customFieldValues: [{ numberValue: 4 }] });
    expect(child.labels.map((l) => l.label.name).sort()).toEqual(["old", "ui"]);
    expect((await read(res.created[2].id)).parentId).toBe(existing.id);
    expect((await prisma.notification.findMany({})).map((n) => n.userId)).toEqual([ids.sam]);
    expect(await as("vic", () => importIssues(ids.A, [{ ...blank, line: 2, title: "No" }]))).toMatchObject({ success: false });
  });
});

describe("deleting a project", () => {
  it("takes its administrator and its key, and everything in it goes", async () => {
    const stays = await make("ada", "A");
    await ada(() => moveIssues([stays.id], ids.B));
    const issue = await make("ada", "A", { assigneeId: ids.sam });
    await writeAttachmentFile(issue.id, newStoredName(), Buffer.from("x"));
    const files = () => (fs.readdirSync(dataDir, { recursive: true }) as string[]).filter((f) => f.includes(issue.id));
    expect(files()).not.toHaveLength(0);

    expect(await as("sam", () => deleteProject(ids.A, "A"))).toMatchObject({ success: false });
    expect(await ada(() => deleteProject(ids.A, "B"))).toMatchObject({ success: false, error: expect.stringContaining("Type A") });
    expect(await prisma.project.count()).toBe(2);

    await prisma.project.update({ where: { id: ids.A }, data: { archivedAt: new Date() } });
    expect(await ada(() => deleteProject(ids.A, " a "))).toMatchObject({ success: true });
    expect([await prisma.project.count(), await prisma.issue.count(), files().length]).toEqual([1, 1, 0]);
    expect(await prisma.notification.count({ where: { link: { startsWith: "/projects/A/" } } })).toBe(0);
    expect((await ada(() => getIssueByKeyOrId("A-1")))?.key).toBe("B-1");
  });
});
