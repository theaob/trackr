import type { IssueType, PriorityLevel } from "@/types";

/** Changing many issues at once: what can change, and what comes back. See actions/bulkIssues.ts. */

/** Issues in one request. Screens send more than this as several. */
export const MAX_BULK_BATCH = 200;

/** Most issues "Select all" takes. */
export const MAX_BULK_SELECTION = 2000;

export interface BulkFields {
  status?: string;
  type?: IssueType;
  priority?: PriorityLevel;
  assigneeId?: string | null;
  sprintId?: string | null;
  versionId?: string | null;
  parentId?: string | null;
  storyPoints?: number | null;
  /** YYYY-MM-DD. */
  startDate?: string | null;
  dueDate?: string | null;
}

/** What's left out stays as it is; null clears a field. */
export interface BulkChanges {
  fields?: BulkFields;
  /** By name. */
  addLabels?: string[];
  removeLabels?: string[];
  /** By id. */
  addComponents?: string[];
  removeComponents?: string[];
  /** By custom field id; empty clears it. */
  customFields?: Record<string, string>;
}

export function hasChanges(changes: BulkChanges): boolean {
  return Object.values(changes).some((part) => part && Object.keys(part).length > 0);
}

export interface BulkUndo {
  id: string;
  /** Puts the issue back as it was. */
  changes: BulkChanges;
  /** What the bulk change made them. One that's different by now has been changed again, and stays. */
  from: { fields: BulkFields; customFields: Record<string, string> };
}

export interface BulkFailure {
  id: string;
  key: string | null;
  error: string;
}

export interface BulkResult {
  success: true;
  succeeded: number;
  failed: BulkFailure[];
  /** For undoBulkEdit; only the issues that changed. */
  undo: BulkUndo[];
}

/**
 * Do something to any number of issues, a request's worth at a time.
 * `onProgress` hears how many are behind it after each.
 */
export async function inBatches<T>(
  items: T[],
  work: (batch: T[]) => Promise<BulkResult | { success: false; error: string }>,
  { idOf = String as (item: T) => string, onProgress }: { idOf?: (item: T) => string; onProgress?: (done: number) => void } = {}
): Promise<BulkResult> {
  const total: BulkResult = { success: true, succeeded: 0, failed: [], undo: [] };
  for (let i = 0; i < items.length; i += MAX_BULK_BATCH) {
    const batch = items.slice(i, i + MAX_BULK_BATCH);
    const res = await work(batch).catch(() => ({ success: false as const, error: "The server couldn't be reached." }));
    if (res.success) {
      total.succeeded += res.succeeded;
      total.failed.push(...res.failed);
      total.undo.push(...res.undo);
    } else {
      total.failed.push(...batch.map((item) => ({ id: idOf(item), key: null, error: res.error })));
    }
    onProgress?.(Math.min(items.length, i + MAX_BULK_BATCH));
  }
  return total;
}
