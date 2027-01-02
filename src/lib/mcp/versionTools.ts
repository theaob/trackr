import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import prisma from "@/lib/db";
import type { SessionUser } from "@/lib/auth/publicUser";
import { requireProjectPermission } from "@/lib/auth/guards";
import {
  addIssuesToVersion,
  createVersion,
  getProjectVersions,
  getVersionReleaseNotesData,
  releaseVersion,
  updateVersion,
} from "@/lib/actions/versions";
import { closedVersionError } from "@/lib/versionRules";
import { todayKey } from "@/lib/calendarDate";
import { getDoneStatusNames } from "@/lib/workflow";
import { ToolError, findProject, matchNamed } from "./lookup";
import {
  CHANGES,
  MAX_LISTED,
  READ_ONLY,
  date,
  guarded,
  issuesIn,
  projectKey,
  releasesPath,
  reply,
  requireFreeVersionName,
  unwrap,
  versionIssues,
  versionName,
  versionNamed,
  versionSummary,
} from "./shared";

export function registerVersionReads(server: McpServer, user: SessionUser) {
  server.registerTool(
    "list_versions",
    {
      title: "List versions",
      description: "Every version of a project, released and archived ones included, with its dates and progress.",
      inputSchema: { project: projectKey },
      annotations: READ_ONLY,
    },
    guarded(async ({ project: key }: { project: string }) => {
      const project = await findProject(user, key);
      const versions = await getProjectVersions(project.id);
      return reply({
        versions: versions.map((v) => ({ ...versionSummary(v), description: v.description, progress: v.issueCount })),
        path: releasesPath(project.key),
      });
    })
  );

  server.registerTool(
    "get_version",
    {
      title: "Get a version",
      description: "One version, released or not: its issues, and release notes written from them in Markdown.",
      inputSchema: { project: projectKey, version: z.string().min(1).describe("The version's name or id") },
      annotations: READ_ONLY,
    },
    guarded(async (args: { project: string; version: string }) => {
      const project = await findProject(user, args.project);
      const versions = await prisma.version.findMany({ where: { projectId: project.id }, select: { id: true, name: true } });
      const data = await getVersionReleaseNotesData(matchNamed(versions, args.version, "version").id);
      if (!data) throw new ToolError("That version couldn't be loaded.");
      const doneNames = await getDoneStatusNames(project.id);
      const issues = data.version.issues;
      return reply({
        ...versionSummary(data.version),
        description: data.version.description,
        issueCount: issues.length,
        unfinishedIssues: issues.filter((i) => !doneNames.includes(i.status)).length,
        issues: issues.slice(0, MAX_LISTED).map((i) => ({
          key: i.key,
          title: i.title,
          type: i.type,
          status: i.status,
          assignee: i.assignee?.name ?? null,
        })),
        releaseNotes: data.markdown,
        path: releasesPath(project.key),
      });
    })
  );
}

export function registerVersionWrites(server: McpServer, user: SessionUser) {
  server.registerTool(
    "create_version",
    {
      title: "Create a version",
      description:
        "Create an unreleased version (a release being planned), optionally with issues in it. Use release_version once it's out.",
      inputSchema: {
        project: projectKey,
        name: versionName,
        description: z.string().max(10_000).optional(),
        start_date: date.optional(),
        release_date: date.optional().describe("When it's planned to be released, YYYY-MM-DD"),
        issues: versionIssues.optional().describe("Keys of issues to put in it. Each leaves the version it was in."),
      },
      annotations: { ...CHANGES, idempotentHint: false },
    },
    guarded(
      async (args: {
        project: string;
        name: string;
        description?: string;
        start_date?: string;
        release_date?: string;
        issues?: string[];
      }) => {
        const project = await findProject(user, args.project);
        await requireProjectPermission(project.id, "MANAGE_VERSIONS");
        await requireFreeVersionName(project.id, args.name);
        const issues = await issuesIn(user, project, args.issues ?? []);
        const { version } = unwrap(
          await createVersion({
            projectId: project.id,
            name: args.name,
            description: args.description,
            startDate: args.start_date,
            releaseDate: args.release_date,
            issueIds: issues.map((i) => i.id),
          })
        );
        return reply({ ...versionSummary(version), issues: issues.map((i) => i.key), path: releasesPath(project.key) });
      }
    )
  );

  server.registerTool(
    "update_version",
    {
      title: "Update a version",
      description:
        "Rename a version, change its description or dates, or add issues to it while it is unreleased. Leave out what shouldn't change; null clears a field. To take an issue out, use update_issue.",
      inputSchema: {
        project: projectKey,
        version: z.string().min(1).describe("The version's name or id, released or not"),
        name: versionName.optional(),
        description: z.string().max(10_000).nullable().optional(),
        start_date: date.nullable().optional(),
        release_date: date.nullable().optional(),
        add_issues: versionIssues.optional().describe("Issue keys. Each leaves the version it was in."),
      },
      annotations: { ...CHANGES, destructiveHint: true, idempotentHint: true },
    },
    guarded(
      async (args: {
        project: string;
        version: string;
        name?: string;
        description?: string | null;
        start_date?: string | null;
        release_date?: string | null;
        add_issues?: string[];
      }) => {
        const { project: key, version: which, add_issues, ...fields } = args;
        const changesFields = Object.values(fields).some((v) => v !== undefined);
        if (!changesFields && !add_issues) throw new ToolError("Nothing to change was given.");
        const project = await findProject(user, key);
        await requireProjectPermission(project.id, "MANAGE_VERSIONS");
        const versions = await prisma.version.findMany({ where: { projectId: project.id, status: { not: "ARCHIVED" } } });
        const found = matchNamed(versions, which, "version");
        if (args.name) await requireFreeVersionName(project.id, args.name, found.id);
        // Before anything changes, so a refusal doesn't leave half of it done.
        const closed = add_issues && closedVersionError(found);
        if (closed) throw new ToolError(closed);
        const issues = await issuesIn(user, project, add_issues ?? []);

        if (changesFields) {
          unwrap(
            await updateVersion(found.id, {
              name: args.name,
              description: args.description,
              startDate: args.start_date,
              releaseDate: args.release_date,
            })
          );
        }
        if (issues.length > 0) unwrap(await addIssuesToVersion(found.id, issues.map((i) => i.id)));
        const version = await prisma.version.findUniqueOrThrow({ where: { id: found.id } });
        return reply({ ...versionSummary(version), addedIssues: issues.map((i) => i.key), path: releasesPath(project.key) });
      }
    )
  );

  server.registerTool(
    "release_version",
    {
      title: "Release a version",
      description:
        "Mark an unreleased version as released. If it has unfinished issues, say what happens to them with unfinished or move_unfinished_to; without either, nothing is released and they are listed, so you can ask. next_version also creates the version after it.",
      inputSchema: {
        project: projectKey,
        version: z.string().min(1).describe("The unreleased version's name or id"),
        release_date: date.optional().describe("YYYY-MM-DD. Default: today"),
        unfinished: z.enum(["keep", "remove"]).optional().describe("Keep unfinished issues in it, or leave them without a version"),
        move_unfinished_to: z
          .string()
          .min(1)
          .optional()
          .describe("Another unreleased version's name or id to move them to, or next_version's name"),
        next_version: versionName.optional().describe("Also create an unreleased version with this name, for the work that comes next"),
      },
      annotations: { ...CHANGES, destructiveHint: true, idempotentHint: false },
    },
    guarded(
      async (args: {
        project: string;
        version: string;
        release_date?: string;
        unfinished?: "keep" | "remove";
        move_unfinished_to?: string;
        next_version?: string;
      }) => {
        if (args.unfinished && args.move_unfinished_to) {
          throw new ToolError("Give unfinished or move_unfinished_to, not both.");
        }
        const project = await findProject(user, args.project);
        await requireProjectPermission(project.id, "MANAGE_VERSIONS");
        const id = await versionNamed(project.id, args.version);
        const sameName = (a?: string, b?: string) => !!a && !!b && a.trim().toLowerCase() === b.trim().toLowerCase();
        const toNext = sameName(args.move_unfinished_to, args.next_version);
        if (args.next_version) await requireFreeVersionName(project.id, args.next_version);
        const target = !toNext && args.move_unfinished_to && (await versionNamed(project.id, args.move_unfinished_to));
        if (target === id) throw new ToolError("Unfinished issues can't move to the version being released.");

        const unfinished = await prisma.issue.findMany({
          where: { versionId: id, status: { notIn: await getDoneStatusNames(project.id) } },
          select: { key: true, title: true, status: true },
          orderBy: { createdAt: "asc" },
        });
        if (unfinished.length > 0 && !args.unfinished && !target && !toNext) {
          return reply(
            {
              error: `Not released: ${unfinished.length} unfinished. Choose unfinished "keep" or "remove", or move_unfinished_to another version.`,
              unfinished: unfinished.slice(0, MAX_LISTED),
            },
            true
          );
        }
        const { version, nextVersion } = unwrap(
          await releaseVersion(id, {
            releaseDate: args.release_date ?? todayKey(),
            // Undefined leaves them where they are; null takes them out.
            moveUnresolvedToVersionId: target || (args.unfinished === "remove" ? null : undefined),
            nextVersionName: args.next_version,
            moveUnresolvedToNext: toNext,
          })
        );
        return reply({
          ...versionSummary(version),
          unfinishedIssues: unfinished.map((i) => i.key),
          ...(nextVersion && { nextVersion: versionSummary(nextVersion) }),
          path: releasesPath(project.key),
        });
      }
    )
  );
}
