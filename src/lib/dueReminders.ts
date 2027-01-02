/**
 * Tells assignees when an open issue is due, in the Inbox and by email: once
 * the day before (or on the day), and once when it's overdue.
 *
 * Deliberately not a "use server" file: nothing here checks who is asking.
 */

import prisma from "@/lib/db";
import { todayKey } from "@/lib/calendarDate";
import { issueLink, notifyUsers } from "@/lib/notify";
import { getDoneStatusNames } from "@/lib/workflow";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** In the server's time zone, so nobody is reminded at midnight. */
const FIRST_HOUR = 8;
/** Catches up after a weekend of downtime without bringing up everything that was ever late. */
const OVERDUE_DAYS = 3;

/** Sends the reminders that are due and haven't been sent. Never throws. */
export async function sendDueReminders(now = new Date()): Promise<void> {
  if (now.getHours() < FIRST_HOUR) return;
  try {
    // Due dates are calendar days, saved as midnight UTC.
    const today = Date.parse(todayKey(now));
    const issues = await prisma.issue.findMany({
      where: {
        assigneeId: { not: null },
        dueDate: { gte: new Date(today - OVERDUE_DAYS * DAY_MS), lt: new Date(today + 2 * DAY_MS) },
        project: { archivedAt: null },
      },
      select: {
        id: true,
        key: true,
        title: true,
        status: true,
        dueDate: true,
        assigneeId: true,
        projectId: true,
        project: { select: { key: true } },
      },
      orderBy: [{ dueDate: "asc" }, { createdAt: "asc" }],
    });

    const doneIn = new Map<string, string[]>();
    for (const issue of issues) {
      if (!doneIn.has(issue.projectId)) doneIn.set(issue.projectId, await getDoneStatusNames(issue.projectId));
      if (doneIn.get(issue.projectId)!.includes(issue.status)) continue;

      const daysLeft = Math.floor((issue.dueDate!.getTime() - today) / DAY_MS);
      const reminder = { issueId: issue.id, userId: issue.assigneeId!, dueDate: issue.dueDate!, stage: daysLeft < 0 ? "OVERDUE" : "SOON" };
      const sent = await prisma.dueReminder.findUnique({ where: { issueId_userId_dueDate_stage: reminder } });
      if (sent) continue;
      await prisma.dueReminder.create({ data: reminder });
      await notifyUsers(issue.projectId, [issue.assigneeId], {
        kind: "due",
        title: `${issue.key} is ${daysLeft < 0 ? "overdue" : daysLeft === 0 ? "due today" : "due tomorrow"}`,
        message: issue.title,
        link: issueLink(issue.project.key, issue.key),
      });
    }
  } catch (error) {
    console.error("Failed to send due date reminders:", error);
  }
}

const holder = globalThis as unknown as { __tamamReminders?: NodeJS.Timeout };

/** Called once when the server starts. */
export function startReminderSchedule(): void {
  if (holder.__tamamReminders) return;
  holder.__tamamReminders = setInterval(() => void sendDueReminders(), HOUR_MS);
  holder.__tamamReminders.unref();
  // Soon after starting too, for servers that are restarted often.
  setTimeout(() => void sendDueReminders(), 90_000).unref();
}
