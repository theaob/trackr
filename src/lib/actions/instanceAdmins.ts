"use server";

import prisma from "@/lib/db";
import { revalidatePath } from "next/cache";
import { endAdminLinks, usesPassword } from "@/lib/auth/accountLinks";
import { PUBLIC_USER_SELECT } from "@/lib/auth/publicUser";
import { AuthError, requireInstanceAdmin, toActionError } from "@/lib/auth/guards";

/** Every account with its instance-level permissions, for the Users settings tab. */
export async function getInstanceUsers() {
  try {
    await requireInstanceAdmin();
    const users = await prisma.user.findMany({
      select: { ...PUBLIC_USER_SELECT, isInstanceAdmin: true, deactivatedAt: true, authProvider: true, passwordHash: true },
      orderBy: { name: "asc" },
    });
    return users.map(({ authProvider, passwordHash, ...user }) => ({ ...user, usesPassword: usesPassword({ authProvider, passwordHash }) }));
  } catch (error) {
    if (!(error instanceof AuthError)) console.error("Failed to fetch instance users:", error);
    return [];
  }
}

export async function setUserInstanceAdmin(userId: string, isInstanceAdmin: boolean) {
  try {
    await requireInstanceAdmin();

    await prisma.$transaction(async (tx) => {
      if (!isInstanceAdmin) {
        const others = await tx.user.count({
          where: { isInstanceAdmin: true, deactivatedAt: null, id: { not: userId } },
        });
        if (others === 0) {
          throw new AuthError("There must always be at least one instance administrator.", 409);
        }
      }
      await tx.user.update({ where: { id: userId }, data: { isInstanceAdmin } });
      if (!isInstanceAdmin) await endAdminLinks(tx, userId);
    });

    try {
      revalidatePath("/settings");
      revalidatePath("/", "layout");
    } catch {}

    return { success: true as const };
  } catch (error) {
    return toActionError(error, "Failed to update instance administrator");
  }
}

/**
 * Projects that would be left without their lead, or without any administrator
 * who can sign in, if this person's account were deactivated.
 */
async function projectsRunBy(userId: string) {
  const projects = await prisma.project.findMany({
    where: { OR: [{ leadId: userId }, { members: { some: { userId, role: "ADMIN" } } }] },
    select: {
      id: true,
      key: true,
      name: true,
      leadId: true,
      lead: { select: { deactivatedAt: true } },
      members: { where: { role: "ADMIN", userId: { not: userId }, user: { deactivatedAt: null } }, select: { id: true }, take: 1 },
    },
    orderBy: { name: "asc" },
  });
  return projects.filter((p) => p.leadId === userId || (p.members.length === 0 && (!p.lead || !!p.lead.deactivatedAt)));
}

/** How many issues that aren't done are assigned to someone, leaving out archived projects. */
async function countOpenIssues(userId: string): Promise<number> {
  const counts = await prisma.issue.groupBy({
    by: ["projectId", "status"],
    where: { assigneeId: userId, project: { archivedAt: null } },
    _count: { _all: true },
  });
  const done = await prisma.workflowStatus.findMany({
    where: { projectId: { in: counts.map((c) => c.projectId) }, category: "DONE" },
    select: { projectId: true, name: true },
  });
  const doneKeys = new Set(done.map((s) => `${s.projectId}:${s.name}`));
  return counts.filter((c) => !doneKeys.has(`${c.projectId}:${c.status}`)).reduce((sum, c) => sum + c._count._all, 0);
}

/** What deactivating an account would leave behind, to show before doing it. */
export async function getDeactivationImpact(userId: string) {
  try {
    await requireInstanceAdmin();
    const [projects, openIssues] = await Promise.all([projectsRunBy(userId), countOpenIssues(userId)]);
    return { success: true as const, projects: projects.map(({ key, name }) => ({ key, name })), openIssues };
  } catch (error) {
    return toActionError(error, "Failed to check the account");
  }
}

/**
 * Close someone's account without deleting anything they did. Their sessions
 * end, their access tokens are revoked and they can't sign in until an
 * instance administrator reactivates them. `successorId` takes over the
 * projects that would otherwise have nobody running them.
 */
export async function deactivateUser(userId: string, successorId?: string | null) {
  try {
    const admin = await requireInstanceAdmin();
    if (userId === admin.id) throw new AuthError("You can't deactivate your own account.", 409);

    const projects = await projectsRunBy(userId);
    if (projects.length > 0) {
      const successor =
        successorId && successorId !== userId
          ? await prisma.user.findUnique({ where: { id: successorId }, select: { deactivatedAt: true } })
          : null;
      if (!successor || successor.deactivatedAt) {
        throw new AuthError(`Choose someone with an active account to take over ${projects.map((p) => p.name).join(", ")}.`, 409);
      }
    }

    const user = await prisma.$transaction(async (tx) => {
      const existing = await tx.user.findUnique({ where: { id: userId }, select: { deactivatedAt: true, isInstanceAdmin: true } });
      if (!existing) throw new AuthError("User not found.", 404);

      const updated = await tx.user.update({
        where: { id: userId },
        // A new session version ends every session, even after reactivating.
        data: { deactivatedAt: existing.deactivatedAt ?? new Date(), sessionVersion: { increment: 1 } },
        select: { name: true, deactivatedAt: true },
      });
      // Two administrators could be deactivating each other at the same time.
      if ((await tx.user.count({ where: { isInstanceAdmin: true, deactivatedAt: null } })) === 0) {
        throw new AuthError("There must always be at least one instance administrator.", 409);
      }
      await tx.personalAccessToken.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
      if (existing.isInstanceAdmin) await endAdminLinks(tx, userId);

      for (const project of projects) {
        await tx.projectMember.upsert({
          where: { projectId_userId: { projectId: project.id, userId: successorId! } },
          create: { projectId: project.id, userId: successorId!, role: "ADMIN" },
          update: { role: "ADMIN", customRoleId: null },
        });
        if (project.leadId === userId) {
          await tx.project.update({ where: { id: project.id }, data: { leadId: successorId! } });
        }
      }
      return updated;
    });

    try {
      revalidatePath("/", "layout");
    } catch {}
    return { success: true as const, deactivatedAt: user.deactivatedAt, openIssues: await countOpenIssues(userId) };
  } catch (error) {
    return toActionError(error, "Failed to deactivate the account");
  }
}

/** Let someone sign in again, with the project roles they had. Revoked access tokens stay revoked. */
export async function reactivateUser(userId: string) {
  try {
    await requireInstanceAdmin();
    await prisma.user.update({ where: { id: userId }, data: { deactivatedAt: null } });
    try {
      revalidatePath("/", "layout");
    } catch {}
    return { success: true as const };
  } catch (error) {
    return toActionError(error, "Failed to reactivate the account");
  }
}

export async function setSelfRegistrationOpen(open: boolean) {
  try {
    await requireInstanceAdmin();
    await prisma.instanceSettings.upsert({
      where: { id: "default" },
      create: { id: "default", allowSelfRegistration: open },
      update: { allowSelfRegistration: open },
    });
    return { success: true as const };
  } catch (error) {
    return toActionError(error, "Failed to update self-registration");
  }
}
