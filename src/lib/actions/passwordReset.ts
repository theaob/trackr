"use server";

import { headers } from "next/headers";
import prisma from "@/lib/db";
import { cleanEmail, passwordError } from "@/lib/auth/accountRules";
import {
  ADMIN_RESET_LIFETIME_MS,
  OWN_RESET_LIFETIME_MS,
  findPasswordReset,
  newLinkToken,
  resetPath,
  usesPassword,
} from "@/lib/auth/accountLinks";
import { clientAddressFrom, resetByAddress, resetByClient, signInByAccount, tooManyAttemptsMessage } from "@/lib/auth/attemptLimiter";
import { AuthError, requireInstanceAdmin, toActionError } from "@/lib/auth/guards";
import { hashPassword } from "@/lib/auth/password";
import { startSession } from "@/lib/auth/session";
import { emailErrorText, emailSettingsIfOn, recordEmailResult, sendEmail, type EmailSettings } from "@/lib/email";

const NO_LONGER_VALID = "This link has expired or was already used. Ask for a new one.";

const resetEmail = (name: string, path: string, lasts: string) => ({
  subject: "Choose a new password for Tamam",
  intro: [`Hello ${name},`, `Use this link to choose a new password. It works once, for ${lasts}.`],
  button: { label: "Choose a new password", path },
  footer: "If you didn't ask for this, you can ignore it: your password stays as it is.",
});

/** Whether the sign-in page can email someone a reset link. Public: it's read before anyone is signed in. */
export async function canResetPasswordByEmail(): Promise<boolean> {
  try {
    return !!(await emailSettingsIfOn());
  } catch {
    return false;
  }
}

/**
 * Make a link that lets someone choose a new password, for an administrator to
 * pass on. Nothing about the account changes until it's used.
 */
export async function createPasswordResetLink(userId: string, options: { sendByEmail?: boolean } = {}) {
  try {
    const admin = await requireInstanceAdmin();
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, name: true, email: true, authProvider: true, passwordHash: true, deactivatedAt: true },
    });
    if (!user) throw new AuthError("User not found.", 404);
    if (user.deactivatedAt) throw new AuthError("This account is deactivated. Reactivate it first.", 409);
    if (!usesPassword(user)) throw new AuthError(`${user.name} signs in through single sign-on, so there's no password to reset here.`, 409);

    const { token, tokenHash } = newLinkToken();
    await prisma.$transaction([
      prisma.passwordReset.deleteMany({ where: { userId } }),
      prisma.passwordReset.create({ data: { userId, tokenHash, expiresAt: new Date(Date.now() + ADMIN_RESET_LIFETIME_MS) } }),
      // Whoever holds the link can sign in as them, so they hear of it.
      prisma.notification.create({
        data: {
          userId,
          title: "A password reset link was made for you",
          message: `${admin.name} made a link that lets you choose a new password. If you didn't ask for it, talk to them.`,
        },
      }),
    ]);

    const path = resetPath(token);
    let emailed = false;
    let emailError: string | null = null;
    const settings = options.sendByEmail === true ? await emailSettingsIfOn() : null;
    if (settings) {
      try {
        await sendEmail(settings, user.email, resetEmail(user.name, path, "24 hours"));
        emailed = true;
        await recordEmailResult(null);
      } catch (error) {
        console.error("Failed to email a password reset link:", error);
        emailError = emailErrorText(error, settings);
      }
    }
    return { success: true as const, path, emailed, emailError };
  } catch (error) {
    return toActionError(error, "Failed to make a reset link");
  }
}

/**
 * "Forgot password?" on the sign-in page. The answer is the same, and takes as
 * long, whether or not there's such an account.
 */
export async function requestPasswordReset(address: string) {
  try {
    const settings = await emailSettingsIfOn();
    if (!settings) return { success: false as const, error: "This install doesn't send email. Ask an administrator for a reset link." };
    const email = cleanEmail(address);
    if (!email) return { success: false as const, error: "Enter your email address." };

    const client = clientAddressFrom(await headers());
    const wait = Math.max(resetByAddress.retryAfterMs(email), client ? resetByClient.retryAfterMs(client) : 0);
    if (wait > 0) return { success: false as const, error: tooManyAttemptsMessage(wait) };
    resetByAddress.recordFailure(email);
    if (client) resetByClient.recordFailure(client);

    void sendOwnReset(email, settings);
    return { success: true as const };
  } catch (error) {
    return toActionError(error, "Failed to send the email");
  }
}

async function sendOwnReset(email: string, settings: EmailSettings) {
  try {
    const user = await prisma.user.findUnique({
      where: { email },
      select: { id: true, name: true, email: true, authProvider: true, passwordHash: true, deactivatedAt: true },
    });
    if (!user || user.deactivatedAt || !usesPassword(user)) return;
    const { token, tokenHash } = newLinkToken();
    await prisma.passwordReset.deleteMany({ where: { expiresAt: { lt: new Date() } } });
    await prisma.passwordReset.create({ data: { userId: user.id, tokenHash, expiresAt: new Date(Date.now() + OWN_RESET_LIFETIME_MS) } });
    await sendEmail(settings, user.email, resetEmail(user.name, resetPath(token), "an hour"));
    await recordEmailResult(null);
  } catch (error) {
    console.error("Failed to email a password reset link:", error);
    await recordEmailResult(emailErrorText(error, settings)).catch(() => {});
  }
}

/** Set a new password with a reset link and sign in. The link is the permission. Every earlier session ends. */
export async function resetPassword(token: string, newPassword: string, options: { revokeTokens?: boolean } = {}) {
  try {
    const reset = await findPasswordReset(token);
    if (!reset) return { success: false as const, error: NO_LONGER_VALID };
    const problem = passwordError(newPassword);
    if (problem) return { success: false as const, error: problem };
    const passwordHash = await hashPassword(newPassword);

    await prisma.$transaction(async (tx) => {
      // Deleting it first lets only one of two people with the same link through.
      if ((await tx.passwordReset.deleteMany({ where: { id: reset.id } })).count === 0) throw new AuthError(NO_LONGER_VALID, 410);
      await tx.user.update({
        where: { id: reset.userId },
        data: { passwordHash, sessionVersion: { increment: 1 }, passwordResets: { deleteMany: {} } },
      });
      if (options.revokeTokens === true) {
        await tx.personalAccessToken.updateMany({ where: { userId: reset.userId, revokedAt: null }, data: { revokedAt: new Date() } });
      }
    });
    signInByAccount.reset(reset.user.email.toLowerCase());
    await startSession(reset.userId);
    return { success: true as const };
  } catch (error) {
    return toActionError(error, "Failed to change your password");
  }
}
