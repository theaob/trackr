import type { PriorityLevel } from "@/types";
import { PRIORITY_RANK } from "@/lib/prioritySort";

/** Ways to look at the backlog. Only "TEAM" is the order people drag issues into; the rest leave it as it is. */
export type BacklogSort = "TEAM" | "PRIORITY" | "DUE" | "NEWEST";

export const BACKLOG_SORTS: { value: BacklogSort; label: string }[] = [
  { value: "TEAM", label: "Team's order" },
  { value: "PRIORITY", label: "Priority" },
  { value: "DUE", label: "Due date" },
  { value: "NEWEST", label: "Newest" },
];

interface Sortable {
  priority: PriorityLevel;
  dueDate?: string | Date | null;
  createdAt: string | Date;
}

const time = (date: string | Date) => new Date(date).getTime();

/** The list as `sort` shows it. Ties, and issues with no due date (last), keep the order they came in. */
export function sortBacklog<T extends Sortable>(issues: T[], sort: BacklogSort): T[] {
  if (sort === "TEAM") return issues;
  const key = (issue: T): number => {
    if (sort === "PRIORITY") return PRIORITY_RANK.indexOf(issue.priority);
    if (sort === "NEWEST") return -time(issue.createdAt);
    return issue.dueDate ? time(issue.dueDate) : Number.MAX_SAFE_INTEGER;
  };
  return [...issues].sort((a, b) => key(a) - key(b));
}
