import { execFileSync } from "child_process";
import fs from "fs";
import path from "path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Drives the real /api/mcp handler with the official MCP client, against a
// throwaway database. The session module is not mocked: with no cookie, every
// action has to take its user from the token.
const dbFile = vi.hoisted(() => {
  const file = `${process.env.TMPDIR || "/tmp"}/tamam-mcp-${process.pid}-${Date.now()}.db`;
  process.env.DATABASE_URL = `file:${file}`;
  process.env.TAMAM_DATA_DIR = `${file}-data`;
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
import { PUT } from "@/app/api/v1/uploads/[id]/route";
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
  for (const f of [dbFile, `${dbFile}-journal`, `${dbFile}-data`]) fs.rmSync(f, { recursive: true, force: true });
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
    expect(names.sort()).toEqual([
      "get_inbox",
      "get_issue",
      "get_issue_history",
      "get_project",
      "get_report",
      "get_sprint",
      "get_version",
      "list_projects",
      "list_versions",
      "search_issues",
    ]);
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
    expect(notices.map((n) => [n.title, n.message])).toEqual([["You were assigned to 2 issues", "APOLLO-1, APOLLO-2"]]);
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
      ["update_issues", { issues: ["APOLLO-2"], priority: "HIGH" }],
      ["copy_issues", { issues: ["APOLLO-2"], to_project: "APOLLO" }],
      ["move_issues", { issues: ["APOLLO-2"], to_project: "APOLLO" }],
      ["attach_image", { issue: "APOLLO-2" }],
      ["link_issues", { issue: "APOLLO-1", type: "blocks", other: "APOLLO-2" }],
      ["log_work", { issue: "APOLLO-2", time: "1h" }],
      ["create_sprint", { project: "APOLLO", name: "Mine" }],
      ["update_sprint", { project: "APOLLO", sprint: "active", goal: "Mine" }],
      ["start_sprint", { project: "APOLLO", sprint: "active" }],
      ["complete_sprint", { project: "APOLLO", move_unfinished_to: "backlog" }],
    ] as const) {
      const res = await call(client, tool, args);
      expect(res.isError, tool).toBe(true);
      expect(JSON.stringify(res.data), tool).toContain("role does not allow");
    }
    expect(await prisma.issue.count({ where: { projectId: ids.apollo } })).toBe(3);
  });
});

describe("MCP images", () => {
  const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
  const attachments = () => prisma.attachment.findMany({ where: { issue: { key: "APOLLO-2" } } });
  const send = async (uploadUrl: string, body: Buffer) => {
    const url = new URL(uploadUrl);
    const id = url.pathname.split("/").pop()!;
    const res = await PUT(new NextRequest(url, { method: "PUT", body: new Uint8Array(body) }), { params: Promise.resolve({ id }) });
    return { status: res.status, data: await res.json() };
  };

  it("arrive as base64, and are recorded like any attachment", async () => {
    const client = await connect(await tokenFor("ada", true));
    const { data, isError } = await call(client, "attach_image", { issue: "APOLLO-2", data: PNG.toString("base64"), file_name: "login error" });
    expect(isError).toBe(false);
    const [saved] = await attachments();
    expect(saved).toMatchObject({ fileName: "login error.png", mimeType: "image/png", size: PNG.length, uploadedById: ids.ada });
    expect(data.attachment.markdown).toBe(`![login error.png](/api/v1/attachments/${saved.id})`);
    expect(await prisma.activityLog.count({ where: { action: "ATTACHED", issue: { key: "APOLLO-2" } } })).toBe(1);
  });

  it("arrive from a file through a link that works once", async () => {
    const client = await connect(await tokenFor("ada", true));
    const { data } = await call(client, "attach_image", { issue: "APOLLO-2", file_name: "shot.png" });
    expect(data).toMatchObject({ attached: false, next: expect.stringContaining(data.uploadUrl) });
    expect(data.uploadUrl).toMatch(/^http:\/\/localhost\/api\/v1\/uploads\/[\w-]{32}$/);
    expect(await attachments()).toHaveLength(0);

    // A mistake doesn't use the link up.
    expect(await send(data.uploadUrl, Buffer.from("<svg onload=alert(1)>"))).toMatchObject({ status: 400, data: { error: expect.stringContaining("PNG") } });
    expect(await send(data.uploadUrl, PNG)).toMatchObject({ status: 201, data: { issue: "APOLLO-2", attachment: { fileName: "shot.png" } } });
    expect((await send(data.uploadUrl, PNG)).status).toBe(404);
    expect(await attachments()).toHaveLength(1);
  });

  it("can't be sent once the token is revoked, or the person may no longer add to the issue", async () => {
    const client = await connect(await tokenFor("sam", true));
    const link = async () => (await call(client, "attach_image", { issue: "APOLLO-2" })).data.uploadUrl as string;
    const [first, second] = [await link(), await link()];
    const member = { projectId_userId: { projectId: ids.apollo, userId: ids.sam } };
    const { role } = await prisma.projectMember.findUniqueOrThrow({ where: member });
    await prisma.projectMember.update({ where: member, data: { role: "VIEWER" } });
    expect(await send(first, PNG)).toMatchObject({ status: 400, data: { error: expect.stringContaining("role does not allow") } });
    await prisma.projectMember.update({ where: member, data: { role } });
    await prisma.personalAccessToken.updateMany({ where: { userId: ids.sam }, data: { revokedAt: new Date() } });
    expect((await send(second, PNG)).status).toBe(404);
    expect(await attachments()).toHaveLength(0);
  });

  it("have to be images, from one place, and not from inside the network", async () => {
    const client = await connect(await tokenFor("ada", true));
    for (const [args, error] of [
      [{ data: Buffer.from("hello").toString("base64") }, "isn't a PNG"],
      [{ data: "not base64!" }, "valid base64"],
      [{ data: "aGk=", url: "https://example.com/a.png" }, "not both"],
      [{ url: "http://127.0.0.1:1/a.png" }, "private network"],
      [{ url: "http://[::ffff:127.0.0.1]:1/a.png" }, "private network"],
      [{ url: "file:///etc/passwd" }, "https://"],
    ] as const) {
      const res = await call(client, "attach_image", { issue: "APOLLO-2", ...args });
      expect(res.isError, error).toBe(true);
      expect(res.data.error).toContain(error);
    }
    expect((await call(client, "attach_image", { issue: "SECRET-1" })).isError).toBe(true);
    expect(await attachments()).toHaveLength(0);
  });
});

describe("MCP and archived projects", () => {
  afterEach(() => prisma.project.update({ where: { id: ids.apollo }, data: { archivedAt: null } }));

  it("reads them by name, leaves them out otherwise, and changes nothing in them", async () => {
    const client = await connect(await tokenFor("ada", true));
    await prisma.project.update({ where: { id: ids.apollo }, data: { archivedAt: new Date() } });

    expect((await call(client, "list_projects")).data.projects.map((p: { key: string }) => p.key)).toEqual(["OPEN"]);
    expect((await call(client, "get_project", { project: "APOLLO" })).data.archived).toContain("Read-only");
    expect((await call(client, "search_issues")).data.total).toBe(1);
    expect((await call(client, "search_issues", { project: "APOLLO" })).data.total).toBe(3);
    expect((await call(client, "search_issues", { tql: "project = APOLLO" })).data.total).toBe(3);

    for (const [tool, args] of [
      ["update_issue", { issue: "APOLLO-2", title: "Changed" }],
      ["assign_issues", { issues: ["APOLLO-2"], assignee: "me" }],
      ["create_issue", { project: "APOLLO", title: "New" }],
      ["add_comment", { issue: "APOLLO-2", text: "Hi" }],
      ["create_sprint", { project: "APOLLO", name: "S" }],
    ] as const) {
      const res = await call(client, tool, args);
      expect(res.isError, tool).toBe(true);
      expect(JSON.stringify(res.data), tool).toContain("archived");
    }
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

    expect((await release({ version: "1.1", unfinished: "keep", next_version: "1.0" })).data.error).toContain("already a version");
    const next = await release({ version: "1.1", move_unfinished_to: "1.2", next_version: "1.2" });
    expect(next.data).toMatchObject({ name: "1.1", status: "RELEASED", nextVersion: { name: "1.2", status: "UNRELEASED" } });
    expect(await versionOf("APOLLO-1")).toBe("1.2");
    expect((await release({ version: "1.0" })).data.error).toContain('No unreleased version "1.0"');

    expect((await release({ version: "1.2", unfinished: "remove" })).data.status).toBe("RELEASED");
    expect(await versionOf("APOLLO-1")).toBeNull();
  });
});

describe("MCP issue details", () => {
  it("sets labels, components, estimates and custom fields, and reads them back", async () => {
    await prisma.component.create({ data: { name: "Backend API", projectId: ids.apollo } });
    await prisma.label.create({ data: { name: "urgent", projectId: ids.apollo } });
    const field = await prisma.customField.create({
      data: { name: "Regions", type: "MULTI_SELECT", options: JSON.stringify(["EU", "US"]), projectId: ids.apollo },
    });
    const client = await connect(await tokenFor("ada", true));
    const made = await call(client, "create_issue", {
      project: "APOLLO",
      title: "Detailed",
      labels: ["Urgent", "new-one"],
      components: ["backend api"],
      estimate: "1d",
    });
    const key = made.data.key;
    await call(client, "update_issue", { issue: key, custom_fields: { regions: ["eu", "US"] } });
    expect((await call(client, "get_issue", { issue: key })).data).toMatchObject({
      labels: ["new-one", "urgent"],
      components: ["Backend API"],
      estimate: "1d",
      remainingEstimate: "1d",
      customFields: { Regions: ["EU", "US"] },
      watching: expect.any(Boolean),
    });
    expect((await call(client, "get_project", { project: "APOLLO" })).data).toMatchObject({
      components: [{ name: "Backend API", lead: null }],
      labels: ["new-one", "urgent"],
    });

    // One wrong name, and nothing else in the call is changed either.
    for (const wrong of [{ add_components: ["Nope"] }, { custom_fields: { Regions: ["Mars"] } }, { add_labels: ["two words"] }]) {
      expect((await call(client, "update_issue", { issue: key, title: "Changed", ...wrong })).isError).toBe(true);
    }
    const { data } = await call(client, "update_issue", {
      issue: key,
      remove_labels: ["URGENT"],
      remove_components: ["Backend API"],
      custom_fields: { Regions: null },
      estimate: null,
    });
    expect(data.title).toBe("Detailed");
    expect((await call(client, "get_issue", { issue: key })).data).toMatchObject({
      labels: ["new-one"],
      components: [],
      estimate: null,
      customFields: {},
    });

    await prisma.customField.update({ where: { id: field.id }, data: { required: true } });
    for (const blank of [null, [], ""]) {
      const res = await call(client, "update_issue", { issue: key, title: "Changed", custom_fields: { Regions: blank } });
      expect(res.data.error).toContain('"Regions" is required');
    }
    expect((await call(client, "get_issue", { issue: key })).data.title).toBe("Detailed");
    await prisma.customField.delete({ where: { id: field.id } });
  });

  it("makes one change to several issues, reporting each", async () => {
    const client = await connect(await tokenFor("ada", true));
    const { data, isError } = await call(client, "update_issues", {
      issues: ["APOLLO-1", "apollo-2", "APOLLO-1", "SECRET-1"],
      sprint: "active",
      priority: "HIGH",
      add_labels: ["batch"],
    });
    expect(isError).toBe(false);
    expect(data).toMatchObject({ updated: 2, failed: 1 });
    expect(data.results[2]).toEqual({ key: "SECRET-1", error: 'No issue "SECRET-1".' });
    expect(await prisma.issue.count({ where: { sprintId: ids.sprint, priority: "HIGH", status: "TODO" } })).toBe(2);
    expect((await call(client, "update_issues", { issues: ["APOLLO-1"] })).data.error).toBe("Nothing to change was given.");
  });

  it("links both ways round, and unlinks", async () => {
    const client = await connect(await tokenFor("ada", true));
    const link = (type: string) => call(client, "link_issues", { issue: "APOLLO-1", type, other: "APOLLO-2" });
    expect((await link("is_blocked_by")).data).toEqual({ issue: "APOLLO-1", link: "is blocked by", other: "APOLLO-2" });
    expect((await call(client, "get_issue", { issue: "APOLLO-2" })).data.links).toMatchObject([{ type: "blocks", key: "APOLLO-1" }]);
    expect((await link("is_blocked_by")).isError).toBe(true);
    expect((await call(client, "link_issues", { issue: "APOLLO-1", type: "blocks", other: "SECRET-1" })).isError).toBe(true);

    await link("relates_to");
    const unlink = (type?: string) => call(client, "unlink_issues", { issue: "APOLLO-1", other: "APOLLO-2", type });
    expect((await unlink()).data.error).toContain("is_blocked_by, relates_to");
    expect((await unlink("blocks")).isError).toBe(true);
    expect((await unlink("is_blocked_by")).data.removed).toBe("is blocked by");
    expect((await unlink()).data.removed).toBe("relates to");
    expect(await prisma.issueLink.count()).toBe(0);
  });

  it("logs work, off the remaining estimate", async () => {
    const client = await connect(await tokenFor("sam", true));
    await call(client, "update_issue", { issue: "APOLLO-1", estimate: "4h" });
    const { data } = await call(client, "log_work", { issue: "APOLLO-1", time: "1h 30m", date: "2027-01-04" });
    expect(data).toEqual({ issue: "APOLLO-1", logged: "1h 30m", date: "2027-01-04", remainingEstimate: "2h 30m" });
    for (const time of ["soon", "0m"]) expect((await call(client, "log_work", { issue: "APOLLO-1", time })).isError).toBe(true);
    expect((await call(client, "get_issue", { issue: "APOLLO-1" })).data.timeSpent).toBe("1h 30m");
  });

  it("watches or not, however often it's asked", async () => {
    const client = await connect(await tokenFor("vic", true));
    for (const watch of [true, true, false, false]) {
      await call(client, "watch_issue", { issue: "APOLLO-1", watch });
      expect(await prisma.watcher.count({ where: { userId: ids.vic } })).toBe(watch ? 1 : 0);
    }
  });

  it("edits only the user's own comments, even for a project admin", async () => {
    const [ada, sam] = [await connect(await tokenFor("ada", true)), await connect(await tokenFor("sam", true))];
    const { id } = (await call(sam, "add_comment", { issue: "APOLLO-1", text: "Frist" })).data.comment;
    expect((await call(ada, "edit_comment", { comment: id, text: "Ada was here" })).isError).toBe(true);
    expect((await call(sam, "edit_comment", { comment: id, text: "First" })).data.comment).toEqual({ id, text: "First" });
  });

  it("reads history with names, page by page", async () => {
    const client = await connect(await tokenFor("ada", true));
    await call(client, "assign_issues", { issues: ["APOLLO-2"], assignee: "Sam Stone" });
    await call(client, "update_issue", { issue: "APOLLO-2", priority: "HIGH" });
    const history = (extra: object) => call(client, "get_issue_history", { issue: "APOLLO-2", kind: "changes", ...extra });
    const { data } = await history({});
    expect(data.changes).toMatchObject([
      { by: "Ada Lovelace", what: "changed the priority", to: "High" },
      { what: "changed the assignee", to: "Sam Stone" },
    ]);
    expect((await history({ before: data.changes[0].id })).data.changes).toHaveLength(1);

    for (let n = 1; n <= 52; n++) {
      await prisma.comment.create({
        data: { content: `#${n}`, issueId: (await prisma.issue.findUniqueOrThrow({ where: { key: "APOLLO-2" } })).id, authorId: ids.sam, createdAt: new Date(2027, 0, 1, 0, n) },
      });
    }
    const first = (await history({ kind: "comments" })).data;
    expect([first.total, first.comments.length, first.comments[0].text]).toEqual([52, 50, "#52"]);
    const rest = (await history({ kind: "comments", before: first.comments[49].id })).data;
    expect(rest.comments.map((c: any) => c.text)).toEqual(["#2", "#1"]);
  });

  it("reads and clears only the user's own inbox", async () => {
    const [ada, sam] = [await connect(await tokenFor("ada", true)), await connect(await tokenFor("sam", true))];
    for (const issue of ["APOLLO-1", "APOLLO-2"]) await call(ada, "assign_issues", { issues: [issue], assignee: "Sam Stone" });
    expect((await call(ada, "get_inbox")).data).toMatchObject({ unread: 0, notifications: [] });
    const { data } = await call(sam, "get_inbox");
    expect(data).toMatchObject({ unread: 2, next: null });
    expect((await call(ada, "mark_inbox_read", { notifications: [data.notifications[0].id] })).isError).toBe(true);
    expect((await call(sam, "mark_inbox_read", {})).isError).toBe(true);
    expect((await call(sam, "mark_inbox_read", { notifications: [data.notifications[0].id] })).data.unread).toBe(1);
    expect((await call(sam, "mark_inbox_read", { all: true })).data.unread).toBe(0);
    expect((await call(sam, "get_inbox", { include_read: true })).data.notifications).toHaveLength(2);
  });
});

describe("MCP copying and moving", () => {
  it("copies an issue here, moves one to another project, and finds it by its old key", async () => {
    const client = await connect(await tokenFor("ada", true));
    const project = await prisma.project.create({ data: { name: "Orion", key: "ORION", leadId: ids.ada } });
    await prisma.projectMember.create({ data: { projectId: project.id, userId: ids.ada, role: "ADMIN" } });
    await prisma.customField.create({ data: { projectId: project.id, name: "Team", type: "TEXT", required: true } });

    const copied = (await call(client, "copy_issues", { issues: ["APOLLO-2"], to_project: "APOLLO" })).data;
    expect(copied).toMatchObject({ copied: [{ from: "APOLLO-2" }], failed: [] });
    const key = copied.copied[0].key;
    const refused = await call(client, "move_issues", { issues: [key], to_project: "orion" });
    expect(refused).toMatchObject({ isError: true, data: { moved: [], failed: [{ key, error: expect.stringContaining("Team") }] } });
    const moved = await call(client, "move_issues", { issues: [key], to_project: "ORION", custom_fields: { team: "Core" } });
    expect(moved.data).toMatchObject({ moved: [{ from: key, key: "ORION-1" }] });
    expect((await call(client, "get_issue", { issue: key })).data.key).toBe("ORION-1");
  });
});

describe("MCP sprints and reports", () => {
  it("runs a sprint from plan to report", async () => {
    const project = await prisma.project.create({ data: { name: "Runs", key: "RUNS", leadId: ids.ada, issueCounter: 2 } });
    await prisma.projectMember.create({ data: { projectId: project.id, userId: ids.ada, role: "ADMIN" } });
    const client = await connect(await tokenFor("ada", true));
    const run = (tool: string, args: object = {}) => call(client, tool, { project: "RUNS", ...args });
    for (const title of ["One", "Two"]) await run("create_issue", { title, story_points: 3 });

    const made = await run("create_sprint", { name: "S1", goal: "Ship", start_date: "2027-01-04" });
    expect(made.data).toMatchObject({ name: "S1", status: "FUTURE", goal: "Ship", startDate: "2027-01-04", endDate: null });
    expect((await run("create_sprint", { name: "s1" })).data.error).toContain("already an open sprint");
    expect((await run("create_sprint", { name: "S0", start_date: "2027-01-04", end_date: "2027-01-02" })).isError).toBe(true);
    await run("create_sprint", { name: "S2" });
    await call(client, "update_issues", { issues: ["RUNS-3", "RUNS-4"], sprint: "S1" });

    expect((await run("complete_sprint")).data.error).toContain("no active sprint");
    expect((await run("start_sprint", { sprint: "S1" })).data.error).toContain("no end date");
    expect((await run("start_sprint", { sprint: "S1", end_date: "2027-01-15" })).data).toMatchObject({
      status: "ACTIVE",
      startDate: "2027-01-04",
      endDate: "2027-01-15",
      issues: 2,
    });
    expect((await run("start_sprint", { sprint: "S2", end_date: "2027-01-29" })).data.error).toContain("S1 is already active");
    expect((await run("update_sprint", { sprint: "active", end_date: null })).isError).toBe(true);
    expect((await run("update_sprint", { sprint: "active", name: "S2" })).isError).toBe(true);
    expect((await run("update_sprint", { sprint: "active", goal: "Ship it", end_date: "2027-01-16" })).data).toMatchObject({
      name: "S1",
      goal: "Ship it",
      endDate: "2027-01-16",
    });

    await call(client, "update_issue", { issue: "RUNS-3", status: "DONE" });
    expect((await run("get_sprint")).data).toMatchObject({
      name: "S1",
      measuredIn: "story points",
      total: 6,
      completed: 3,
      unfinishedIssues: [{ key: "RUNS-4" }],
      finishedIssues: [{ key: "RUNS-3" }],
    });

    const asked = await run("complete_sprint");
    expect(asked.isError).toBe(true);
    expect(asked.data.unfinished).toMatchObject([{ key: "RUNS-4" }]);
    expect((await run("complete_sprint", { move_unfinished_to: "S1" })).isError).toBe(true);
    expect((await run("complete_sprint", { move_unfinished_to: "S2" })).data).toMatchObject({ status: "COMPLETED", movedIssues: ["RUNS-4"] });

    // It's in S2 now, and still on record as what S1 left unfinished.
    expect((await call(client, "get_issue", { issue: "RUNS-4" })).data.sprint).toBe("S2");
    expect((await run("get_sprint", { sprint: "S1" })).data).toMatchObject({
      total: 6,
      completed: 3,
      unfinishedIssues: [{ key: "RUNS-4" }],
      finishedIssues: [{ key: "RUNS-3" }],
    });
    expect((await run("get_report", { report: "velocity" })).data.sprints).toMatchObject([
      { name: "S1", committedPoints: 6, completedPoints: 3, unfinishedKnown: true },
    ]);
    expect((await run("get_report", { report: "breakdown", sprint: "S2" })).data).toMatchObject({ totalIssues: 1, totalPoints: 3 });
    expect((await run("get_report", { report: "epics", sprint: "S2" })).isError).toBe(true);
  });

  it("reports epics, and nothing of a project the user can't see", async () => {
    const client = await connect(await tokenFor("ada"));
    await prisma.issue.update({ where: { key: "APOLLO-1" }, data: { type: "EPIC" } });
    const epic = await prisma.issue.findUniqueOrThrow({ where: { key: "APOLLO-1" } });
    await prisma.issue.updateMany({ where: { key: { in: ["APOLLO-2", "APOLLO-3"] } }, data: { parentId: epic.id } });
    expect((await call(client, "get_report", { project: "APOLLO", report: "epics" })).data.epics).toMatchObject([
      { key: "APOLLO-1", percentDone: 50, issues: { total: 2, done: 1 } },
    ]);
    for (const [tool, args] of [
      ["get_report", { report: "breakdown" }],
      ["get_sprint", {}],
      ["list_versions", {}],
      ["get_version", { version: "1.0" }],
    ] as const) {
      expect((await call(client, tool, { project: "SECRET", ...args })).data.error, tool).toContain('No project "SECRET"');
    }
    expect((await call(client, "get_issue_history", { issue: "SECRET-1", kind: "changes" })).data.error).toBe('No issue "SECRET-1".');
  });

  it("says a Kanban project has no sprints", async () => {
    const project = await prisma.project.create({ data: { name: "Flow", key: "FLOW", leadId: ids.ada, boardType: "KANBAN" } });
    await prisma.projectMember.create({ data: { projectId: project.id, userId: ids.ada, role: "ADMIN" } });
    const client = await connect(await tokenFor("ada", true));
    for (const [tool, args] of [["get_sprint", {}], ["create_sprint", { name: "S" }], ["complete_sprint", {}]] as const) {
      expect((await call(client, tool, { project: "FLOW", ...args })).data.error).toContain("doesn't use sprints");
    }
  });

  it("reads released versions, with notes", async () => {
    const client = await connect(await tokenFor("ada", true));
    await call(client, "create_version", { project: "APOLLO", name: "1.0", issues: ["APOLLO-3"] });
    await call(client, "release_version", { project: "APOLLO", version: "1.0", release_date: "2027-01-05" });
    expect((await call(client, "list_versions", { project: "APOLLO" })).data.versions).toMatchObject([
      { name: "1.0", status: "RELEASED", progress: { total: 1, done: 1 } },
    ]);
    const { data } = await call(client, "get_version", { project: "APOLLO", version: "1.0" });
    expect(data).toMatchObject({ issueCount: 1, unfinishedIssues: 0, issues: [{ key: "APOLLO-3" }] });
    expect(data.releaseNotes).toContain("# Release 1.0 (2027-01-05)");
  });
});
