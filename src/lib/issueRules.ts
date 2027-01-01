import type { IssueType, PriorityLevel } from "@/types";

/** What an issue's own fields may hold. Checked on the server, whoever is asking. */
export const ISSUE_TYPES: IssueType[] = ["EPIC", "STORY", "TASK", "BUG", "SUBTASK"];
export const PRIORITY_LEVELS: PriorityLevel[] = ["HIGHEST", "HIGH", "MEDIUM", "LOW", "LOWEST"];

interface CheckedFields {
  title?: string;
  type?: string;
  priority?: string;
  storyPoints?: number | null;
  startDate?: string | Date | null;
  dueDate?: string | Date | null;
}

/** Why these values can't be saved, or null when they can. Absent fields pass. */
export function issueFieldError(data: CheckedFields): string | null {
  if (data.title !== undefined && !(typeof data.title === "string" && data.title.trim())) return "An issue needs a title.";
  if (data.type !== undefined && !(ISSUE_TYPES as string[]).includes(data.type)) return `"${data.type}" isn't an issue type.`;
  if (data.priority !== undefined && !(PRIORITY_LEVELS as string[]).includes(data.priority)) {
    return `"${data.priority}" isn't a priority.`;
  }
  if (data.storyPoints !== undefined && data.storyPoints !== null && !(Number.isInteger(data.storyPoints) && data.storyPoints >= 0)) {
    return "Story points must be a whole number, zero or more.";
  }
  for (const date of [data.startDate, data.dueDate]) {
    if (date && Number.isNaN(new Date(date).getTime())) return "That isn't a valid date.";
  }
  return null;
}
