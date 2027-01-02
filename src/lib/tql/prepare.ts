import prisma from "@/lib/db";
import { DEFAULT_WORKFLOW_STATUSES, FALLBACK_DONE_STATUS_NAMES } from "@/lib/workflow";
import { TQLCompiler, type StatusCategoryGroup, type TQLCompiledQuery, type TQLStatusCategory } from "./compiler";
import type { TQLCustomField } from "./customFields";
import { checkTql, usesCustomFields } from "./unsupported";
import { parseFieldOptions } from "@/lib/customFieldValues";
import type { CustomFieldType } from "@/types";

/**
 * From TQL text to a database query, for everything that runs TQL: the Issues
 * page, the REST API, webhook filters and Claude. A query that isn't fully
 * understood is an error, never a wider search than was asked for.
 */
export async function prepareTql(
  tql: string,
  scope: {
    /** Only issues in these projects can match. */
    projectIds: string[];
    /** Whoever currentUser() is; nobody for a filter that runs on its own. */
    userId?: string | null;
    /** See TQLCompilerContext.emailMatchProjectIds. */
    emailMatchProjectIds?: string[];
  }
): Promise<({ ok: true } & TQLCompiledQuery) | { ok: false; error: string }> {
  let checked = checkTql(tql);
  if (!checked.ok) return checked;

  let customFields: TQLCustomField[] | undefined;
  if (usesCustomFields(checked.query)) {
    customFields = await customFieldsIn(scope.projectIds);
    checked = checkTql(tql, customFields);
    if (!checked.ok) return checked;
  }

  const inScope = { projectId: { in: scope.projectIds } };
  const [activeSprints, unreleasedVersions, statusCategories] = await Promise.all([
    prisma.sprint.findMany({ where: { ...inScope, status: "ACTIVE" }, select: { id: true } }),
    prisma.version.findMany({ where: { ...inScope, status: "UNRELEASED" }, select: { id: true } }),
    statusCategoryGroups(scope.projectIds),
  ]);

  const compiler = new TQLCompiler({
    currentUserId: scope.userId,
    accessibleProjectIds: scope.projectIds,
    emailMatchProjectIds: scope.emailMatchProjectIds,
    activeSprintIds: activeSprints.map((s) => s.id),
    unreleasedVersionIds: unreleasedVersions.map((v) => v.id),
    statusCategories,
    customFields,
  });
  return { ok: true, ...compiler.compile(checked.query) };
}

/** The custom fields a query over these projects can use. */
export async function customFieldsIn(projectIds: string[]): Promise<TQLCustomField[]> {
  const fields = await prisma.customField.findMany({
    where: { projectId: { in: projectIds } },
    select: { id: true, projectId: true, name: true, type: true, options: true },
  });
  return fields.map((f) => ({ ...f, type: f.type as CustomFieldType, options: parseFieldOptions(f.options) }));
}

/**
 * What to do, in progress and done mean in each project. Projects whose
 * workflows agree share a group, so the query stays small: most use the
 * default workflow.
 */
export async function statusCategoryGroups(projectIds: string[]): Promise<StatusCategoryGroup[]> {
  const rows = await prisma.workflowStatus.findMany({
    where: { projectId: { in: projectIds } },
    select: { projectId: true, name: true, category: true },
    orderBy: { name: "asc" },
  });
  const rowsOf = new Map<string, { name: string; category: string }[]>();
  for (const row of rows) rowsOf.set(row.projectId, [...(rowsOf.get(row.projectId) ?? []), row]);

  const groups = new Map<string, StatusCategoryGroup>();
  for (const projectId of projectIds) {
    // A project nobody has opened yet hasn't had its workflow created.
    const own = rowsOf.get(projectId) ?? DEFAULT_WORKFLOW_STATUSES;
    const named = (category: TQLStatusCategory) => own.filter((s) => s.category === category).map((s) => s.name);
    const done = named("DONE");
    const statuses = {
      TODO: named("TODO"),
      IN_PROGRESS: named("IN_PROGRESS"),
      DONE: done.length > 0 ? done : FALLBACK_DONE_STATUS_NAMES,
    };
    const key = JSON.stringify(statuses);
    const group = groups.get(key);
    if (group) group.projectIds.push(projectId);
    else groups.set(key, { projectIds: [projectId], statuses });
  }
  return [...groups.values()];
}
