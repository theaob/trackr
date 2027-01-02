import { execFileSync } from "child_process";
import fs from "fs";
import path from "path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Labels, old done issues on a Kanban board, and searching custom fields,
// through the real actions against a throwaway database.
const dbFile = vi.hoisted(() => {
  const file = `${process.env.TMPDIR || "/tmp"}/tamam-organising-${process.pid}-${Date.now()}.db`;
  process.env.DATABASE_URL = `file:${file}`;
  return file;
});
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }), headers: async () => new Headers() }));

import prisma from "@/lib/db";
import { runAsUser } from "@/lib/auth/actingUser";
import { createCustomField, setIssueCustomFieldValue, updateCustomField } from "@/lib/actions/customFields";
import { getBoardIssues, getPaginatedIssues, updateIssue } from "@/lib/actions/issues";
import { addIssueLabel, deleteLabel, getLabelUsage, mergeLabels, renameLabel } from "@/lib/actions/labels";
import { updateProject } from "@/lib/actions/projects";
import { createWebhook } from "@/lib/actions/webhooks";
import { fillNumberValues } from "@/lib/customFieldNumbers";
import { seedDefaultWorkflow } from "@/lib/workflow";

const DAY = 24 * 60 * 60 * 1000;
const ids: Record<string, string> = {};
const as = async <T>(who: string, work: () => Promise<T>) =>
  runAsUser(await prisma.user.findUniqueOrThrow({ where: { id: ids[who] } }), work);
const ada = <T>(work: () => Promise<T>) => as("ada", work);

beforeAll(async () => {
  execFileSync(process.execPath, [path.resolve("node_modules/prisma/build/index.js"), "db", "push", "--skip-generate"], {
    env: { ...process.env, DATABASE_URL: `file:${dbFile}` },
    stdio: "ignore",
  });
  for (const who of ["ada", "sam"]) ids[who] = (await prisma.user.create({ data: { name: who, email: `${who}@x.dev` } })).id;
  for (const [key, boardType] of [["K", "KANBAN"], ["S", "SCRUM"]]) {
    ids[key] = (await prisma.project.create({ data: { key, name: key, boardType, leadId: ids.ada } })).id;
    await seedDefaultWorkflow(prisma, ids[key]);
    await prisma.projectMember.createMany({
      data: [
        { projectId: ids[key], userId: ids.ada, role: "ADMIN" },
        { projectId: ids[key], userId: ids.sam, role: "MEMBER" },
      ],
    });
  }
});
beforeEach(async () => {
  await prisma.issue.deleteMany({});
  await prisma.label.deleteMany({});
  await prisma.customField.deleteMany({});
});
afterAll(async () => {
  await prisma.$disconnect();
  for (const f of [dbFile, `${dbFile}-journal`]) fs.rmSync(f, { force: true });
});

const makeIssue = async (key: string, extra: object = {}) =>
  (await prisma.issue.create({ data: { key, title: key, projectId: ids[key[0]], status: "TODO", ...extra } })).id;

describe("labels in project settings", () => {
  const usage = async () => (await ada(() => getLabelUsage(ids.K))).map((l) => `${l.name} ${l.issueCount}`);
  const labelId = async (name: string) => (await prisma.label.findFirstOrThrow({ where: { name } })).id;
  const labelsOf = async (issueId: string) =>
    (await prisma.issueLabel.findMany({ where: { issueId }, include: { label: true } })).map((l) => l.label.name).sort();
  let one: string, two: string, three: string;
  beforeEach(async () => {
    [one, two, three] = [await makeIssue("K-1"), await makeIssue("K-2"), await makeIssue("K-3")];
    await ada(async () => {
      for (const [issue, name] of [[one, "bugfix"], [two, "bugfix"], [two, "bug-fix"], [three, "ui"]]) await addIssueLabel(issue, name);
    });
  });

  it("are counted, and renamed everywhere at once", async () => {
    expect(await usage()).toEqual(["bug-fix 1", "bugfix 2", "ui 1"]);
    expect(await ada(async () => renameLabel(await labelId("ui"), " frontend "))).toMatchObject({ success: true });
    expect(await labelsOf(three)).toEqual(["frontend"]);
    for (const [name, why] of [["bugfix", "Merge"], ["two words", "spaces"], ["", "empty"]]) {
      expect(await ada(async () => renameLabel(await labelId("frontend"), name))).toMatchObject({ success: false, error: expect.stringContaining(why) });
    }
  });

  it("are merged without doubling up, and the issues say so", async () => {
    const res = await ada(async () => mergeLabels(await labelId("bugfix"), await labelId("bug-fix")));
    expect(res).toMatchObject({ success: true, label: { name: "bug-fix", issueCount: 2 } });
    expect([await labelsOf(one), await labelsOf(two)]).toEqual([["bug-fix"], ["bug-fix"]]);
    expect(await usage()).toEqual(["bug-fix 2", "ui 1"]);
    const last = await prisma.activityLog.findMany({ where: { issueId: one }, orderBy: { action: "asc" } });
    expect(last.map((l) => `${l.action} ${l.newValue}`).sort()).toEqual(["LABEL_ADDED bug-fix", "LABEL_ADDED bugfix", "LABEL_REMOVED bugfix"]);
  });

  it("only merge with another label of the same project", async () => {
    const other = await makeIssue("S-1");
    await ada(() => addIssueLabel(other, "elsewhere"));
    for (const into of ["elsewhere", "ui"]) {
      expect(await ada(async () => mergeLabels(await labelId("ui"), await labelId(into)))).toMatchObject({ success: false });
    }
    expect(await labelsOf(three)).toEqual(["ui"]);
  });

  it("are deleted from every issue, by project administrators only", async () => {
    const id = await labelId("bugfix");
    for (const work of [() => deleteLabel(id), () => renameLabel(id, "x"), () => mergeLabels(id, id)]) {
      expect(await as("sam", work as () => Promise<{ success: boolean }>)).toMatchObject({ success: false, error: expect.stringContaining("role does not allow") });
    }
    expect(await ada(() => deleteLabel(id))).toMatchObject({ success: true });
    expect([await labelsOf(one), await labelsOf(two)]).toEqual([[], ["bug-fix"]]);
  });
});

describe("done issues on a Kanban board", () => {
  const ago = (days: number) => new Date(Date.now() - days * DAY);
  const moved = (issueId: string, days: number) =>
    prisma.activityLog.create({
      data: { issueId, userId: ids.ada, action: "STATUS_CHANGED", field: "status", newValue: "DONE", createdAt: ago(days) },
    });
  const board = async (key: string, options = {}) => {
    const b = (await ada(() => getBoardIssues(ids[key], null, options)))!;
    return { keys: b.issues.map((i) => i.key).sort(), hidden: b.hiddenDone, total: b.total };
  };
  beforeEach(async () => {
    await prisma.project.updateMany({ data: { hideDoneAfterDays: 14 } });
    for (const k of ["K", "S"]) {
      await makeIssue(`${k}-1`, { createdAt: ago(90) });
      await moved(await makeIssue(`${k}-2`, { createdAt: ago(90), status: "DONE" }), 20);
      await moved(await makeIssue(`${k}-3`, { createdAt: ago(90), status: "DONE" }), 3);
      await makeIssue(`${k}-4`, { createdAt: ago(1), status: "DONE" });
      // Edited today, but done long ago.
      await makeIssue(`${k}-5`, { createdAt: ago(90), status: "DONE", title: "Edited" });
    }
  });

  it("go once they've been done long enough, and come back when asked for", async () => {
    expect(await board("K")).toEqual({ keys: ["K-1", "K-3", "K-4"], hidden: 2, total: 3 });
    expect(await board("K", { withOldDone: true })).toEqual({ keys: ["K-1", "K-2", "K-3", "K-4", "K-5"], hidden: 2, total: 5 });
    expect((await board("S")).keys).toHaveLength(5);
  });

  it("stay for as long as the project says", async () => {
    await ada(() => updateProject(ids.K, { hideDoneAfterDays: 2 }));
    expect((await board("K")).keys).toEqual(["K-1", "K-4"]);
    await ada(() => updateProject(ids.K, { hideDoneAfterDays: null }));
    expect(await board("K")).toMatchObject({ hidden: 0, total: 5 });
    for (const bad of [0, -3, 1.5, 99999]) {
      expect(await ada(() => updateProject(ids.K, { hideDoneAfterDays: bad }))).toMatchObject({ success: false });
    }
  });

  it("show again when they're reopened and finished anew", async () => {
    const { id } = await prisma.issue.findUniqueOrThrow({ where: { key: "K-5" } });
    await ada(() => updateIssue(id, { status: "TODO" }));
    await ada(() => updateIssue(id, { status: "DONE" }));
    expect((await board("K")).keys).toContain("K-5");
  });
});

describe("searching custom fields", () => {
  const search = async (tql: string) => {
    const res = await ada(() => getPaginatedIssues({ tql }));
    return "error" in res && res.error ? res.error : res.issues.map((i: { key: string }) => i.key).sort();
  };
  const field = async (key: string, name: string, type: string, options?: string[]) => {
    const res = await ada(() => createCustomField({ projectId: ids[key], name, type: type as never, options }));
    if (!res.success) throw new Error(res.error);
    return res.field.id;
  };
  const set = (issueId: string, fieldId: string, value: string) => ada(() => setIssueCustomFieldValue(issueId, fieldId, value));
  let one: string, two: string, three: string;
  beforeEach(async () => {
    [one, two, three] = [await makeIssue("K-1"), await makeIssue("K-2"), await makeIssue("K-3")];
  });

  it("finds text by value or part of it, and whether it's set", async () => {
    const customer = await field("K", "Big Customer", "TEXT");
    await set(one, customer, "Acme Ltd");
    await set(two, customer, "Globex");
    await makeIssue("S-1");
    expect(await search('cf[Big Customer] = "Acme Ltd"')).toEqual(["K-1"]);
    expect(await search('cf[big customer] ~ "acme"')).toEqual(["K-1"]);
    expect(await search('cf[Big Customer] != "Globex"')).toEqual(["K-1"]);
    expect(await search('cf[Big Customer] in ("Globex", "Acme Ltd")')).toEqual(["K-1", "K-2"]);
    expect(await search("cf[Big Customer] is not EMPTY")).toEqual(["K-1", "K-2"]);
    // Not S-1: its project has no such field.
    expect(await search("cf[Big Customer] is EMPTY")).toEqual(["K-3"]);
    expect(await search('NOT cf[Big Customer] = "Globex" AND project = K')).toEqual(["K-1", "K-3"]);
  });

  it("compares numbers as numbers and dates as dates", async () => {
    const [budget, due] = [await field("K", "Budget", "NUMBER"), await field("K", "Review", "DATE")];
    await set(one, budget, "9");
    await set(two, budget, "10.5");
    await set(three, budget, "-200");
    expect(await search("cf[Budget] > 9")).toEqual(["K-2"]);
    expect(await search("cf[Budget] <= 9.0")).toEqual(["K-1", "K-3"]);
    expect(await search("cf[Budget] = 10.50")).toEqual(["K-2"]);
    expect(await search("cf[Budget] != 9")).toEqual(["K-2", "K-3"]);
    await set(one, due, "2020-01-31");
    await set(two, due, "2999-01-01");
    expect(await search("cf[Review] < now()")).toEqual(["K-1"]);
    expect(await search('cf[Review] >= "2020-01-31"')).toEqual(["K-1", "K-2"]);
    expect(await search("cf[Review] = 2020-01-31")).toEqual(["K-1"]);
  });

  it("knows options in any case, lists and checkboxes", async () => {
    const [tier, teams, urgent] = [
      await field("K", "Tier", "SELECT", ["Gold", "Silver"]),
      await field("K", "Teams", "MULTI_SELECT", ["Web", "Web Ops"]),
      await field("K", "Urgent", "CHECKBOX"),
    ];
    await set(one, tier, "Gold");
    await set(one, teams, '["Web"]');
    await set(two, teams, '["Web Ops"]');
    await set(one, urgent, "true");
    await set(two, urgent, "false");
    expect(await search("cf[Tier] = gold")).toEqual(["K-1"]);
    expect(await search("cf[Teams] = web")).toEqual(["K-1"]);
    expect(await search('cf[Teams] in ("Web", "Web Ops")')).toEqual(["K-1", "K-2"]);
    expect(await search("cf[Teams] != Web")).toEqual(["K-2"]);
    expect(await search("cf[Urgent] = true")).toEqual(["K-1"]);
    // Never touched is not ticked.
    expect(await search("cf[Urgent] = false")).toEqual(["K-2", "K-3"]);
    expect(await search("cf[Urgent] != true")).toEqual(["K-2", "K-3"]);
  });

  it("covers every project that has a field of the name, whatever its type", async () => {
    const other = await makeIssue("S-1");
    await set(one, await field("K", "Size", "NUMBER"), "5");
    await set(other, await field("S", "size", "TEXT"), "5");
    expect(await search("cf[Size] = 5")).toEqual(["K-1", "S-1"]);
    expect(await search("cf[Size] > 4")).toEqual(["K-1"]);
  });

  it("refuses a name or comparison that means nothing, in searches and webhook filters", async () => {
    await field("K", "Customer", "TEXT");
    expect(await search("cf[Custmer] = Acme")).toBe('There\'s no custom field called "Custmer".');
    expect(await search("cf[Customer] > 4")).toContain("Not understood");
    expect(await search("Customer = Acme")).toContain("written cf[Name]");
    const hook = (jqlFilter: string) =>
      ada(() => createWebhook({ name: "h", url: "https://1.1.1.1/", events: ["issue:created"], projectId: ids.K, jqlFilter }));
    expect(await hook("cf[Custmer] = Acme")).toMatchObject({ success: false, error: expect.stringContaining("Custmer") });
    expect(await hook("cf[Customer] = Acme")).toMatchObject({ success: true });
  });

  it("finds numbers saved before they were comparable, and in a field that became one", async () => {
    const [old, text] = [await field("K", "Old", "NUMBER"), await field("K", "Text", "TEXT")];
    await prisma.customFieldValue.createMany({
      data: [
        { issueId: one, customFieldId: old, value: "12" },
        { issueId: two, customFieldId: old, value: "a dozen" },
        { issueId: three, customFieldId: text, value: "12" },
      ],
    });
    expect(await search("cf[Old] > 9")).toEqual([]);
    await fillNumberValues();
    expect(await search("cf[Old] > 9")).toEqual(["K-1"]);
    await ada(() => updateCustomField(text, { type: "NUMBER" }));
    expect(await search("cf[Text] > 9")).toEqual(["K-3"]);
  });
});
