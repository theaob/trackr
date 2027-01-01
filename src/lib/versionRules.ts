import type { VersionStatus } from "@/types";

type VersionState = { name: string; status: string };

/** Whether issues can be put in a version. What has shipped, or been put away, keeps the issues it had. */
export function takesIssues(version: Pick<VersionState, "status">): boolean {
  return version.status === "UNRELEASED";
}

/** Why issues can't be put in this version, or null when they can. */
export function closedVersionError(version: VersionState): string | null {
  if (takesIssues(version)) return null;
  return version.status === "ARCHIVED"
    ? `${version.name} is archived, so issues can't be added to it. Restore it first.`
    : `${version.name} is released, so issues can't be added to it. Mark it as unreleased first.`;
}

/**
 * The state an archived version goes back to. Versions archived before 0.48.1
 * didn't record it; releasing one always dates it, so a date that has passed
 * is the best sign that it was released.
 */
export function statusAfterUnarchive(
  version: { statusBeforeArchive: string | null; releaseDate: Date | null },
  now = new Date()
): VersionStatus {
  if (version.statusBeforeArchive) return version.statusBeforeArchive === "RELEASED" ? "RELEASED" : "UNRELEASED";
  return version.releaseDate && version.releaseDate <= now ? "RELEASED" : "UNRELEASED";
}
