import { execFileSync } from "child_process";
import fs from "fs";
import path from "path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Notification emails and due date reminders, on a real database and a small mail server.
const env = vi.hoisted(() => {
  const file = `${process.env.TMPDIR || "/tmp"}/tamam-email-${process.pid}-${Date.now()}.db`;
  process.env.DATABASE_URL = `file:${file}`;
  return { file };
});
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => undefined }),
  headers: async () => new Headers(),
}));

import prisma from "@/lib/db";
import { runAsUser } from "@/lib/auth/actingUser";
import { getEmailPreferences, getEmailSettings, saveEmailPreferences, saveEmailSettings, sendTestEmail } from "@/lib/actions/email";
import { forgetEmailFailures, sendDueEmails } from "@/lib/emailNotifications";
import { sendDueReminders } from "@/lib/dueReminders";
import { renderEmail } from "@/lib/email";
import { notifyUsers } from "@/lib/notify";
import { startFakeMailServer, type FakeMailServer } from "@/test/fakeMailServer";

const ids: Record<string, string> = {};
let mail: FakeMailServer;
const MINUTE = 60_000;
const as = async <T>(who: string, work: () => Promise<T>) =>
  runAsUser(await prisma.user.findUniqueOrThrow({ where: { id: ids[who] } }), work);
const form = (changes = {}) => ({
  enabled: true,
  host: "127.0.0.1",
  port: mail.port,
  security: "NONE" as const,
  user: "robot",
  from: "tamam@team.dev",
  appUrl: "https://tamam.team.dev",
  ...changes,
});
const tell = (who: string, kind: "assigned" | "comment", title: string) =>
  notifyUsers(ids.project, [ids[who]], { kind, title, message: "Fix <b>it</b>", link: "/projects/APOLLO/issues/APOLLO-1" });
const later = (minutes = 2) => Date.now() + minutes * MINUTE;

beforeAll(async () => {
  execFileSync(process.execPath, [path.resolve("node_modules/prisma/build/index.js"), "db", "push", "--skip-generate"], {
    env: process.env,
    stdio: "ignore",
  });
  mail = await startFakeMailServer();
  for (const [id, admin] of [["ada", true], ["sam", false]] as const) {
    ids[id] = (await prisma.user.create({ data: { name: id, email: `${id}@team.dev`, isInstanceAdmin: admin } })).id;
  }
  ids.project = (
    await prisma.project.create({
      data: {
        key: "APOLLO",
        name: "Apollo",
        leadId: ids.ada,
        members: { create: { userId: ids.sam, role: "MEMBER" } },
        workflowStatuses: {
          create: [
            { name: "TODO", category: "TODO", order: 0 },
            { name: "DONE", category: "DONE", order: 1 },
          ],
        },
      },
    })
  ).id;
});

beforeEach(async () => {
  mail.received.length = 0;
  mail.logins.length = 0;
  for (const key of Object.keys(mail.refuse)) delete mail.refuse[key as keyof typeof mail.refuse];
  await prisma.notification.deleteMany({});
  await prisma.issue.deleteMany({});
  await prisma.instanceSettings.deleteMany({});
  expect(await as("ada", () => saveEmailSettings(form(), "secret"))).toEqual({ success: true });
});

afterAll(async () => {
  await mail.close();
  await prisma.$disconnect();
  fs.rmSync(env.file, { force: true });
});

describe("the mail server's settings", () => {
  it("are for administrators, and never show the password", async () => {
    expect(await as("sam", getEmailSettings)).toMatchObject({ success: false });
    expect(await as("sam", () => saveEmailSettings(form()))).toMatchObject({ success: false });
    expect(await as("sam", sendTestEmail)).toMatchObject({ success: false });
    const loaded = await as("ada", getEmailSettings);
    expect(loaded).toMatchObject({ success: true, hasPassword: true, settings: { host: "127.0.0.1", user: "robot" } });
    expect(JSON.stringify(loaded)).not.toContain("secret");
  });

  it("keep the password for the same server, and ask for it again for another", async () => {
    expect(await as("ada", () => saveEmailSettings(form({ from: "other@team.dev" })))).toEqual({ success: true });
    expect(await as("ada", sendTestEmail)).toEqual({ success: true, to: "ada@team.dev" });
    expect(mail.logins).toEqual(["robot:secret"]);
    expect(await as("ada", () => saveEmailSettings(form({ host: "evil.example" })))).toMatchObject({ success: false });
    expect(await as("ada", () => saveEmailSettings(form({ host: "evil.example" }), "new"))).toEqual({ success: true });
  });

  it("refuse what can't work", async () => {
    for (const bad of [{ host: "" }, { host: "a b" }, { port: 0 }, { from: "x@y.dev\r\nBcc: z@y.dev" }, { appUrl: "javascript:alert(1)" }, { security: "WHAT" }]) {
      expect(await as("ada", () => saveEmailSettings(form(bad) as never, "secret")), JSON.stringify(bad)).toMatchObject({ success: false });
    }
  });

  it("explain why a test didn't arrive", async () => {
    mail.refuse.AUTH = "535 Wrong password";
    expect(await as("ada", sendTestEmail)).toMatchObject({ success: false, error: expect.stringContaining("refused the username or password") });
    expect(await as("ada", getEmailSettings)).toMatchObject({ lastError: expect.stringContaining("Wrong password") });
    delete mail.refuse.AUTH;
    // This server can't encrypt, so the password must not be sent to it.
    mail.logins.length = 0;
    await as("ada", () => saveEmailSettings(form({ security: "STARTTLS" })));
    expect(await as("ada", sendTestEmail)).toMatchObject({ success: false });
    expect(mail.logins).toEqual([]);
    await as("ada", () => saveEmailSettings(form({ port: 1 })));
    expect(await as("ada", sendTestEmail)).toMatchObject({ success: false, error: expect.stringContaining("Couldn't connect to 127.0.0.1:1") });
  });
});

it("other people's text can't add markup or headers", () => {
  const { html, subject } = renderEmail(
    { subject: "Hi\r\nBcc: x@y.dev", intro: ['<img src=x onerror="1">'], items: [{ title: "<b>", path: '/a"onclick="x' }], footer: "f" },
    "https://t.dev"
  );
  expect(subject).toBe("Hi Bcc: x@y.dev");
  expect(html).not.toMatch(/<img|<b>|"onclick/);
});

describe("notification emails", () => {
  it("wait a minute, then arrive together, only for the kinds someone chose", async () => {
    await tell("sam", "assigned", "You were assigned APOLLO-1");
    await tell("sam", "comment", "New comment on APOLLO-1");
    await sendDueEmails();
    expect(mail.received).toEqual([]);
    await sendDueEmails(later());
    expect(mail.received).toMatchObject([{ to: "sam@team.dev" }]);
    expect(mail.received[0].raw).toContain("Subject: You were assigned APOLLO-1");
    expect(mail.received[0].body).toContain("https://tamam.team.dev/projects/APOLLO/issues/APOLLO-1");
    expect(mail.received[0].body).not.toContain("New comment");
    await sendDueEmails(later());
    expect(mail.received).toHaveLength(1);

    expect(await as("sam", getEmailPreferences)).toMatchObject({ emailIsOn: true, preferences: { emailComments: false } });
    await as("sam", () => saveEmailPreferences({ emailComments: true, isInstanceAdmin: true } as never));
    expect(await prisma.user.findUniqueOrThrow({ where: { id: ids.sam } })).toMatchObject({ emailComments: true, isInstanceAdmin: false });
    await tell("sam", "assigned", "You were assigned APOLLO-1");
    await tell("sam", "comment", "New comment on APOLLO-1");
    await sendDueEmails(later());
    expect(mail.received).toHaveLength(2);
    expect(mail.received[1].raw).toContain("Subject: 2 updates");
  });

  it("aren't sent for what was read, or with email off", async () => {
    await tell("sam", "assigned", "You were assigned APOLLO-1");
    await prisma.notification.updateMany({ data: { read: true } });
    await sendDueEmails(later());
    await as("ada", () => saveEmailSettings(form({ enabled: false })));
    await tell("sam", "assigned", "You were assigned APOLLO-1");
    await as("ada", () => saveEmailSettings(form()));
    await sendDueEmails(later());
    expect(mail.received).toEqual([]);
    expect(await prisma.notification.count()).toBe(2);
  });

  it("are tried again when the server is down, telling administrators once", async () => {
    mail.refuse.AUTH = "535 Wrong password";
    await tell("sam", "assigned", "You were assigned APOLLO-1");
    await sendDueEmails(later(2));
    await sendDueEmails(later(3));
    await sendDueEmails(later(10));
    expect(await prisma.notification.count({ where: { userId: ids.ada, title: "Email isn't being sent" } })).toBe(1);
    delete mail.refuse.AUTH;
    await sendDueEmails(later(60));
    expect(mail.received).toHaveLength(1);
    expect(await as("ada", getEmailSettings)).toMatchObject({ lastError: null });
  });

  it("one refused address doesn't hold up the others", async () => {
    mail.refuse.RCPT = "550 No such person";
    await tell("sam", "assigned", "You were assigned APOLLO-1");
    await sendDueEmails(later());
    delete mail.refuse.RCPT;
    await tell("ada", "assigned", "You were assigned APOLLO-1");
    await sendDueEmails(later());
    expect(mail.received.map((m) => m.to)).toEqual(["ada@team.dev"]);
    forgetEmailFailures();
  });
});

describe("due date reminders", () => {
  const noon = (day: string) => new Date(`${day}T12:00:00`);
  const due = (n: number, date: string, changes = {}) =>
    prisma.issue.create({
      data: {
        key: `APOLLO-${n}`,
        title: `Issue ${n}`,
        type: "TASK",
        status: "TODO",
        priority: "MEDIUM",
        projectId: ids.project,
        reporterId: ids.ada,
        assigneeId: ids.sam,
        dueDate: new Date(`${date}T00:00:00Z`),
        ...changes,
      } as never,
    });
  const titles = async () => (await prisma.notification.findMany({ orderBy: { title: "asc" } })).map((n) => n.title);

  it("come the day before and once it's overdue, each once", async () => {
    await due(1, "2027-03-10");
    await sendDueReminders(noon("2027-03-08"));
    expect(await titles()).toEqual([]);
    await sendDueReminders(new Date("2027-03-09T06:00:00"));
    expect(await titles()).toEqual([]);
    for (const day of ["2027-03-09", "2027-03-09", "2027-03-10"]) await sendDueReminders(noon(day));
    expect(await titles()).toEqual(["APOLLO-1 is due tomorrow"]);
    for (const day of ["2027-03-11", "2027-03-12"]) await sendDueReminders(noon(day));
    expect(await titles()).toEqual(["APOLLO-1 is due tomorrow", "APOLLO-1 is overdue"]);

    await prisma.issue.update({ where: { key: "APOLLO-1" }, data: { dueDate: new Date("2027-03-13T00:00:00Z") } });
    await sendDueReminders(noon("2027-03-13"));
    expect(await titles()).toContain("APOLLO-1 is due today");
    await sendDueEmails(later());
    expect(mail.received).toMatchObject([{ to: "sam@team.dev" }]);
  });

  it("leave out done, unassigned and long overdue issues, and archived projects", async () => {
    await due(1, "2027-03-10", { status: "DONE" });
    await due(2, "2027-03-10", { assigneeId: null });
    await due(3, "2027-01-10");
    await sendDueReminders(noon("2027-03-10"));
    expect(await titles()).toEqual([]);
    await due(4, "2027-03-10");
    await prisma.project.update({ where: { id: ids.project }, data: { archivedAt: new Date() } });
    await sendDueReminders(noon("2027-03-10"));
    expect(await titles()).toEqual([]);
    await prisma.project.update({ where: { id: ids.project }, data: { archivedAt: null } });
    await sendDueReminders(noon("2027-03-10"));
    expect(await titles()).toEqual(["APOLLO-4 is due today"]);
  });
});
