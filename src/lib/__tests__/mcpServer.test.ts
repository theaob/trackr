import { execFileSync } from "child_process";
import fs from "fs";
import path from "path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Drives the real /api/mcp handler with the official MCP client, against a
// throwaway database. The session module is not mocked: with no cookie, every
// action has to take its user from the token.
const dbFile = vi.hoisted(() => {
  const file = `${process.env.TMPDIR || "/tmp"}/tamam-mcp-${process.pid}-${Date.now()}.db`;
  process.env.DATABASE_URL = `file:${file}`;
  return file;
});
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => undefined }),
  headers: async () => new Headers(),
}));

import { POST } from "@/app/api/mcp/route";
import prisma from "@/lib/db";
import { runAsUser } from "@/lib/auth/actingUser";
import { getCurrentUser } from "@/lib/auth/session";
import { createPersonalAccessToken } from "@/lib/actions/tokens";

const ids: Record<string, string> = {};
const clients: Client[] = [];

async function tokenFor(name: string, canWrite?: boolean) {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: ids[name] } });
  const made = await runAsUser(user, () => createPersonalAccessToken({ name: "test", expirationDays: null, canWrite }));
  if (!made.success || !made.token) throw new Error("could not mint token");
  return made.token;
}

async function connect(token: string) {
  const client = new Client({ name: "test", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("http://localhost/api/mcp"), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
      fetch: async (url, init) =>
        // As Next answers for a method the route doesn't export.
        init?.method === "POST" ? POST(new NextRequest(url, init as never)) : new Response(null, { status: 405 }),
    })
  );
  clients.push(client);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content as { text: string }[])[0].text;
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    data = { error: text };
  }
  return { data, isError: result.isError === true };
}

const assigneeOf = async (key: string) =>
  (await prisma.issue.findUniqueOrThrow({ where: { key }, select: { assigneeId: true } })).assigneeId;

beforeAll(async () => {
  execFileSync(
    process.execPath,
    [path.resolve("node_modules/prisma/build/index.js"), "db", "push", "--skip-generate"],
    { env: { ...process.env, DATABASE_URL: `file:${dbFile}` }, stdio: "ignore" }
  );
  for (const [id, name] of [
    ["ada", "Ada Lovelace"],
    ["sam", "Sam Stone"],
    ["samira", "Sam Rivers"],
    ["vic", "Vic Viewer"],
    ["olga", "Olga Outside"],
  ]) {
    ids[id] = (await prisma.user.create({ data: { name, email: `${id}@team.dev` } })).id;
  }
  const apollo = await prisma.project.create({ data: { name: "Apollo", key: "APOLLO", leadId: ids.ada, issueCounter: 3 } });
  const secret = await prisma.project.create({ data: { name: "Secret", key: "SECRET", leadId: ids.olga } });
  const open = await prisma.project.create({
    data: { name: "Open", key: "OPEN", leadId: ids.ada, allowAnonymousViewers: true },
  });
  Object.assign(ids, { apollo: apollo.id, secret: secret.id, open: open.id });
  await prisma.projectMember.createMany({
    data: [
      { projectId: apollo.id, userId: ids.ada, role: "ADMIN" },
      { projectId: apollo.id, userId: ids.sam, role: "MEMBER" },
      { projectId: apollo.id, userId: ids.samira, role: "MEMBER" },
      { projectId: apollo.id, userId: ids.vic, role: "VIEWER" },
      { projectId: secret.id, userId: ids.olga, role: "ADMIN" },
      { projectId: open.id, userId: ids.ada, role: "ADMIN" },
    ],
  });
  ids.sprint = (await prisma.sprint.create({ data: { name: "Sprint 1", status: "ACTIVE", projectId: ids.apollo } })).id;
  ids.oldSprint = (await prisma.sprint.create({ data: { name: "Sprint 0", status: "COMPLETED", projectId: ids.apollo } })).id;
});

beforeEach(async () => {
  await prisma.issue.deleteMany({});
  await prisma.notification.deleteMany({});
  await prisma.version.deleteMany({});
  const issue = (key: string, projectId: string, extra = {}) =>
    prisma.issue.create({ data: { key, title: `Title ${key}`, projectId, status: "BACKLOG", reporterId: ids.ada, ...extra } });
  await issue("APOLLO-1", ids.apollo, { storyPoints: 5, assigneeId: ids.samira });
  await issue("APOLLO-2", ids.apollo);
  await issue("APOLLO-3", ids.apollo, { status: "DONE", assigneeId: ids.samira });
  await issue("SECRET-1", ids.secret);
  await issue("OPEN-1", ids.open, { assigneeId: ids.ada });
});

afterAll(async () => {
  for (const client of clients) await client.close();
  await prisma.$disconnect();
  for (const f of [dbFile, `${dbFile}-journal`]) fs.rmSync(f, { force: true });
});

describe("MCP access", () => {
  const post = (headers: Record<string, string>) =>
    POST(
      new NextRequest("http://localhost/api/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      })
    );

  it("refuses a request without a valid token, whatever cookie it has", async () => {
    for (const headers of [{}, { cookie: "tamam_session=x" }, { authorization: "Bearer tamam_pat_nope" }] as Record<string, string>[]) {
      const res = await post(headers);
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toBe("Bearer");
    }
  });

  it("refuses a revoked token", async () => {
    const token = await tokenFor("ada", true);
    expect((await post({ authorization: `Bearer ${token}` })).status).toBe(200);
    await prisma.personalAccessToken.updateMany({ where: { userId: ids.ada }, data: { revokedAt: new Date() } });
    expect((await post({ authorization: `Bearer ${token}` })).status).toBe(401);
  });

  it("gives a token no write tools unless it was made with write access", async () => {
    const client = await connect(await tokenFor("ada"));
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names.sort()).toEqual(["get_issue", "get_project", "list_projects", "search_issues"]);
    expect(client.getInstructions()).toContain("read-only");

    const res = await call(client, "assign_issues", { issues: ["APOLLO-2"], assignee: "me" });
    expect(res.isError).toBe(true);
    expect(await assigneeOf("APOLLO-2")).toBeNull();
  });

  it("keeps simultaneous requests to their own users", async () => {
    const seen = await Promise.all(
      ["ada", "sam", "olga"].map((name) =>
        runAsUser({ id: ids[name] } as never, async () => {
          await new Promise((r) => setTimeout(r, 5));
          return (await getCurrentUser())?.id;
        })
      )
    );
    expect(seen).toEqual([ids.ada, ids.sam, ids.olga]);
    expect(await getCurrentUser()).toBeNull();
  });
});

describe("MCP reading", () => {
  it("lists only projects the user can see", async () => {
    const client = await connect(await tokenFor("sam"));
    const { data } = await call(client, "list_projects");
    expect(data.projects.map((p: any) => p.key)).toEqual(["APOLLO", "OPEN"]);
    for (const [tool, args] of [
      ["get_project", { project: "SECRET" }],
      ["get_issue", { issue: "SECRET-1" }],
      ["search_issues", { project: "SECRET" }],
    ] as const) {
      expect((await call(client, tool, args)).isError, tool).toBe(true);
    }
    const search = await call(client, "search_issues", { tql: "project = SECRET OR type = TASK" });
    expect(JSON.stringify(search.data)).not.toContain("SECRET-1");
  });

  it("shows who can take work and how much they have open", async () => {
    const client = await connect(await tokenFor("sam"));
    const { data } = await call(client, "get_project", { project: "apollo" });
    const person = (id: string) => data.people.find((p: any) => p.id === ids[id]);
    expect(data.people).toHaveLength(4);
    expect(person("samira")).toMatchObject({ openIssues: 1, openStoryPoints: 5, projectRole: "MEMBER" });
    expect(person("ada")).toMatchObject({ isLead: true, openIssues: 0 });
    expect(data.unassigned.openIssues).toBe(1);
    expect(data.sprints.map((s: any) => s.name)).toEqual(["Sprint 1"]);
  });

  it("keeps a public project's emails from people outside its team", async () => {
    const client = await connect(await tokenFor("olga"));
    const project = await call(client, "get_project", { project: "OPEN" });
    const issue = await call(client, "get_issue", { issue: "OPEN-1" });
    expect(project.isError || issue.isError).toBe(false);
    expect(JSON.stringify([project.data, issue.data])).not.toContain("@team.dev");
  });

  it("searches with TQL, and refuses a query it would only half apply", async () => {
    const client = await connect(await tokenFor("sam"));
    const found = await call(client, "search_issues", { tql: 'project = APOLLO AND assignee IS EMPTY AND status != "DONE"' });
    expect(found.data.issues.map((i: any) => i.key)).toEqual(["APOLLO-2"]);
    const typo = await call(client, "search_issues", { tql: "asignee IS EMPTY" });
    expect(typo.isError).toBe(true);
    expect(typo.data.error).toContain("asignee");
  });
});

describe("MCP assigning", () => {
  it("assigns issues, tells the person, and records who did it", async () => {
    const client = await connect(await tokenFor("ada", true));
    const res = await call(client, "assign_issues", { issues: ["apollo-1", "APOLLO-2"], assignee: "sam stone" });
    expect(res.isError).toBe(false);
    expect(res.data).toMatchObject({ assigned: 2, failed: 0 });
    expect(res.data.results[0]).toMatchObject({ previousAssignee: "Sam Rivers", assignee: "Sam Stone", changed: true });
    expect(await assigneeOf("APOLLO-1")).toBe(ids.sam);

    const notices = await prisma.notification.findMany({ where: { userId: ids.sam } });
    expect(notices.map((n) => n.title).sort()).toEqual(["You were assigned to APOLLO-1", "You were assigned to APOLLO-2"]);
    const log = await prisma.activityLog.findFirstOrThrow({ where: { issue: { key: "APOLLO-2" } } });
    expect(log).toMatchObject({ userId: ids.ada, action: "ASSIGNMENT_CHANGED", newValue: ids.sam });
  });

  it("takes an email, an id or 'me', and null to unassign", async () => {
    const client = await connect(await tokenFor("ada", true));
    for (const [assignee, expected] of [
      ["SAM@team.dev", ids.sam],
      [ids.samira, ids.samira],
      ["me", ids.ada],
      ["rivers", ids.samira],
      [null, null],
    ]) {
      await call(client, "assign_issues", { issues: ["APOLLO-2"], assignee });
      expect(await assigneeOf("APOLLO-2"), String(assignee)).toBe(expected);
    }
  });

  it("asks rather than guessing between two people, and names who is there", async () => {
    const client = await connect(await tokenFor("ada", true));
    const unclear = await call(client, "assign_issues", { issues: ["APOLLO-2"], assignee: "Sam" });
    expect(unclear.isError).toBe(true);
    expect(unclear.data.results[0].error).toMatch(/Sam Rivers.*Sam Stone/);
    const outsider = await call(client, "assign_issues", { issues: ["APOLLO-2"], assignee: "Olga" });
    expect(outsider.data.results[0].error).toContain("Ada Lovelace");
    expect(await assigneeOf("APOLLO-2")).toBeNull();
  });

  it("reports each issue on its own, and leaves an unchanged one alone", async () => {
    const client = await connect(await tokenFor("ada", true));
    const res = await call(client, "assign_issues", {
      issues: ["APOLLO-1", "SECRET-1", "APOLLO-2"],
      assignee: ids.samira,
    });
    expect(res.isError).toBe(false);
    expect(res.data).toMatchObject({ assigned: 2, failed: 1 });
    expect(res.data.results.map((r: any) => r.changed ?? r.error)).toEqual([false, 'No issue "SECRET-1".', true]);
    expect(await prisma.notification.count({ where: { userId: ids.samira } })).toBe(1);
  });

  it("gives a viewer's token nothing the viewer couldn't do", async () => {
    const client = await connect(await tokenFor("vic", true));
    for (const [tool, args] of [
      ["assign_issues", { issues: ["APOLLO-2"], assignee: "me" }],
      ["update_issue", { issue: "APOLLO-2", title: "Mine" }],
      ["add_comment", { issue: "APOLLO-2", text: "Hi" }],
      ["create_issue", { project: "APOLLO", title: "New" }],
      ["create_version", { project: "APOLLO", name: "9.0" }],
      ["update_version", { project: "APOLLO", version: "9.0", name: "9.1" }],
      ["release_version", { project: "APOLLO", version: "9.0" }],
    ] as const) {
      const res = await call(client, tool, args);
      expect(res.isError, tool).toBe(true);
      expect(JSON.stringify(res.data), tool).toContain("role does not allow");
    }
    expect(await prisma.issue.count({ where: { projectId: ids.apollo } })).toBe(3);
  });
});

describe("MCP creating and editing", () => {
  it("has to give a required custom field, by name", async () => {
    const client = await connect(await tokenFor("ada", true));
    const field = await prisma.customField.create({
      data: { name: "Customer", type: "SELECT", options: JSON.stringify(["Acme", "Initech"]), required: true, projectId: ids.apollo },
    });
    try {
      const ask = (custom_fields?: object) => call(client, "create_issue", { project: "APOLLO", title: "For a customer", custom_fields });
      expect((await call(client, "get_project", { project: "APOLLO" })).data.customFields).toEqual([
        { name: "Customer", type: "SELECT", required: true, options: ["Acme", "Initech"] },
      ]);
      expect((await ask()).data.error).toContain('"Customer" is required');
      expect((await ask({ Customer: "Globex" })).data.error).toContain("one of: Acme, Initech");
      expect((await ask({ Colour: "red" })).data.error).toContain('No custom field "Colour"');
      const { data } = await ask({ customer: "acme" });
      const saved = await prisma.customFieldValue.findFirst({ where: { issue: { key: data.key } } });
      expect(saved?.value).toBe("Acme");
    } finally {
      await prisma.customField.delete({ where: { id: field.id } });
    }
  });

  it("creates an assigned issue in the active sprint", async () => {
    const client = await connect(await tokenFor("ada", true));
    const { data } = await call(client, "create_issue", {
      project: "APOLLO",
      title: "Fix login",
      type: "BUG",
      assignee: "Sam Stone",
      sprint: "active",
      parent: "APOLLO-1",
      due_date: "2027-02-28",
    });
    const made = await prisma.issue.findUniqueOrThrow({ where: { key: data.key } });
    expect(made).toMatchObject({ type: "BUG", status: "TODO", assigneeId: ids.sam, sprintId: ids.sprint, reporterId: ids.ada });
    expect(made.dueDate?.toISOString()).toBe("2027-02-28T00:00:00.000Z");
  });

  it("changes only the fields given, and clears the ones set to null", async () => {
    await prisma.issue.update({ where: { key: "APOLLO-1" }, data: { description: "Keep", dueDate: new Date("2027-01-01") } });
    const client = await connect(await tokenFor("ada", true));
    const res = await call(client, "update_issue", { issue: "APOLLO-1", priority: "HIGH", due_date: null, sprint: "Sprint 1" });
    expect(res.data.updated.sort()).toEqual(["due_date", "priority", "sprint"]);
    // Joining a sprint takes it out of the backlog, as in the issue view.
    expect(await prisma.issue.findUniqueOrThrow({ where: { key: "APOLLO-1" } })).toMatchObject({
      priority: "HIGH",
      dueDate: null,
      sprintId: ids.sprint,
      status: "TODO",
      description: "Keep",
      storyPoints: 5,
      assigneeId: ids.samira,
    });
  });

  it("keeps to the workflow and to open sprints, real dates and known statuses", async () => {
    const client = await connect(await tokenFor("ada", true));
    await call(client, "get_project", { project: "APOLLO" });
    const status = async (name: string) =>
      (await prisma.workflowStatus.findFirstOrThrow({ where: { projectId: ids.apollo, name } })).id;
    await prisma.workflowTransition.deleteMany({
      where: { projectId: ids.apollo, fromId: await status("BACKLOG"), toId: await status("DONE") },
    });
    for (const change of [{ status: "done" }, { status: "Nope" }, { sprint: "Sprint 0" }, { due_date: "2027-02-30" }, {}]) {
      const res = await call(client, "update_issue", { issue: "APOLLO-2", ...change });
      expect(res.isError, JSON.stringify(change)).toBe(true);
    }
    const { data } = await call(client, "get_issue", { issue: "APOLLO-2" });
    expect(data).toMatchObject({ status: "BACKLOG", sprint: null, dueDate: null });
    expect(data.canMoveTo).not.toContain("DONE");
  });

  it("comments in the user's name", async () => {
    const client = await connect(await tokenFor("sam", true));
    await call(client, "add_comment", { issue: "APOLLO-1", text: "On it, @[Ada Lovelace]" });
    const { data } = await call(client, "get_issue", { issue: "APOLLO-1" });
    expect(data.latestComments).toMatchObject([{ author: "Sam Stone", text: "On it, @[Ada Lovelace]" }]);
    expect(await prisma.notification.count({ where: { userId: ids.ada } })).toBe(1);
  });
});

describe("MCP versions", () => {
  const versionOf = async (key: string) =>
    (await prisma.issue.findUniqueOrThrow({ where: { key }, select: { version: { select: { name: true } } } })).version?.name ?? null;

  it("plans one, with its dates and issues", async () => {
    const client = await connect(await tokenFor("ada", true));
    const { data } = await call(client, "create_version", {
      project: "apollo",
      name: " 2.0 ",
      description: "The big one",
      start_date: "2027-01-10",
      release_date: "2027-02-28",
      issues: ["APOLLO-1", "apollo-3"],
    });
    expect(data).toMatchObject({
      name: "2.0",
      status: "UNRELEASED",
      startDate: "2027-01-10",
      releaseDate: "2027-02-28",
      issues: ["APOLLO-1", "APOLLO-3"],
      path: "/projects/APOLLO/releases",
    });
    expect(await versionOf("APOLLO-1")).toBe("2.0");
    expect((await call(client, "get_project", { project: "APOLLO" })).data.versions).toMatchObject([
      { name: "2.0", issues: 2, unfinishedIssues: 1 },
    ]);
  });

  it("creates nothing when the name is taken, or an issue is another project's or out of sight", async () => {
    const client = await connect(await tokenFor("ada", true));
    await call(client, "create_version", { project: "APOLLO", name: "2.0" });
    for (const [args, why] of [
      [{ name: "2.0 " }, "already a version"],
      [{ name: "  " }, ""],
      [{ name: "3.0", issues: ["APOLLO-1", "OPEN-1"] }, "OPEN-1 isn't in APOLLO"],
      [{ name: "3.0", issues: ["SECRET-1"] }, 'No issue \\"SECRET-1'],
    ] as const) {
      const res = await call(client, "create_version", { project: "APOLLO", ...args });
      expect(res.isError).toBe(true);
      expect(JSON.stringify(res.data)).toContain(why);
    }
    expect(await prisma.version.count()).toBe(1);
    expect(await versionOf("APOLLO-1")).toBeNull();
  });

  it("changes only what's given, and adds issues without dropping the others", async () => {
    const client = await connect(await tokenFor("ada", true));
    await call(client, "create_version", { project: "APOLLO", name: "2.0", description: "Keep", release_date: "2027-02-28", issues: ["APOLLO-1"] });
    const { data } = await call(client, "update_version", {
      project: "APOLLO",
      version: "2.0",
      name: "2.1",
      release_date: null,
      add_issues: ["APOLLO-2"],
    });
    expect(data).toMatchObject({ name: "2.1", releaseDate: null, addedIssues: ["APOLLO-2"] });
    expect(await prisma.version.findFirst()).toMatchObject({ name: "2.1", description: "Keep" });
    expect([await versionOf("APOLLO-1"), await versionOf("APOLLO-2")]).toEqual(["2.1", "2.1"]);
    expect((await call(client, "update_version", { project: "APOLLO", version: "2.1" })).isError).toBe(true);
  });

  it("asks about unfinished issues before releasing, then does as told", async () => {
    const client = await connect(await tokenFor("ada", true));
    const release = (args: object) => call(client, "release_version", { project: "APOLLO", ...args });
    await call(client, "create_version", { project: "APOLLO", name: "1.0", issues: ["APOLLO-1", "APOLLO-3"] });
    await call(client, "create_version", { project: "APOLLO", name: "1.1" });

    const asked = await release({ version: "1.0" });
    expect(asked.isError).toBe(true);
    expect(asked.data.unfinished).toMatchObject([{ key: "APOLLO-1" }]);
    expect((await release({ version: "1.0", move_unfinished_to: "1.0" })).isError).toBe(true);
    expect(await prisma.version.count({ where: { status: "RELEASED" } })).toBe(0);

    const { data } = await release({ version: "1.0", move_unfinished_to: "1.1", release_date: "2027-01-05" });
    expect(data).toMatchObject({ name: "1.0", status: "RELEASED", releaseDate: "2027-01-05", unfinishedIssues: ["APOLLO-1"] });
    expect([await versionOf("APOLLO-1"), await versionOf("APOLLO-3")]).toEqual(["1.1", "1.0"]);
    expect((await release({ version: "1.0" })).data.error).toContain('No unreleased version "1.0"');

    expect((await release({ version: "1.1", unfinished: "remove" })).data.status).toBe("RELEASED");
    expect(await versionOf("APOLLO-1")).toBeNull();
  });
});
