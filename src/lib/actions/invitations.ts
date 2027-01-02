"use server";

import { revalidatePath } from "next/cache";
import prisma from "@/lib/db";
import { JOB_TITLES, cleanEmail, cleanName, nameError, passwordError } from "@/lib/auth/accountRules";
import { INVITATION_LIFETIME_MS, findInvitation, invitationPath, newLinkToken } from "@/lib/auth/accountLinks";
import { AuthError, checkProjectPermission, requireInstanceAdmin, toActionError } from "@/lib/auth/guards";
import { hashPassword } from "@/lib/auth/password";
import { startSession } from "@/lib/auth/session";
import { authorityOfRole, canManageRoleWithAuthority } from "@/lib/permissions";
import { emailErrorText, emailSettingsIfOn, recordEmailResult, sendEmail } from "@/lib/email";

const PROJECT_ROLES = ["ADMIN", "MEMBER", "VIEWER"] as const;
export type InvitedRole = (typeof PROJECT_ROLES)[number];

const NO_LONGER_VALID = "This invitation has expired or was already used. Ask for a new one.";

/**
 * Whether this person may give someone this role in the project. Running the
 * install doesn't by itself give access to every project in it.
 */
async function canAddTo(userId: string, projectId: string, role: string): Promise<boolean> {
  const { allowed, role: own } = await checkProjectPermission(userId, projectId, "MANAGE_ACCESS");
  if (!allowed) return false;
  // Nobody hands out more than they have themselves.
  const customRoles = await prisma.customRole.findMany({ where: { projectId }, select: { id: true, name: true, permissions: true } });
  return canManageRoleWithAuthority(authorityOfRole(own, customRoles), authorityOfRole(role, customRoles));
}

/** The invitations still open, and the projects the caller can invite people to. */
export async function getInvitations() {
  try {
    const admin = await requireInstanceAdmin();
    const [invitations, projects, accounts, email] = await Promise.all([
      prisma.invitation.findMany({
        select: {
          id: true,
          email: true,
          projectRole: true,
          expiresAt: true,
          createdAt: true,
          project: { select: { id: true, name: true } },
          invitedBy: { select: { name: true } },
        },
        orderBy: { createdAt: "desc" },
      }),
      prisma.project.findMany({
        where: { archivedAt: null, OR: [{ leadId: admin.id }, { members: { some: { userId: admin.id } } }] },
        select: { id: true, name: true, key: true },
        orderBy: { name: "asc" },
      }),
      prisma.user.findMany({ select: { email: true } }),
      emailSettingsIfOn(),
    ]);
    const addable = await Promise.all(projects.map((p) => canAddTo(admin.id, p.id, "MEMBER")));
    // Someone who got an account another way no longer needs theirs.
    const taken = new Set(accounts.map((a) => a.email.toLowerCase()));
    return {
      success: true as const,
      invitations: invitations.filter((i) => !taken.has(i.email)),
      projects: projects.filter((_, i) => addable[i]),
      emailIsOn: !!email,
    };
  } catch (error) {
    return toActionError(error, "Failed to load the invitations");
  }
}

/**
 * Invite someone to create an account, and optionally into a project. Returns
 * the link, which can't be shown again; inviting the same address again makes
 * a new one and ends the old.
 */
export async function createInvitation(data: { email: string; projectId?: string | null; role?: InvitedRole; sendByEmail?: boolean }) {
  try {
    const admin = await requireInstanceAdmin();
    const email = cleanEmail(data.email);
    if (!email) throw new AuthError("Enter the email address of the person you're inviting.", 400);
    const role = PROJECT_ROLES.find((r) => r === data.role) ?? "MEMBER";
    const projectId = data.projectId || null;
    if (projectId && !(await canAddTo(admin.id, projectId, role))) {
      throw new AuthError("You can't add people to that project with that role.");
    }
    const account = await prisma.user.findUnique({ where: { email }, select: { name: true, deactivatedAt: true } });
    if (account) {
      throw new AuthError(
        account.deactivatedAt
          ? `${account.name} has a deactivated account with this address. Reactivate it instead.`
          : `${account.name} already has an account with this address.`,
        409
      );
    }

    const { token, tokenHash } = newLinkToken();
    const [, invitation] = await prisma.$transaction([
      prisma.invitation.deleteMany({ where: { email } }),
      prisma.invitation.create({
        data: { email, tokenHash, projectId, projectRole: role, invitedById: admin.id, expiresAt: new Date(Date.now() + INVITATION_LIFETIME_MS) },
        include: { project: { select: { name: true } } },
      }),
    ]);

    const path = invitationPath(token);
    let emailed = false;
    let emailError: string | null = null;
    const settings = data.sendByEmail === true ? await emailSettingsIfOn() : null;
    if (settings) {
      try {
        await sendEmail(settings, email, {
          subject: `${admin.name} invited you to Tamam`,
          intro: [
            `${admin.name} invited you to ${invitation.project ? `work on ${invitation.project.name} in Tamam` : "Tamam"}, where their team plans and tracks its work.`,
            "Create your account to get started. The link works once, for 7 days.",
          ],
          button: { label: "Create your account", path },
          footer: "If you weren't expecting this, you can ignore it.",
        });
        emailed = true;
        await recordEmailResult(null);
      } catch (error) {
        console.error("Failed to email an invitation:", error);
        emailError = emailErrorText(error, settings);
      }
    }
    return { success: true as const, path, emailed, emailError };
  } catch (error) {
    return toActionError(error, "Failed to create the invitation");
  }
}

/** Withdraw an invitation: its link stops working. */
export async function revokeInvitation(id: string) {
  try {
    await requireInstanceAdmin();
    await prisma.invitation.deleteMany({ where: { id } });
    return { success: true as const };
  } catch (error) {
    return toActionError(error, "Failed to withdraw the invitation");
  }
}

/** Create the account an invitation link is for, and sign it in. The link is the permission. */
export async function acceptInvitation(token: string, data: { name: string; password: string; role?: string }) {
  try {
    const invitation = await findInvitation(token);
    if (!invitation) return { success: false as const, error: NO_LONGER_VALID };

    const name = cleanName(data.name);
    const problem = nameError(name) ?? passwordError(data.password);
    if (problem) return { success: false as const, error: problem };
    const passwordHash = await hashPassword(data.password);

    // Whoever invited them may have lost the project, or the right to add people to it, since.
    const { project, projectRole, invitedById } = invitation;
    const joins = project && !project.archivedAt && invitedById && (await canAddTo(invitedById, project.id, projectRole)) ? project : null;

    const userId = await prisma.$transaction(async (tx) => {
      // Deleting it first lets only one of two people with the same link through.
      if ((await tx.invitation.deleteMany({ where: { id: invitation.id } })).count === 0) throw new AuthError(NO_LONGER_VALID, 410);
      if (await tx.user.findUnique({ where: { email: invitation.email }, select: { id: true } })) {
        throw new AuthError("There's already an account with this email address. Sign in instead.", 409);
      }
      const user = await tx.user.create({
        data: {
          name,
          email: invitation.email,
          passwordHash,
          authProvider: "LOCAL",
          role: JOB_TITLES.find((t) => t === data.role) ?? JOB_TITLES[0],
          projectMembers: joins ? { create: { projectId: joins.id, role: projectRole } } : undefined,
        },
        select: { id: true },
      });
      return user.id;
    });
    await startSession(userId);
    try {
      revalidatePath("/", "layout");
    } catch {}
    return { success: true as const, path: joins ? `/projects/${joins.key}/board` : "/home" };
  } catch (error) {
    return toActionError(error, "Failed to create your account");
  }
}
