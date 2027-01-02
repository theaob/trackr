import crypto from "crypto";
import prisma from "@/lib/db";
import { tokenProjectIds } from "@/lib/auth/tokens";
import { PUBLIC_USER_SELECT, type SessionUser } from "@/lib/auth/publicUser";

/**
 * Links that take one image for one issue, for a short while. Claude can ask
 * for one and send a file straight from disk, where passing it as a tool's
 * argument would mean writing the whole image out as text.
 *
 * Kept in memory: Tamam runs as one process, and a link lost to a restart only
 * has to be asked for again.
 */

interface UploadLink {
  issueId: string;
  issueKey: string;
  fileName?: string;
  /** The access token it was asked for with; revoking that ends the link too. */
  tokenId: string;
  expiresAt: number;
}

export const UPLOAD_LINK_MINUTES = 10;
const MAX_LINKS = 1000;

const holder = globalThis as unknown as { __tamamUploadLinks?: Map<string, UploadLink> };
// On globalThis because Next bundles routes separately.
const links = (holder.__tamamUploadLinks ??= new Map());

/** The path to send the image to. */
export function createUploadLink(link: Omit<UploadLink, "expiresAt">): string {
  const now = Date.now();
  for (const [id, { expiresAt }] of links) if (expiresAt <= now) links.delete(id);
  // Oldest first.
  while (links.size >= MAX_LINKS) links.delete(links.keys().next().value!);
  const id = crypto.randomBytes(24).toString("base64url");
  links.set(id, { ...link, expiresAt: now + UPLOAD_LINK_MINUTES * 60_000 });
  return `/api/v1/uploads/${id}`;
}

/**
 * Use a link up: what it's for and whose it is, or null when it has expired,
 * been used, or its owner lost access. `giveBack` makes it good for another
 * try when the upload didn't work.
 */
export async function takeUploadLink(id: string): Promise<{ link: UploadLink; user: SessionUser; projectIds: string[] | null; giveBack: () => void } | null> {
  const link = links.get(id);
  links.delete(id);
  if (!link || link.expiresAt <= Date.now()) return null;

  const token = await prisma.personalAccessToken.findUnique({
    where: { id: link.tokenId },
    select: { canWrite: true, projectIds: true, revokedAt: true, expiresAt: true, user: { select: { ...PUBLIC_USER_SELECT, deactivatedAt: true } } },
  });
  if (!token || !token.canWrite || token.revokedAt || (token.expiresAt && token.expiresAt < new Date())) return null;
  const { deactivatedAt, ...user } = token.user;
  return deactivatedAt ? null : { link, user, projectIds: tokenProjectIds(token.projectIds), giveBack: () => links.set(id, link) };
}
