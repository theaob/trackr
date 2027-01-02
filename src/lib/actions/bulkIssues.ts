"use server";

import prisma from "@/lib/db";
import { projectIdForIssue, requireProjectPermission, toActionError } from "@/lib/auth/guards";
import { addIssueComponent, removeIssueComponent } from "@/lib/actions/components";
import { setIssueCustomFieldValue } from "@/lib/actions/customFields";
import { deleteIssue, updateIssue } from "@/lib/actions/issues";
import { addIssueLabel, removeIssueLabel } from "@/lib/actions/labels";
import { withoutRules } from "@/lib/automation";
import { calendarDateKey } from "@/lib/calendarDate";
import { MAX_BULK_BATCH, hasChanges, type BulkChanges, type BulkFields, type BulkResult, type BulkUndo } from "@/lib/bulkIssues";
import { groupNotifications } from "@/lib/notify";
import { getBacklogStatusNames, getInitialStatusName } from "@/lib/workflow";

/**
 * The same change to many issues. Each goes through the action that makes it
 * to one issue, so permissions, workflows, history and webhooks are the same;
 * an issue that can't be changed doesn't hold up the rest.
 */

type Failure = { success: false; error: string };

function batch(issueIds: string[]): string[] | Failure {
  const ids = Array.from(new Set(issueIds));
  return ids.length > MAX_BULK_BATCH ? { success: false, error: `At most ${MAX_BULK_BATCH} issues can be changed at a time.` } : ids;
}

const CURRENT = {
  id: true,
  key: true,
  projectId: true,
  status: true,
  type: true,
  priority: true,
  assigneeId: true,
  sprintId: true,
  versionId: true,
  parentId: true,
  storyPoints: true,
  startDate: true,
  dueDate: true,
  labels: { select: { labelId: true, label: { select: { name: true } } } },
  components: { select: { componentId: true } },
  customFieldValues: { select: { customFieldId: true, value: true } },
} as const;

const readIssue = (id: string) => prisma.issue.findUnique({ where: { id }, select: CURRENT });
type Current = NonNullable<Awaited<ReturnType<typeof readIssue>>>;

/** An issue's fields as the changes name them. */
function fieldsOf(issue: Current): Required<BulkFields> {
  const { status, type, priority, assigneeId, sprintId, versionId, parentId, storyPoints } = issue;
  return {
    status,
    type: type as BulkFields["type"] & string,
    priority: priority as BulkFields["priority"] & string,
    assigneeId,
    sprintId,
    versionId,
    parentId,
    storyPoints,
    startDate: calendarDateKey(issue.startDate) || null,
    dueDate: calendarDateKey(issue.dueDate) || null,
  };
}

/** Make one issue's changes. Returns why it stopped, if it did; what came before that stays made. */
async function changeOne(issue: Current, changes: BulkChanges): Promise<string | null> {
  const problem = async (res: Promise<{ success: boolean; error?: string }>) => {
    const { success, error } = await res;
    return success ? null : (error ?? "Failed to update");
  };
  const fields: BulkFields = { ...changes.fields };
  // As everywhere else: joining a sprint takes an issue out of the backlog.
  if (fields.sprintId && !fields.status && (await getBacklogStatusNames(issue.projectId)).includes(issue.status)) {
    fields.status = await getInitialStatusName(issue.projectId);
  }
  const steps: (() => Promise<string | null>)[] = [
    ...(Object.keys(fields).length ? [() => problem(updateIssue(issue.id, fields as Parameters<typeof updateIssue>[1]))] : []),
    ...(changes.addLabels ?? []).map((name) => () => problem(addIssueLabel(issue.id, name))),
    ...issue.labels
      .filter((l) => changes.removeLabels?.includes(l.label.name))
      .map((l) => () => problem(removeIssueLabel(issue.id, l.labelId))),
    ...(changes.addComponents ?? []).map((id) => () => problem(addIssueComponent(issue.id, id))),
    ...(changes.removeComponents ?? []).map((id) => () => problem(removeIssueComponent(issue.id, id))),
    ...Object.entries(changes.customFields ?? {}).map(([id, value]) => () => problem(setIssueCustomFieldValue(issue.id, id, value))),
  ];
  for (const step of steps) {
    const error = await step();
    if (error) return error;
  }
  return null;
}

const difference = (a: string[], b: string[]) => a.filter((x) => !b.includes(x));

/** What would put an issue back from `after` to `before`; null when nothing changed. */
function undoOf(before: Current, after: Current): BulkUndo | null {
  const was = fieldsOf(before);
  const is = fieldsOf(after);
  const changed = (Object.keys(was) as (keyof BulkFields)[]).filter((f) => was[f] !== is[f]);
  const pick = (from: Required<BulkFields>) => Object.fromEntries(changed.map((f) => [f, from[f]])) as BulkFields;
  const names = (i: Current) => i.labels.map((l) => l.label.name);
  const components = (i: Current) => i.components.map((c) => c.componentId);
  const values = (i: Current) => Object.fromEntries(i.customFieldValues.map((v) => [v.customFieldId, v.value]));
  const [valuesBefore, valuesAfter] = [values(before), values(after)];
  const changedValues = [...new Set([...Object.keys(valuesBefore), ...Object.keys(valuesAfter)])].filter((f) => valuesBefore[f] !== valuesAfter[f]);

  const changes: BulkChanges = {
    fields: pick(was),
    addLabels: difference(names(before), names(after)),
    removeLabels: difference(names(after), names(before)),
    addComponents: difference(components(before), components(after)),
    removeComponents: difference(components(after), components(before)),
    customFields: Object.fromEntries(changedValues.map((f) => [f, valuesBefore[f] ?? ""])),
  };
  if (!hasChanges(changes)) return null;
  return { id: before.id, changes, from: { fields: pick(is), customFields: Object.fromEntries(changedValues.map((f) => [f, valuesAfter[f] ?? ""])) } };
}

export async function bulkEditIssues(issueIds: string[], changes: BulkChanges): Promise<BulkResult | Failure> {
  const ids = batch(issueIds);
  if (!Array.isArray(ids)) return ids;
  const result: BulkResult = { success: true, succeeded: 0, failed: [], undo: [] };
  await groupNotifications(async () => {
    for (const id of ids) {
      try {
        // Checked before reading it, so its key isn't given away in an error.
        await requireProjectPermission(await projectIdForIssue(id), "EDIT_ISSUE");
        const before = await readIssue(id);
        if (!before) throw new Error("Issue not found");
        const error = await changeOne(before, changes);
        const after = await readIssue(id);
        const undo = after && undoOf(before, after);
        if (undo) result.undo.push(undo);
        if (error) result.failed.push({ id, key: before.key, error });
        else result.succeeded++;
      } catch (error) {
        result.failed.push({ id, key: null, error: toActionError(error, "Failed to update").error });
      }
    }
  });
  return result;
}

/** Put back what a bulk change changed, except where someone has changed it again since. */
export async function undoBulkEdit(entries: BulkUndo[]): Promise<BulkResult | Failure> {
  const ids = batch(entries.map((e) => e.id));
  if (!Array.isArray(ids)) return ids;
  const result: BulkResult = { success: true, succeeded: 0, failed: [], undo: [] };
  await groupNotifications(async () => {
    for (const { id, changes, from } of entries) {
      try {
        await requireProjectPermission(await projectIdForIssue(id), "EDIT_ISSUE");
        const now = await readIssue(id);
        if (!now) throw new Error("Issue not found");
        const current = fieldsOf(now);
        const value = (field: string) => now.customFieldValues.find((v) => v.customFieldId === field)?.value ?? "";
        const fields = Object.entries(changes.fields ?? {}).filter(([f]) => current[f as keyof BulkFields] === from.fields[f as keyof BulkFields]);
        const customFields = Object.entries(changes.customFields ?? {}).filter(([f]) => value(f) === from.customFields[f]);
        const error = await withoutRules(() =>
          changeOne(now, { ...changes, fields: Object.fromEntries(fields), customFields: Object.fromEntries(customFields) })
        );
        if (error) result.failed.push({ id, key: now.key, error });
        else result.succeeded++;
      } catch (error) {
        result.failed.push({ id, key: null, error: toActionError(error, "Failed to undo").error });
      }
    }
  });
  return result;
}

/** Watch these issues, or stop. */
export async function bulkWatch(issueIds: string[], watch: boolean): Promise<BulkResult | Failure> {
  const ids = batch(issueIds);
  if (!Array.isArray(ids)) return ids;
  const result: BulkResult = { success: true, succeeded: 0, failed: [], undo: [] };
  for (const issueId of ids) {
    try {
      const { user } = await requireProjectPermission(await projectIdForIssue(issueId), "VIEW_PROJECT");
      const key = { issueId, userId: user.id };
      if (watch) await prisma.watcher.upsert({ where: { issueId_userId: key }, create: key, update: {} });
      else await prisma.watcher.deleteMany({ where: key });
      result.succeeded++;
    } catch (error) {
      result.failed.push({ id: issueId, key: null, error: toActionError(error, "Failed to update").error });
    }
  }
  return result;
}

export async function bulkDeleteIssues(issueIds: string[]): Promise<BulkResult | Failure> {
  const ids = batch(issueIds);
  if (!Array.isArray(ids)) return ids;
  const result: BulkResult = { success: true, succeeded: 0, failed: [], undo: [] };
  for (const id of ids) {
    const res = await deleteIssue(id);
    if (res.success) result.succeeded++;
    else result.failed.push({ id, key: null, error: res.error || "Failed to delete" });
  }
  return result;
}
