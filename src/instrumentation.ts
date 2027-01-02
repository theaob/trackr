/** Next runs this once when the server starts. */
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { startBackupSchedule } = await import("@/lib/backup");
    startBackupSchedule();
    const { startEmailSchedule } = await import("@/lib/emailNotifications");
    startEmailSchedule();
    const { startReminderSchedule } = await import("@/lib/dueReminders");
    startReminderSchedule();
  }
}
