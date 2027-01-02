import type { Prisma, PrismaClient } from "@prisma/client";
import { actingRule } from "@/lib/auth/actingUser";
import prisma from "@/lib/db";
import { calendarDateKey } from "@/lib/calendarDate";

/**
 * History entries for an issue's own fields. Status, priority and assignee
 * have their own, older entries (they also notify people); everything else
 * that changes an issue goes through here, whichever screen it came from.
 */

type Client = PrismaClient | Prisma.TransactionClient;

interface TrackedFields {
  title?: string;
  description?: string | null;
  type?: string;
  storyPoints?: number | null;
  startDate?: Date | null;
  dueDate?: Date | null;
  sprintId?: string | null;
  versionId?: string | null;
  parentId?: string | null;
}

export interface FieldChange {
  issueId: string;
  before: TrackedFields;
  /** Only the fields that may have changed; equal ones are ignored. */
  after: TrackedFields;
}

const ACTIONS: Record<keyof TrackedFields, { action: string; field: string }> = {
  title: { action: "TITLE_CHANGED", field: "title" },
  description: { action: "DESCRIPTION_CHANGED", field: "description" },
  type: { action: "TYPE_CHANGED", field: "type" },
  storyPoints: { action: "POINTS_CHANGED", field: "storyPoints" },
  startDate: { action: "START_DATE_CHANGED", field: "startDate" },
  dueDate: { action: "DUE_DATE_CHANGED", field: "dueDate" },
  sprintId: { action: "SPRINT_CHANGED", field: "sprint" },
  versionId: { action: "VERSION_CHANGED", field: "version" },
  parentId: { action: "PARENT_CHANGED", field: "parent" },
};
const FIELDS = Object.keys(ACTIONS) as (keyof TrackedFields)[];

const comparable = (value: unknown) => (value instanceof Date ? value.getTime() : value === "" ? null : (value ?? null));

/**
 * Record what changed. Sprints, versions and parents are written by name or
 * key, so the entry still reads right after they're renamed or deleted; call
 * this before deleting one. A description's text isn't copied into the history.
 */
export async function logFieldChanges(changes: FieldChange[], userId: string, client: Client = prisma): Promise<void> {
  const found = changes.flatMap(({ issueId, before, after }) =>
    FIELDS.filter((f) => f in after && comparable(before[f]) !== comparable(after[f])).map((f) => ({
      issueId,
      field: f,
      from: before[f] ?? null,
      to: after[f] ?? null,
    }))
  );
  if (found.length === 0) return;

  const idsOf = (field: keyof TrackedFields) =>
    Array.from(new Set(found.filter((c) => c.field === field).flatMap((c) => [c.from, c.to]))).filter(
      (v): v is string => typeof v === "string"
    );
  const [sprintIds, versionIds, parentIds] = [idsOf("sprintId"), idsOf("versionId"), idsOf("parentId")];
  const [sprints, versions, parents] = await Promise.all([
    sprintIds.length ? client.sprint.findMany({ where: { id: { in: sprintIds } }, select: { id: true, name: true } }) : [],
    versionIds.length ? client.version.findMany({ where: { id: { in: versionIds } }, select: { id: true, name: true } }) : [],
    parentIds.length ? client.issue.findMany({ where: { id: { in: parentIds } }, select: { id: true, key: true } }) : [],
  ]);
  const names = new Map<string, string>([
    ...sprints.map((s) => [s.id, s.name] as const),
    ...versions.map((v) => [v.id, v.name] as const),
    ...parents.map((p) => [p.id, p.key] as const),
  ]);

  const shown = (field: keyof TrackedFields, value: unknown): string | null => {
    if (field === "description" || value === null || value === "") return null;
    if (value instanceof Date) return calendarDateKey(value);
    return field.endsWith("Id") ? (names.get(String(value)) ?? null) : String(value);
  };
  await client.activityLog.createMany({
    data: found.map((c) => ({
      issueId: c.issueId,
      userId,
      via: actingRule()?.name,
      ...ACTIONS[c.field],
      oldValue: shown(c.field, c.from),
      newValue: shown(c.field, c.to),
    })),
  });
}
