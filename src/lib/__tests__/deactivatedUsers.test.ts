import { execFileSync } from "child_process";
import fs from "fs";
import path from "path";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Deactivating an account, through the real actions, session cookie and token
// check, against a throwaway database.
const dbFile = vi.hoisted(() => {
  const file = `${process.env.TMPDIR || "/tmp"}/tamam-deactivated-${process.pid}-${Date.now()}.db`;
  process.env.DATABASE_URL = `file:${file}`;
  process.env.AUTH_SECRET = "deactivated-tests-only-secret-0123456789";
  return file;
});
const jar = vi.hoisted(() => ({ cookie: undefined as string | undefined }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: () => (jar.cookie ? { value: jar.cookie } : undefined),
    set: (_name: string, value: string) => {
      jar.cookie = value || undefined;
    },
  }),
  headers: async () => new Headers(),
}));

import prisma from "@/lib/db";
import { runAsUser } from "@/lib/auth/actingUser";
import { hashPassword } from "@/lib/auth/password";
import { DEACTIVATED_MESSAGE } from "@/lib/auth/publicUser";
import { getCurrentUser } from "@/lib/auth/session";
import { validatePersonalAccessToken } from "@/lib/auth/tokens";
import { loginWithCredentials } from "@/lib/actions/auth";
import { addProjectMember, removeProjectMember, updateProjectMemberRole } from "@/lib/actions/access";
import { createIssue, updateIssue } from "@/lib/actions/issues";
import {
  deactivateUser,
  getDeactivationImpact,
  getInstanceUsers,
  reactivateUser,
  setUserInstanceAdmin,
} from "@/lib/actions/instanceAdmins";
import { createProject, getAllUsers, getProjectUsers } from "@/lib/actions/projects";
import { searchSpotlightPeople } from "@/lib/actions/search";
import { createPersonalAccessToken } from "@/lib/actions/tokens";
import { findMentionedUsers } from "@/lib/mentions";
import { notifyUsers } from "@/lib/notify";
import { projectPeople } from "@/lib/mcp/lookup";
import { GET as restIssues } from "@/app/api/v1/issues/route";

const PASSWORD = "correct horse battery";
const ids: Record<string, string> = {};
const as = async <T>(who: string, work: () => Promise<T>) =>
  runAsUser(await prisma.user.findUniqueOrThrow({ where: { id: ids[who] } }), work);
const ok = <T extends { success: boolean }>(res: T) => {
  expect(res).toMatchObject({ success: true });
  return res as Extract<T, { success: true }>;
};

beforeAll(async () => {
  execFileSync(
    process.execPath,
    [path.resolve("node_modules/prisma/build/index.js"), "db", "push", "--skip-generate"],
    { env: { ...process.env, DATABASE_URL: `file:${dbFile}` }, stdio: "ignore" }
  );
});

beforeEach(async () => {
  jar.cookie = undefined;
  await prisma.project.deleteMany({});
  await prisma.user.deleteMany({});
  const passwordHash = await hashPassword(PASSWORD);
  for (const [id, name, admin] of [
    ["ada", "Ada Lovelace", true],
    ["bo", "Bo Boss", true],
    ["sam", "Sam Stone", false],
    ["kim", "Kim Keen", false],
  ] as const) {
    ids[id] = (await prisma.user.create({ data: { name, email: `${id}@team.dev`, isInstanceAdmin: admin, passwordHash } })).id;
  }
  // Ada isn't in any of these: an instance admin has no say in projects by default.
  const project = (key: string, leadId: string | null, members: [string, string][]) =>
    prisma.project.create({
      data: { name: key, key, leadId, members: { create: members.map(([who, role]) => ({ userId: ids[who], role })) } },
    });
  ids.led = (await project("LED", ids.sam, [["sam", "ADMIN"], ["kim", "ADMIN"]])).id;
  ids.sole = (await project("SOLE", null, [["sam", "ADMIN"], ["kim", "MEMBER"]])).id;
  ids.shared = (await project("SHARED", ids.kim, [["sam", "MEMBER"], ["kim", "ADMIN"]])).id;
});

afterAll(async () => {
  await prisma.$disconnect();
  for (const f of [dbFile, `${dbFile}-journal`]) fs.rmSync(f, { force: true });
});

const deactivateSam = () => as("ada", () => deactivateUser(ids.sam, ids.kim));

describe("a deactivated account", () => {
  it("is signed out at once, and stays signed out after being reactivated", async () => {
    ok((await loginWithCredentials("sam@team.dev", PASSWORD)) as { success: boolean });
    const cookie = jar.cookie;
    expect((await getCurrentUser())?.id).toBe(ids.sam);

    ok(await deactivateSam());
    expect(await getCurrentUser()).toBeNull();
    ok(await as("ada", () => reactivateUser(ids.sam)));
    expect(jar.cookie).toBe(cookie);
    expect(await getCurrentUser()).toBeNull();
  });

  it("can't sign in, which is only explained to whoever knows the password", async () => {
    ok(await deactivateSam());
    expect(await loginWithCredentials("sam@team.dev", PASSWORD)).toEqual({ success: false, error: DEACTIVATED_MESSAGE });
    expect(await loginWithCredentials("sam@team.dev", "a wrong password")).toEqual({
      success: false,
      error: "Incorrect email or password.",
    });
    expect(jar.cookie).toBeUndefined();

    ok(await as("ada", () => reactivateUser(ids.sam)));
    expect(await loginWithCredentials("sam@team.dev", PASSWORD)).toMatchObject({ success: true });
  });

  it("loses its access tokens for good", async () => {
    const made = await as("sam", () => createPersonalAccessToken({ name: "t", expirationDays: null }));
    const call = () =>
      restIssues(new NextRequest("http://localhost/api/v1/issues", { headers: { authorization: `Bearer ${made.token}` } }));
    expect((await call()).status).toBe(200);

    ok(await deactivateSam());
    expect((await call()).status).toBe(401);
    ok(await as("ada", () => reactivateUser(ids.sam)));
    expect((await call()).status).toBe(401);
  });

  it("is refused even with a token nobody revoked", async () => {
    const made = await as("sam", () => createPersonalAccessToken({ name: "t", expirationDays: null }));
    await prisma.user.update({ where: { id: ids.sam }, data: { deactivatedAt: new Date() } });
    expect(await validatePersonalAccessToken(made.token!)).toMatchObject({ valid: false });
  });

  it("isn't offered for new work, but keeps its name on old work", async () => {
    const issue = ok(await as("kim", () => createIssue({ title: "Old", type: "TASK", projectId: ids.shared, assigneeId: ids.sam })) as never) as never as {
      issue: { id: string };
    };
    ok(await deactivateSam());

    await as("kim", async () => {
      expect((await getAllUsers()).map((u) => u.name)).not.toContain("Sam Stone");
      expect((await projectPeople(ids.shared)).map((p) => p.name)).toEqual(["Kim Keen"]);
      expect(await searchSpotlightPeople("sam")).toEqual([]);
      const sam = (await getProjectUsers(ids.shared)).find((u) => u.id === ids.sam);
      expect(sam?.deactivatedAt).toBeInstanceOf(Date);

      const another = await createIssue({ title: "New", type: "TASK", projectId: ids.shared, assigneeId: ids.sam });
      expect(another).toMatchObject({ success: false, error: expect.stringContaining("deactivated") });
      // Editing an issue they still have doesn't get in the way.
      ok((await updateIssue(issue.issue.id, { title: "Renamed", assigneeId: ids.sam })) as { success: boolean });
    });
    expect((await prisma.issue.findUniqueOrThrow({ where: { id: issue.issue.id } })).assigneeId).toBe(ids.sam);
  });

  it("gets no notifications or mentions, and can't be added to a project or lead one", async () => {
    ok(await deactivateSam());
    const content = { kind: "status" as const, title: "t", message: "m", link: "/" };
    expect(await notifyUsers(ids.shared, [ids.sam, ids.kim], content)).toEqual([ids.kim]);
    await prisma.project.update({ where: { id: ids.shared }, data: { allowAnonymousViewers: true } });
    expect(await notifyUsers(ids.shared, [ids.sam, ids.kim], content)).toEqual([ids.kim]);
    expect(await findMentionedUsers(ids.shared, "@Sam Stone and @Kim Keen")).toMatchObject([{ id: ids.kim }]);

    await prisma.projectMember.deleteMany({ where: { projectId: ids.shared, userId: ids.sam } });
    await as("kim", async () => {
      expect(await addProjectMember(ids.shared, ids.sam, "MEMBER")).toMatchObject({ success: false });
    });
    await prisma.user.update({ where: { id: ids.kim }, data: { canCreateProjects: true } });
    await as("kim", async () => {
      expect(await createProject({ name: "N", key: "NEW", leadId: ids.sam })).toMatchObject({ success: false });
    });
  });
});

describe("deactivating someone", () => {
  it("is for instance administrators, and not for yourself", async () => {
    for (const action of [() => deactivateUser(ids.kim), () => reactivateUser(ids.kim), () => getDeactivationImpact(ids.kim)]) {
      expect(await as("sam", action)).toMatchObject({ success: false });
    }
    expect(await as("ada", () => deactivateUser(ids.ada))).toMatchObject({ success: false });
    expect(await prisma.user.count({ where: { deactivatedAt: { not: null } } })).toBe(0);
  });

  it("says what they'd leave behind", async () => {
    await as("kim", () => createIssue({ title: "Open", type: "TASK", projectId: ids.shared, assigneeId: ids.sam }));
    await as("kim", () => createIssue({ title: "Done", type: "TASK", projectId: ids.shared, assigneeId: ids.sam, status: "DONE" }));
    expect(await as("ada", () => getDeactivationImpact(ids.sam))).toEqual({
      success: true,
      openIssues: 1,
      projects: [
        { key: "LED", name: "LED" },
        { key: "SOLE", name: "SOLE" },
      ],
    });
  });

  it("hands over the projects they run, and only those", async () => {
    for (const successor of [undefined, ids.sam, "nobody"]) {
      const res = await as("ada", () => deactivateUser(ids.sam, successor));
      expect(res).toMatchObject({ success: false, error: expect.stringContaining("LED, SOLE") });
    }
    expect((await prisma.user.findUniqueOrThrow({ where: { id: ids.sam } })).deactivatedAt).toBeNull();

    ok(await as("ada", () => deactivateUser(ids.sam, ids.ada)));
    expect((await prisma.project.findUniqueOrThrow({ where: { id: ids.led } })).leadId).toBe(ids.ada);
    // It had no lead, and still doesn't.
    expect((await prisma.project.findUniqueOrThrow({ where: { id: ids.sole } })).leadId).toBeNull();
    const memberships = await prisma.projectMember.findMany({ where: { userId: ids.ada }, select: { projectId: true, role: true } });
    expect(memberships).toHaveLength(2);
    expect(memberships).toEqual(
      expect.arrayContaining([
        { projectId: ids.led, role: "ADMIN" },
        { projectId: ids.sole, role: "ADMIN" },
      ])
    );
  });

  it("needs no successor for someone who runs nothing", async () => {
    ok(await as("ada", () => deactivateUser(ids.bo)));
    const row = (await as("ada", getInstanceUsers)).find((u) => u.id === ids.bo);
    expect(row?.deactivatedAt).toBeInstanceOf(Date);
  });

  it("doesn't count as an administrator anymore", async () => {
    ok(await as("ada", () => deactivateUser(ids.bo)));
    expect(await as("ada", () => setUserInstanceAdmin(ids.ada, false))).toMatchObject({ success: false });

    // In a project: Kim is now LED's only administrator who can sign in.
    await prisma.user.update({ where: { id: ids.sam }, data: { deactivatedAt: new Date() } });
    await as("kim", async () => {
      expect(await updateProjectMemberRole(ids.led, ids.kim, "MEMBER")).toMatchObject({ success: false });
    });
    // Removing the deactivated administrator is fine once they no longer lead it.
    await prisma.project.update({ where: { id: ids.led }, data: { leadId: null } });
    await as("kim", async () => ok(await removeProjectMember(ids.led, ids.sam)));
  });
});
