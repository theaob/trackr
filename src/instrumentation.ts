/** Next runs this once when the server starts. */
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { fillNumberValues } = await import("@/lib/customFieldNumbers");
    await fillNumberValues().catch((error) => console.error("Couldn't prepare number fields for searching:", error));
    const { startBackupSchedule } = await import("@/lib/backup");
    startBackupSchedule();
    const { startEmailSchedule } = await import("@/lib/emailNotifications");
    startEmailSchedule();
    const { startReminderSchedule } = await import("@/lib/dueReminders");
    startReminderSchedule();
    const { startWebhookRetries } = await import("@/lib/webhookEvents");
    startWebhookRetries();
  }
}
