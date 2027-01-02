"use server";

import prisma from "@/lib/db";
import { publishChange } from "@/lib/live";
import { requireProjectAccess, requireProjectPermission, toActionError } from "@/lib/auth/guards";
import { createIssue } from "@/lib/actions/issues";
import { MAX_BULK_BATCH } from "@/lib/bulkIssues";
import { calendarDateKey } from "@/lib/calendarDate";
import { customFieldValueOf, type ImportItem } from "@/lib/issueImport";
import { issueIdForKey } from "@/lib/issueKeys";
import { isValidLabelName } from "@/lib/labels";
import { groupNotifications } from "@/lib/notify";

/** Creating issues from a CSV file. lib/issueImport.ts reads the file and works out the rows. */

/** Of these keys, the ones of issues in this project, for a parent column to refer to. */
export async function findProjectIssueKeys(projectId: string, keys: string[]): Promise<string[]> {
  try {
    await requireProjectAccess(projectId);
    const rows = await prisma.issue.findMany({
      where: { projectId, key: { in: Array.from(new Set(keys.map((k) => k.trim().toUpperCase()))).slice(0, 5000) } },
      select: { key: true },
    });
    return rows.map((r) => r.key);
  } catch {
    return [];
  }
}

export interface ImportResult {
  success: true;
  created: { line: number; id: string; key: string }[];
  failed: { line: number; error: string }[];
}

/**
 * Create one request's worth of the file's issues, parents first.
 * `parents` has the issues made by earlier requests, by line.
 */
export async function importIssues(
  projectId: string,
  items: ImportItem[],
  options: { parents?: Record<number, string>; label?: string } = {}
): Promise<ImportResult | { success: false; error: string }> {
  try {
    const { user } = await requireProjectPermission(projectId, "CREATE_ISSUE");
    if (!Array.isArray(items) || items.length > MAX_BULK_BATCH) {
      return { success: false, error: `At most ${MAX_BULK_BATCH} issues can be imported at a time.` };
    }
    const label = options.label?.trim();
    if (label && !isValidLabelName(label)) return { success: false, error: "Labels can't contain spaces." };
    const [fields, components] = await Promise.all([
      prisma.customField.findMany({ where: { projectId } }),
      prisma.component.findMany({ where: { projectId }, select: { id: true } }),
    ]);

    const made = new Map<number, string>(Object.entries(options.parents ?? {}).map(([line, id]) => [Number(line), id]));
    const created: ImportResult["created"] = [];
    const failed: ImportResult["failed"] = [];
    await groupNotifications(async () => {
      for (const item of items) {
        const fail = (error: string) => failed.push({ line: item.line, error });
        try {
          const bad = fields.find((f) => item.customFieldValues[f.id] && customFieldValueOf(f, item.customFieldValues[f.id]) === null);
          if (bad) {
            fail(`"${bad.name}" can't hold "${item.customFieldValues[bad.id]}".`);
            continue;
          }
          const estimate = item.estimateSeconds;
          if (estimate !== undefined && !(Number.isSafeInteger(estimate) && estimate >= 0)) {
            fail("The time estimate isn't a length of time.");
            continue;
          }
          const parentId = item.parentLine !== undefined ? made.get(item.parentLine) : item.parentKey ? await issueIdForKey(item.parentKey) : null;
          if (item.parentLine !== undefined && !parentId) {
            fail("Its parent couldn't be imported.");
            continue;
          }
          const res = await createIssue({
            projectId,
            title: item.title,
            description: item.description,
            type: item.type,
            priority: item.priority,
            status: item.status,
            assigneeId: item.assigneeId,
            storyPoints: item.storyPoints,
            startDate: calendarDateKey(item.startDate) || null,
            dueDate: calendarDateKey(item.dueDate) || null,
            sprintId: item.sprintId,
            versionId: item.versionId,
            parentId,
            customFieldValues: item.customFieldValues,
            fromElsewhere: true,
          });
          if (!res.success || !res.issue) {
            fail(("error" in res && res.error) || "It couldn't be created.");
            continue;
          }
          const issueId = res.issue.id;
          made.set(item.line, issueId);
          created.push({ line: item.line, id: issueId, key: res.issue.key });

          for (const name of new Set([...item.labels, ...(label ? [label] : [])].filter(isValidLabelName))) {
            const row = await prisma.label.upsert({ where: { projectId_name: { projectId, name } }, create: { projectId, name }, update: {} });
            await prisma.issueLabel.create({ data: { issueId, labelId: row.id } });
          }
          const own = item.componentIds.filter((id) => components.some((c) => c.id === id));
          await prisma.issueComponent.createMany({ data: own.map((componentId) => ({ issueId, componentId })) });
          if (estimate !== undefined) {
            await prisma.issue.update({ where: { id: issueId }, data: { originalEstimateSeconds: estimate, remainingEstimateSeconds: estimate } });
          }
          await prisma.activityLog.create({ data: { issueId, userId: user.id, action: "IMPORTED", field: "issue", newValue: "a CSV file" } });
        } catch (error) {
          console.error(`Failed to import line ${item.line}:`, error);
          if (!made.has(item.line)) fail("Something went wrong with this one.");
        }
      }
    });
    if (created.length) publishChange(projectId);
    return { success: true, created, failed };
  } catch (error) {
    return toActionError(error, "Failed to import the issues");
  }
}
