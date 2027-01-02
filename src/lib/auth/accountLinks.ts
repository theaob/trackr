/**
 * Links that let someone in without a password: invitations and password
 * resets. The database keeps only a hash of each, so a link is shown once and
 * a backup holds none that work.
 *
 * Deliberately not a "use server" file: nothing here checks who is asking.
 */

import crypto from "crypto";
import type { Prisma } from "@prisma/client";
import prisma from "@/lib/db";

const HOUR_MS = 60 * 60 * 1000;
export const INVITATION_LIFETIME_MS = 7 * 24 * HOUR_MS;
/** Made by an administrator, who may not reach the person right away. */
export const ADMIN_RESET_LIFETIME_MS = 24 * HOUR_MS;
/** Asked for on the sign-in page. */
export const OWN_RESET_LIFETIME_MS = HOUR_MS;

export const invitationPath = (token: string) => `/invite/${token}`;
export const resetPath = (token: string) => `/reset-password/${token}`;

export function newLinkToken(): { token: string; tokenHash: string } {
  const token = crypto.randomBytes(32).toString("base64url");
  return { token, tokenHash: hashLinkToken(token) };
}

export function hashLinkToken(token: unknown): string {
  return crypto.createHash("sha256").update(typeof token === "string" ? token : "").digest("hex");
}

/** The invitation a link belongs to, while it can still be used. */
export async function findInvitation(token: unknown) {
  return prisma.invitation.findFirst({
    where: { tokenHash: hashLinkToken(token), expiresAt: { gt: new Date() } },
    include: { invitedBy: { select: { name: true } }, project: { select: { id: true, key: true, name: true, archivedAt: true } } },
  });
}

/** The password reset a link belongs to, while it can still be used. */
export async function findPasswordReset(token: unknown) {
  return prisma.passwordReset.findFirst({
    where: { tokenHash: hashLinkToken(token), expiresAt: { gt: new Date() }, user: { deactivatedAt: null } },
    include: { user: { select: { id: true, name: true, email: true } } },
  });
}

/**
 * Whether someone signs in with a password here, or could start to. Accounts
 * that only ever used single sign-on are left to the identity provider.
 */
export function usesPassword(user: { authProvider: string; passwordHash: string | null }): boolean {
  return user.authProvider !== "SSO" || !!user.passwordHash;
}

/**
 * For when someone stops being an administrator: what they invited ends, and
 * so does every open reset link, since they may have kept one. Anyone who
 * still needs one can ask again.
 */
export async function endAdminLinks(tx: Prisma.TransactionClient, adminId: string): Promise<void> {
  await tx.invitation.deleteMany({ where: { invitedById: adminId } });
  await tx.passwordReset.deleteMany({});
}
