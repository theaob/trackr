/**
 * Inbox notifications that also go out by email. Each waits a minute, so a
 * burst of changes makes one message and something read in Tamam meanwhile
 * isn't sent at all.
 *
 * Deliberately not a "use server" file: nothing here checks who is asking.
 */

import prisma from "@/lib/db";
import {
  emailErrorText,
  emailSettingsIfOn,
  recipientRefused,
  recordEmailResult,
  sendEmail,
  type EmailContent,
  type EmailSettings,
} from "@/lib/email";
import { notificationTarget } from "@/lib/notificationLinks";

/** What a notification is about, and the account setting that emails it. */
export const EMAIL_SETTING_OF = {
  assigned: "emailAssigned",
  mention: "emailMentions",
  comment: "emailComments",
  status: "emailStatusChanges",
  due: "emailDueDates",
  system: "emailSystem",
} as const;
export type NotificationKind = keyof typeof EMAIL_SETTING_OF;

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const MAX_LISTED = 20;

export interface NewNotification {
  userId: string;
  title: string;
  message: string;
  link: string;
}

/** Puts these in people's inboxes, and in line to be emailed to those who want that kind by email. */
export async function createNotifications(kind: NotificationKind, notifications: NewNotification[]): Promise<void> {
  if (notifications.length === 0) return;
  const byEmail = new Set<string>();
  if (await emailSettingsIfOn()) {
    const users = await prisma.user.findMany({
      where: { id: { in: notifications.map((n) => n.userId) }, deactivatedAt: null, [EMAIL_SETTING_OF[kind]]: true },
      select: { id: true },
    });
    for (const user of users) byEmail.add(user.id);
  }
  const emailDueAt = new Date(Date.now() + MINUTE_MS);
  await prisma.notification.createMany({
    data: notifications.map((n) => ({ ...n, emailDueAt: byEmail.has(n.userId) ? emailDueAt : null })),
  });
}

// On globalThis because Next bundles actions and instrumentation separately.
const holder = globalThis as unknown as {
  __tamamEmail?: { sending: boolean; retryAt: number; waitMs: number; timer?: NodeJS.Timeout };
};
const state = (holder.__tamamEmail ??= { sending: false, retryAt: 0, waitMs: 0 });

/** New settings are worth trying right away. */
export function forgetEmailFailures(): void {
  state.retryAt = 0;
  state.waitMs = 0;
}

/** Sends what's due, one message a person. Never throws. */
export async function sendDueEmails(now = Date.now()): Promise<void> {
  if (state.sending) return;
  state.sending = true;
  try {
    // Turned off, read already, or stuck for a day: no longer worth sending.
    const settings = await emailSettingsIfOn();
    await prisma.notification.updateMany({
      where: {
        emailDueAt: { not: null },
        ...(settings && { OR: [{ read: true }, { createdAt: { lt: new Date(now - DAY_MS) } }, { user: { deactivatedAt: { not: null } } }] }),
      },
      data: { emailDueAt: null },
    });
    if (!settings || now < state.retryAt) return;

    const due = await prisma.notification.findMany({
      where: { emailDueAt: { lte: new Date(now) } },
      select: { userId: true },
      distinct: ["userId"],
    });
    for (const { userId } of due) if (!(await sendTo(userId, settings, now))) return;
  } catch (error) {
    console.error("Failed to send notification emails:", error);
  } finally {
    state.sending = false;
  }
}

/** Sends one person what's waiting for them. False when the mail server itself isn't working. */
async function sendTo(userId: string, settings: EmailSettings, now: number): Promise<boolean> {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
  const waiting = await prisma.notification.findMany({
    where: { userId, emailDueAt: { not: null }, read: false },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  if (!user || waiting.length === 0) return true;
  const ids = { id: { in: waiting.map((n) => n.id) } };

  try {
    await sendEmail(settings, user.email, notificationEmail(waiting));
  } catch (error) {
    const refused = recipientRefused(error);
    if (refused) {
      console.error(`The mail server refused a notification for user ${userId}:`, error);
      await prisma.notification.updateMany({
        where: ids,
        data: { emailDueAt: refused.forGood ? null : new Date(now + 15 * MINUTE_MS) },
      });
      return true;
    }
    state.waitMs = Math.min(60 * MINUTE_MS, state.waitMs * 2 || 2 * MINUTE_MS);
    state.retryAt = now + state.waitMs;
    await reportFailure(error, settings);
    return false;
  }
  forgetEmailFailures();
  await prisma.notification.updateMany({ where: ids, data: { emailDueAt: null } });
  await recordEmailResult(null);
  return true;
}

function notificationEmail(waiting: { title: string; message: string; link: string | null }[]): EmailContent {
  const listed = waiting.slice(0, MAX_LISTED);
  const more = waiting.length - listed.length;
  return {
    subject: waiting.length === 1 ? waiting[0].title : `${waiting.length} updates: ${waiting[0].title} and more`,
    intro: [],
    items: [
      ...listed.map((n) => ({ title: n.title, text: n.message, path: notificationTarget(n).href ?? undefined })),
      ...(more > 0 ? [{ title: `And ${more} more in your Inbox`, path: "/inbox" }] : []),
    ],
    footer: "You get these from Tamam because of your account's settings.",
    footerLink: { label: "Choose which emails you get", path: "/inbox?emails=1" },
  };
}

/** The first failure reaches the administrators' inboxes; nobody would notice missing email otherwise. */
async function reportFailure(error: unknown, settings: EmailSettings) {
  console.error("Failed to send email:", error);
  const message = emailErrorText(error, settings);
  await recordEmailResult(message);
  if (settings.lastError) return;
  const admins = await prisma.user.findMany({ where: { isInstanceAdmin: true, deactivatedAt: null }, select: { id: true } });
  await prisma.notification.createMany({
    data: admins.map(({ id }) => ({ userId: id, title: "Email isn't being sent", message, link: "/settings?section=email" })),
  });
}

/** Called once when the server starts. */
export function startEmailSchedule(): void {
  if (state.timer) return;
  state.timer = setInterval(() => void sendDueEmails(), MINUTE_MS / 2);
  state.timer.unref();
}
