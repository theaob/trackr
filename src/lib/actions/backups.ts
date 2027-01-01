"use server";

import prisma from "@/lib/db";
import { AuthError, requireInstanceAdmin, toActionError } from "@/lib/auth/guards";
import {
  BackupError,
  createBackup,
  deleteBackupFile,
  getBackupSettings,
  isBackupRunning,
  listBackups,
  runDueBackup,
} from "@/lib/backup";

const KEEP_CHOICES = [7, 14, 30];

/** The backups on disk and how automatic ones are set up, for the Backups settings tab. */
export async function getBackups() {
  try {
    await requireInstanceAdmin();
    const [backups, settings] = await Promise.all([listBackups(), getBackupSettings()]);
    return { success: true as const, backups, settings, running: isBackupRunning() };
  } catch (error) {
    return toActionError(error, "Failed to load backups");
  }
}

export async function createBackupNow() {
  try {
    await requireInstanceAdmin();
    return { success: true as const, backup: await createBackup("manual") };
  } catch (error) {
    if (error instanceof BackupError) return { success: false as const, error: error.message };
    return toActionError(error, "Failed to make a backup");
  }
}

export async function deleteBackup(name: string) {
  try {
    await requireInstanceAdmin();
    await deleteBackupFile(name);
    return { success: true as const };
  } catch (error) {
    if (error instanceof BackupError) return { success: false as const, error: error.message };
    return toActionError(error, "Failed to delete the backup");
  }
}

export async function saveBackupSettings(settings: { automatic: boolean; keep: number }) {
  try {
    await requireInstanceAdmin();
    const automatic = settings.automatic === true;
    if (!KEEP_CHOICES.includes(settings.keep)) throw new AuthError(`Keep ${KEEP_CHOICES.join(", ")} backups.`, 400);

    const data = {
      automaticBackups: automatic,
      automaticBackupsKept: settings.keep,
      // Turned off, an old failure is no longer news.
      ...(!automatic && { lastBackupError: null }),
    };
    await prisma.instanceSettings.upsert({ where: { id: "default" }, create: { id: "default", ...data }, update: data });
    // The first one is made right away rather than at the next hourly check.
    if (automatic) void runDueBackup();
    return { success: true as const };
  } catch (error) {
    return toActionError(error, "Failed to save the backup settings");
  }
}
