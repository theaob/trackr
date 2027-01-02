"use server";

import prisma from "@/lib/db";
import { cleanEmail } from "@/lib/auth/accountRules";
import { AuthError, requireInstanceAdmin, requireUser, toActionError } from "@/lib/auth/guards";
import { SMTP_SECURITY, emailErrorText, emailSettingsIfOn, loadEmailSettings, recordEmailResult, sendEmail, type SmtpSecurity } from "@/lib/email";
import { EMAIL_SETTING_OF, forgetEmailFailures } from "@/lib/emailNotifications";

export interface EmailSettingsForm {
  enabled: boolean;
  host: string;
  port: number;
  security: SmtpSecurity;
  user: string;
  from: string;
  appUrl: string;
}

/** The mail server's settings for the Email settings tab. The password itself never leaves the server. */
export async function getEmailSettings() {
  try {
    await requireInstanceAdmin();
    const row = await prisma.instanceSettings.findUnique({ where: { id: "default" } });
    const settings: EmailSettingsForm = {
      enabled: row?.emailEnabled ?? false,
      host: row?.smtpHost ?? "",
      port: row?.smtpPort ?? 587,
      security: SMTP_SECURITY.find((s) => s === row?.smtpSecurity) ?? "STARTTLS",
      user: row?.smtpUser ?? "",
      from: row?.emailFrom ?? "",
      appUrl: row?.appUrl ?? "",
    };
    return { success: true as const, settings, hasPassword: !!row?.smtpPassword, lastError: row?.lastEmailError ?? null };
  } catch (error) {
    return toActionError(error, "Failed to load the email settings");
  }
}

/** The address people reach Tamam at, or null when it isn't one. */
function cleanAppUrl(value: string): string | null {
  try {
    const url = new URL(value.trim());
    return url.protocol === "https:" || url.protocol === "http:" ? url.origin : null;
  } catch {
    return null;
  }
}

/** Saves the mail server. `password` is undefined to keep the one that's stored. */
export async function saveEmailSettings(form: EmailSettingsForm, password?: string) {
  try {
    await requireInstanceAdmin();
    const host = String(form.host ?? "").trim();
    const user = String(form.user ?? "").trim() || null;
    const port = Number(form.port);
    const from = cleanEmail(form.from);
    const appUrl = cleanAppUrl(String(form.appUrl ?? ""));
    if (!/^[A-Za-z0-9.:-]+$/.test(host)) throw new AuthError("Enter the mail server's name, such as smtp.example.com.", 400);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new AuthError("The port must be a number from 1 to 65535.", 400);
    if (!SMTP_SECURITY.includes(form.security)) throw new AuthError("Choose how to connect to the mail server.", 400);
    if (!from) throw new AuthError("Enter the email address to send from.", 400);
    if (!appUrl) throw new AuthError("Enter the address people open Tamam at, starting with https:// or http://.", 400);

    const current = await prisma.instanceSettings.findUnique({ where: { id: "default" } });
    let smtpPassword = password === undefined ? (current?.smtpPassword ?? null) : password || null;
    if (!user) smtpPassword = null;
    // The stored password is only ever sent to the server and user it was entered for.
    else if (password === undefined && smtpPassword && (host !== current?.smtpHost || user !== current.smtpUser)) {
      throw new AuthError("Enter the password again: the server or username changed.", 400);
    }

    const data = {
      emailEnabled: form.enabled === true,
      smtpHost: host,
      smtpPort: port,
      smtpSecurity: form.security,
      smtpUser: user,
      smtpPassword,
      emailFrom: from,
      appUrl,
      lastEmailError: null,
    };
    await prisma.instanceSettings.upsert({ where: { id: "default" }, create: { id: "default", ...data }, update: data });
    forgetEmailFailures();
    return { success: true as const };
  } catch (error) {
    return toActionError(error, "Failed to save the email settings");
  }
}

/** Sends the caller a message with the saved settings, whether or not email is turned on. */
export async function sendTestEmail() {
  try {
    const admin = await requireInstanceAdmin();
    const settings = await loadEmailSettings();
    if (!settings) throw new AuthError("Save the mail server's settings first.", 400);
    try {
      await sendEmail(settings, admin.email, {
        subject: "Tamam can send email",
        intro: ["This is the test you asked for. The mail server is set up correctly."],
        button: { label: "Open Tamam", path: "/home" },
        footer: "Sent from System settings in Tamam.",
      });
    } catch (error) {
      const message = emailErrorText(error, settings);
      await recordEmailResult(message);
      return { success: false as const, error: message };
    }
    await recordEmailResult(null);
    forgetEmailFailures();
    return { success: true as const, to: admin.email };
  } catch (error) {
    return toActionError(error, "Failed to send the test email");
  }
}

export type EmailPreferences = Record<(typeof EMAIL_SETTING_OF)[keyof typeof EMAIL_SETTING_OF], boolean>;

const PREFERENCES = Object.values(EMAIL_SETTING_OF);
const PREFERENCE_SELECT = Object.fromEntries(PREFERENCES.map((name) => [name, true])) as Record<(typeof PREFERENCES)[number], true>;

/** Which notifications the caller also gets by email, and whether this install sends any. */
export async function getEmailPreferences() {
  try {
    const user = await requireUser();
    const preferences: EmailPreferences = await prisma.user.findUniqueOrThrow({ where: { id: user.id }, select: PREFERENCE_SELECT });
    return { success: true as const, preferences, email: user.email, emailIsOn: !!(await emailSettingsIfOn()), isAdmin: !!user.isInstanceAdmin };
  } catch (error) {
    return toActionError(error, "Failed to load your email settings");
  }
}

export async function saveEmailPreferences(changes: Partial<EmailPreferences>) {
  try {
    const user = await requireUser();
    const data = Object.fromEntries(PREFERENCES.filter((name) => typeof changes?.[name] === "boolean").map((name) => [name, changes[name]]));
    await prisma.user.update({ where: { id: user.id }, data });
    return { success: true as const };
  } catch (error) {
    return toActionError(error, "Failed to save your email settings");
  }
}
