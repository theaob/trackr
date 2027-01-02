import { execFileSync } from "child_process";
import fs from "fs";
import path from "path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Invitations and password resets, on a real database.
const env = vi.hoisted(() => {
  const file = `${process.env.TMPDIR || "/tmp"}/tamam-links-${process.pid}-${Date.now()}.db`;
  process.env.DATABASE_URL = `file:${file}`;
  return { file, cookies: new Map<string, string>() };
});
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (env.cookies.has(name) ? { value: env.cookies.get(name) } : undefined),
    set: (name: string, value: string) => env.cookies.set(name, value),
    delete: (name: string) => env.cookies.delete(name),
  }),
  headers: async () => new Headers(),
}));

import prisma from "@/lib/db";
import { runAsUser } from "@/lib/auth/actingUser";
import { verifyPassword, hashPassword } from "@/lib/auth/password";
import { resetByAddress } from "@/lib/auth/attemptLimiter";
import { changeOwnName, registerUser } from "@/lib/actions/auth";
import { deactivateUser, getInstanceUsers, setUserInstanceAdmin } from "@/lib/actions/instanceAdmins";
import { acceptInvitation, createInvitation, getInvitations, revokeInvitation } from "@/lib/actions/invitations";
import { createPasswordResetLink, requestPasswordReset, resetPassword } from "@/lib/actions/passwordReset";
import { saveEmailSettings } from "@/lib/actions/email";
import { startFakeMailServer, type FakeMailServer } from "@/test/fakeMailServer";

const ids: Record<string, string> = {};
let mail: FakeMailServer;
const as = async <T>(who: string, work: () => Promise<T>) =>
  runAsUser(await prisma.user.findUniqueOrThrow({ where: { id: ids[who] } }), work);
const tokenOf = (path: string) => path.split("/").pop()!;
const until = async (done: () => boolean) => {
  for (let i = 0; i < 200 && !done(); i++) await new Promise((r) => setTimeout(r, 20));
};
const ok = <T extends { success: boolean }>(res: T) => {
  expect(res).toMatchObject({ success: true });
  return res as Extract<T, { success: true }>;
};
const emailOn = (enabled: boolean) =>
  as("ada", () =>
    saveEmailSettings({ enabled, host: "127.0.0.1", port: mail.port, security: "NONE", user: "", from: "tamam@team.dev", appUrl: "https://tamam.team.dev/" })
  );

beforeAll(async () => {
  execFileSync(process.execPath, [path.resolve("node_modules/prisma/build/index.js"), "db", "push", "--skip-generate"], {
    env: process.env,
    stdio: "ignore",
  });
  mail = await startFakeMailServer();
  for (const [id, admin] of [["ada", true], ["bea", true], ["sam", false]] as const) {
    ids[id] = (
      await prisma.user.create({
        data: { name: id, email: `${id}@team.dev`, isInstanceAdmin: admin, passwordHash: await hashPassword("the old password") },
      })
    ).id;
  }
  ids.sso = (await prisma.user.create({ data: { name: "sso", email: "sso@team.dev", authProvider: "SSO", ssoSubjectId: "x" } })).id;
  ids.led = (await prisma.project.create({ data: { key: "LED", name: "Led", leadId: ids.ada } })).id;
  ids.other = (await prisma.project.create({ data: { key: "OTHER", name: "Other", leadId: ids.sam } })).id;
});

beforeEach(async () => {
  env.cookies.clear();
  mail.received.length = 0;
  await prisma.invitation.deleteMany({});
  await prisma.passwordReset.deleteMany({});
  await emailOn(false);
});

afterAll(async () => {
  await mail.close();
  await prisma.$disconnect();
  fs.rmSync(env.file, { force: true });
});

describe("invitations", () => {
  it("let one person in, into the project, with account creation off", async () => {
    await prisma.instanceSettings.update({ where: { id: "default" }, data: { allowSelfRegistration: false } });
    expect(await registerUser({ name: "New", email: "new@team.dev", password: "long enough" })).toMatchObject({ success: false });

    const { path: link, emailed } = ok(await as("ada", () => createInvitation({ email: " New@Team.dev ", projectId: ids.led, role: "VIEWER" })));
    expect(emailed).toBe(false);
    const token = tokenOf(link);
    expect(JSON.stringify(await prisma.invitation.findMany())).not.toContain(token);
    expect(ok(await as("ada", getInvitations)).invitations).toMatchObject([{ email: "new@team.dev", project: { name: "Led" } }]);

    expect(await acceptInvitation(token, { name: " ", password: "long enough" })).toMatchObject({ success: false });
    expect(await acceptInvitation(token, { name: "New", password: "short" })).toMatchObject({ success: false });
    expect(await acceptInvitation(token, { name: "New  Person", password: "long enough" })).toEqual({ success: true, path: "/projects/LED/board" });
    expect(env.cookies.size).toBe(1);

    const user = await prisma.user.findUniqueOrThrow({ where: { email: "new@team.dev" }, include: { projectMembers: true } });
    expect(user).toMatchObject({ name: "New Person", isInstanceAdmin: false, projectMembers: [{ projectId: ids.led, role: "VIEWER" }] });
    expect(await acceptInvitation(token, { name: "Again", password: "long enough" })).toMatchObject({ success: false });
  });

  it("stop working once expired, replaced or withdrawn", async () => {
    const invite = async () => tokenOf(ok(await as("ada", () => createInvitation({ email: "late@team.dev" }))).path);
    const accept = (token: string) => acceptInvitation(token, { name: "Late", password: "long enough" });

    const first = await invite();
    const second = await invite();
    expect(await accept(first)).toMatchObject({ success: false });
    await prisma.invitation.updateMany({ data: { expiresAt: new Date(Date.now() - 1) } });
    expect(await accept(second)).toMatchObject({ success: false });

    const third = await invite();
    const [open] = ok(await as("ada", getInvitations)).invitations;
    ok(await as("ada", () => revokeInvitation(open.id)));
    expect(await accept(third)).toMatchObject({ success: false });
    expect(await accept("")).toMatchObject({ success: false });
    expect(await prisma.user.count({ where: { email: "late@team.dev" } })).toBe(0);
  });

  it("are for administrators, for new people, and for projects they run", async () => {
    expect(await as("sam", () => createInvitation({ email: "x@team.dev" }))).toMatchObject({ success: false });
    expect(await as("sam", getInvitations)).toMatchObject({ success: false });
    expect(await as("ada", () => createInvitation({ email: "sam@team.dev" }))).toMatchObject({ success: false, error: expect.stringContaining("already has") });
    expect(await as("ada", () => createInvitation({ email: "x@team.dev", projectId: ids.other }))).toMatchObject({ success: false });
    expect(await as("ada", () => createInvitation({ email: "a@b.dev, c@d.dev" }))).toMatchObject({ success: false });
    expect(ok(await as("ada", getInvitations)).projects.map((p) => p.key)).toEqual(["LED"]);
  });

  it("end when whoever sent them is no longer an administrator", async () => {
    const token = tokenOf(ok(await as("bea", () => createInvitation({ email: "friend@team.dev" }))).path);
    const reset = tokenOf(ok(await as("bea", () => createPasswordResetLink(ids.sam))).path);
    ok(await as("ada", () => setUserInstanceAdmin(ids.bea, false)));
    expect(await acceptInvitation(token, { name: "Friend", password: "long enough" })).toMatchObject({ success: false });
    expect(await resetPassword(reset, "long enough")).toMatchObject({ success: false });

    ok(await as("ada", () => setUserInstanceAdmin(ids.bea, true)));
    const again = tokenOf(ok(await as("bea", () => createInvitation({ email: "friend@team.dev" }))).path);
    ok(await as("ada", () => deactivateUser(ids.bea)));
    expect(await acceptInvitation(again, { name: "Friend", password: "long enough" })).toMatchObject({ success: false });
  });

  it("are emailed when asked, and still give the link when that fails", async () => {
    await emailOn(true);
    const sent = ok(await as("ada", () => createInvitation({ email: "mail@team.dev", projectId: ids.led, sendByEmail: true })));
    expect(sent.emailed).toBe(true);
    expect(mail.received).toMatchObject([{ from: "tamam@team.dev", to: "mail@team.dev" }]);
    expect(mail.received[0].body).toContain(`https://tamam.team.dev${sent.path}`);

    mail.refuse.RCPT = "550 No such person";
    const failed = ok(await as("ada", () => createInvitation({ email: "mail@team.dev", sendByEmail: true })));
    delete mail.refuse.RCPT;
    expect(failed).toMatchObject({ emailed: false, emailError: expect.stringContaining("No such person"), path: expect.stringMatching(/^\/invite\/.{43}$/) });
  });
});

describe("password resets", () => {
  it("by an administrator: a link that works once, ends sessions and tells the person", async () => {
    await prisma.personalAccessToken.create({ data: { userId: ids.sam, name: "t", tokenHash: "h", tokenPrefix: "p", lastFour: "abcd" } });
    const before = await prisma.user.findUniqueOrThrow({ where: { id: ids.sam } });
    const token = tokenOf(ok(await as("ada", () => createPasswordResetLink(ids.sam))).path);
    expect(await prisma.notification.count({ where: { userId: ids.sam, title: { contains: "reset link" } } })).toBeGreaterThan(0);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: ids.sam } })).passwordHash).toBe(before.passwordHash);

    expect(await resetPassword(token, "short")).toMatchObject({ success: false });
    ok(await resetPassword(token, "the new password", { revokeTokens: true }));
    const after = await prisma.user.findUniqueOrThrow({ where: { id: ids.sam } });
    expect(await verifyPassword("the new password", after.passwordHash!)).toBeTruthy();
    expect(after.sessionVersion).toBe(before.sessionVersion + 1);
    expect(await prisma.personalAccessToken.count({ where: { userId: ids.sam, revokedAt: null } })).toBe(0);
    expect(await resetPassword(token, "another password")).toMatchObject({ success: false });
  });

  it("are refused for others' requests, single sign-on accounts and expired links", async () => {
    expect(await as("sam", () => createPasswordResetLink(ids.ada))).toMatchObject({ success: false });
    expect(await as("ada", () => createPasswordResetLink(ids.sso))).toMatchObject({ success: false, error: expect.stringContaining("single sign-on") });
    const users = await as("ada", getInstanceUsers);
    expect(users.find((u) => u.id === ids.sso)).toMatchObject({ usesPassword: false });
    expect(JSON.stringify(users)).not.toContain("passwordHash");

    const token = tokenOf(ok(await as("ada", () => createPasswordResetLink(ids.sam))).path);
    await prisma.passwordReset.updateMany({ data: { expiresAt: new Date(Date.now() - 1) } });
    expect(await resetPassword(token, "long enough")).toMatchObject({ success: false });
  });

  it("asked for on the sign-in page: emailed, without saying who has an account", async () => {
    expect(await requestPasswordReset("sam@team.dev")).toMatchObject({ success: false, error: expect.stringContaining("administrator") });
    await emailOn(true);
    const known = await requestPasswordReset("Sam@team.dev");
    expect(await requestPasswordReset("nobody@team.dev")).toEqual(known);
    expect(await requestPasswordReset("sso@team.dev")).toEqual(known);
    await until(() => mail.received.length > 0);
    await new Promise((r) => setTimeout(r, 100));
    expect(mail.received.map((m) => m.to)).toEqual(["sam@team.dev"]);
    const token = mail.received[0].body.match(/https:\/\/tamam\.team\.dev\/reset-password\/([\w-]{43})/)![1];
    ok(await resetPassword(token, "chosen again"));

    for (let i = 0; i < 3; i++) await requestPasswordReset("sam@team.dev");
    expect(await requestPasswordReset("sam@team.dev")).toMatchObject({ success: false });
    resetByAddress.reset("sam@team.dev");
  });
});

it("people change their own name", async () => {
  expect(await as("sam", () => changeOwnName("  Samantha\n Stone "))).toEqual({ success: true, name: "Samantha Stone" });
  expect((await prisma.user.findUniqueOrThrow({ where: { id: ids.sam } })).name).toBe("Samantha Stone");
  expect(await as("sam", () => changeOwnName("   "))).toMatchObject({ success: false });
  expect(await as("sam", () => changeOwnName("x".repeat(101)))).toMatchObject({ success: false });
  expect(await changeOwnName("Nobody")).toMatchObject({ success: false });
});
