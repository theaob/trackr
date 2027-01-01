import { execFileSync } from "child_process";
import fs from "fs";
import path from "path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// What a query finds, run through the real actions against a throwaway database.
const dbFile = vi.hoisted(() => {
  const file = `${process.env.TMPDIR || "/tmp"}/tamam-search-${process.pid}-${Date.now()}.db`;
  process.env.DATABASE_URL = `file:${file}`;
  return file;
});
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }), headers: async () => new Headers() }));

import prisma from "@/lib/db";
import { runAsUser } from "@/lib/auth/actingUser";
import { getPaginatedIssues } from "@/lib/actions/issues";
import { validateWebhookJql } from "@/lib/actions/webhooks";
import { seedDefaultWorkflow } from "@/lib/workflow";
import { BUILT_IN_VIEWS, queryToTQL, viewQuery } from "@/lib/issueQuery";

let ada: any;

beforeAll(async () => {
  execFileSync(process.execPath, [path.resolve("node_modules/prisma/build/index.js"), "db", "push", "--skip-generate"], {
    env: { ...process.env, DATABASE_URL: `file:${dbFile}` },
    stdio: "ignore",
  });
  ada = await prisma.user.create({ data: { name: "Ada Lovelace", email: "ada@x.dev" } });
  const sam = await prisma.user.create({ data: { name: "Sam", email: "sam@x.dev" } });
  const [p, q] = await Promise.all(
    [["P", "Payments"], ["Q", "Quotes"]].map(([key, name]) => prisma.project.create({ data: { key, name, leadId: ada.id } }))
  );
  await prisma.projectMember.createMany({
    data: [p, q].map((project) => ({ projectId: project.id, userId: ada.id, role: "ADMIN" })),
  });
  await seedDefaultWorkflow(prisma, p.id);
  await prisma.workflowStatus.create({ data: { projectId: p.id, name: "Shipped", category: "DONE", order: 9 } });
  // In Quotes, the same name means the opposite.
  await prisma.workflowStatus.createMany({
    data: [
      { projectId: q.id, name: "Shipped", category: "IN_PROGRESS", order: 0 },
      { projectId: q.id, name: "Paid", category: "DONE", order: 1 },
    ],
  });
  const version = await prisma.version.create({ data: { name: "1.0", projectId: p.id } });
  const sprint = await prisma.sprint.create({ data: { name: "S1", projectId: p.id, status: "ACTIVE" } });
  const issue = (key: string, projectId: string, extra: object) =>
    prisma.issue.create({ data: { key, title: key, projectId, ...extra } });
  await issue("P-1", p.id, { status: "TODO", assigneeId: ada.id, versionId: version.id });
  await issue("P-2", p.id, { status: "Shipped", assigneeId: ada.id, sprintId: sprint.id });
  await issue("P-3", p.id, { status: "DONE", assigneeId: sam.id });
  await issue("P-4", p.id, { status: "IN_PROGRESS" });
  await issue("Q-1", q.id, { status: "Shipped", assigneeId: ada.id });
  await issue("Q-2", q.id, { status: "Paid", assigneeId: ada.id });
});

afterAll(async () => {
  await prisma.$disconnect();
  for (const f of [dbFile, `${dbFile}-journal`]) fs.rmSync(f, { force: true });
});

async function search(tql: string) {
  const res = await runAsUser(ada, () => getPaginatedIssues({ tql }));
  if ("error" in res && res.error) return res.error;
  return res.issues.map((i: { key: string }) => i.key).sort();
}

describe("status categories follow each project's own workflow", () => {
  it("counts custom statuses, project by project", async () => {
    expect(await search("statusCategory = Done")).toEqual(["P-2", "P-3", "Q-2"]);
    expect(await search("statusCategory != Done")).toEqual(["P-1", "P-4", "Q-1"]);
    expect(await search('statusCategory in ("To Do", "In Progress")')).toEqual(["P-1", "P-4", "Q-1"]);
  });

  it("so My open issues and Done are right", async () => {
    const view = (id: string) => search(queryToTQL(viewQuery(BUILT_IN_VIEWS.find((v) => v.id === id)!, null)));
    expect(await view("preset-my-open")).toEqual(["P-1", "Q-1"]);
    expect(await view("preset-done")).toEqual(["P-2", "P-3", "Q-2"]);
  });
});

describe("people", () => {
  it("match by name in every operator", async () => {
    expect(await search('assignee = "Ada"')).toEqual(["P-1", "P-2", "Q-1", "Q-2"]);
    expect(await search('assignee != "Ada"')).toEqual(["P-3"]);
    expect(await search('assignee in ("Ada", "Sam")')).toEqual(["P-1", "P-2", "P-3", "Q-1", "Q-2"]);
    expect(await search('assignee not in ("Ada", "Sam")')).toEqual([]);
    expect(await search('assignee in (currentUser(), EMPTY) AND project = P')).toEqual(["P-1", "P-2", "P-4"]);
  });
});

describe("other fields", () => {
  it("find projects by name as well as key", async () => {
    expect(await search('project = "Quotes"')).toEqual(["Q-1", "Q-2"]);
    expect(await search('project != "Quotes"')).toEqual(["P-1", "P-2", "P-3", "P-4"]);
  });

  it("take a version that looks like a number, and a mix of sprints", async () => {
    expect(await search("version = 1.0")).toEqual(["P-1"]);
    expect(await search('sprint in (openSprints(), "S9")')).toEqual(["P-2"]);
  });
});

describe("a query that isn't understood", () => {
  it("is an error, not every issue", async () => {
    expect(await search("asignee = nobody")).toContain('Not understood: asignee = "nobody"');
    expect(await search("status = TODO ORDER BY colour")).toContain("ORDER BY colour");
    expect(await validateWebhookJql("asignee = nobody")).toMatchObject({ valid: false });
  });
});
