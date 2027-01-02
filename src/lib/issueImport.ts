import type { IssueType, PriorityLevel } from "@/types";
import { isBlankFieldValue, parseFieldOptions } from "@/lib/customFieldValues";
import { parseDuration } from "@/lib/duration";
import { prettifyStatusName } from "@/lib/workflowDisplay";

/**
 * Issues from a CSV file: reading it, working out which column is which, and
 * what each row would become in a project. Nothing here touches the server;
 * actions/issueImport.ts creates the issues.
 */

export const MAX_IMPORT_ROWS = 2000;
export const MAX_IMPORT_BYTES = 10 * 1024 * 1024;

export interface CsvFile {
  headers: string[];
  /** Each with the line of the file it starts on. */
  rows: { line: number; cells: string[] }[];
}

/** Commas, semicolons or tabs, whichever the first line has most of outside quotes. */
function delimiterOf(text: string): string {
  const counts: Record<string, number> = { ",": 0, ";": 0, "\t": 0 };
  let quoted = false;
  for (const c of text) {
    if (c === '"') quoted = !quoted;
    else if (!quoted && (c === "\n" || c === "\r")) break;
    else if (!quoted && c in counts) counts[c]++;
  }
  return Object.keys(counts).reduce((best, d) => (counts[d] > counts[best] ? d : best), ",");
}

export function parseCsv(input: string): CsvFile {
  const text = input.replace(/^\uFEFF/, "");
  const delimiter = delimiterOf(text);
  const records: { line: number; cells: string[] }[] = [];
  let cells: string[] = [];
  let cell = "";
  let quoted = false;
  let line = 1;
  let startLine = 1;
  const endRecord = () => {
    cells.push(cell);
    cell = "";
    if (cells.some((c) => c.trim())) records.push({ line: startLine, cells });
    cells = [];
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "\n" || (c === "\r" && text[i + 1] !== "\n")) line++;
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') {
        cell += '"';
        i++;
      } else quoted = false;
    } else if (c === '"' && cell.trim() === "") {
      cell = "";
      quoted = true;
    } else if (c === delimiter) {
      cells.push(cell);
      cell = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") {
        i++;
        line++;
      }
      endRecord();
      startLine = line;
    } else cell += c;
  }
  if (cell || cells.length) endRecord();

  const [head, ...rows] = records;
  // Our own export puts an apostrophe before text a spreadsheet would run as a formula.
  const clean = (value: string) => value.trim().replace(/^'(?=[=+\-@])/, "");
  const width = Math.max(0, ...records.map((r) => r.cells.length));
  const headers = head ? Array.from({ length: width }, (_, i) => clean(head.cells[i] ?? "") || `Column ${i + 1}`) : [];
  return { headers, rows: rows.map((r) => ({ line: r.line, cells: headers.map((_, i) => clean(r.cells[i] ?? "")) })) };
}

/** What a column can hold. Custom fields are `cf:` and the field's id. */
export const IMPORT_FIELDS = [
  { id: "title", label: "Title", names: ["title", "summary", "name", "subject"] },
  { id: "description", label: "Description", names: ["description", "details", "body", "notes"] },
  { id: "type", label: "Type", names: ["type", "issue type", "tracker"] },
  { id: "status", label: "Status", names: ["status", "state", "column"] },
  { id: "priority", label: "Priority", names: ["priority"] },
  { id: "assignee", label: "Assignee", names: ["assignee", "assigned to", "owner", "assignee email"] },
  { id: "points", label: "Story points", names: ["points", "story points", "story point estimate", "estimate points"] },
  { id: "labels", label: "Labels", names: ["labels", "label", "tags"] },
  { id: "components", label: "Components", names: ["components", "component", "component s", "category"] },
  { id: "sprint", label: "Sprint", names: ["sprint", "iteration"] },
  { id: "version", label: "Fix version", names: ["fix version", "version", "fix version s", "fix versions", "release", "milestone"] },
  { id: "parent", label: "Parent", names: ["parent", "parent key", "epic", "epic link", "parent id"] },
  { id: "start", label: "Start date", names: ["start", "start date"] },
  { id: "due", label: "Due date", names: ["due", "due date", "deadline"] },
  { id: "estimate", label: "Time estimate", names: ["estimate", "original estimate", "time estimate"] },
  { id: "key", label: "Key in the file", names: ["key", "issue key", "id", "issue id"] },
] as const;

const normal = (text: string) => text.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

export interface ImportCustomField {
  id: string;
  name: string;
  type: string;
  options?: string | null;
  required: boolean;
}

/** The field each column most likely holds, by its heading; null to skip it. A field is used once. */
export function guessMapping(headers: string[], customFields: ImportCustomField[]): (string | null)[] {
  const used = new Set<string>();
  return headers.map((header) => {
    const name = normal(header);
    const custom = customFields.find((f) => normal(f.name) === name);
    const field = custom ? `cf:${custom.id}` : IMPORT_FIELDS.find((f) => (f.names as readonly string[]).includes(name))?.id;
    if (!field || used.has(field)) return null;
    used.add(field);
    return field;
  });
}

export type DayOrder = "dmy" | "mdy";

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** A date as YYYY-MM-DD, or null when it isn't one. `order` settles 3/4/2026. */
export function parseImportDate(raw: string, order: DayOrder): string | null {
  const text = raw.trim();
  let y = 0, m = 0, d = 0;
  let match: RegExpMatchArray | null;
  if ((match = text.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T\s].*)?$/))) [y, m, d] = [+match[1], +match[2], +match[3]];
  else if ((match = text.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})(?:[,\s].*)?$/))) {
    [d, m] = order === "dmy" ? [+match[1], +match[2]] : [+match[2], +match[1]];
    y = +match[3];
  } else if ((match = text.match(/^(\d{1,2})[-/.\s]+([a-z]{3})[a-z]*[-/.,\s]+(\d{2}|\d{4})(?:[,\s].*)?$/i))) {
    [d, m, y] = [+match[1], MONTHS.indexOf(match[2].toLowerCase()) + 1, +match[3]];
  } else if ((match = text.match(/^([a-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})(?:[,\s].*)?$/i))) {
    [d, m, y] = [+match[2], MONTHS.indexOf(match[1].toLowerCase()) + 1, +match[3]];
  } else return null;
  if (y < 100) y += 2000;
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
  return date.toISOString().slice(0, 10);
}

/** Which way round the file writes its dates, or null when they don't tell (or there are none to tell apart). */
export function guessDayOrder(values: string[]): { order: DayOrder; certain: boolean } | null {
  const parts = values.map((v) => v.trim().match(/^(\d{1,2})[-/.](\d{1,2})[-/.](?:\d{2}|\d{4})\b/)).filter((p) => p !== null);
  if (!parts.length) return null;
  if (parts.some((p) => +p[1] > 12)) return { order: "dmy", certain: true };
  if (parts.some((p) => +p[2] > 12)) return { order: "mdy", certain: true };
  return { order: "dmy", certain: false };
}

const TYPES: Record<string, IssueType> = {
  epic: "EPIC",
  story: "STORY",
  "user story": "STORY",
  feature: "STORY",
  "new feature": "STORY",
  task: "TASK",
  improvement: "TASK",
  enhancement: "TASK",
  chore: "TASK",
  bug: "BUG",
  defect: "BUG",
  subtask: "SUBTASK",
  "sub task": "SUBTASK",
};
const PRIORITIES: Record<string, PriorityLevel> = {
  highest: "HIGHEST",
  blocker: "HIGHEST",
  critical: "HIGHEST",
  urgent: "HIGHEST",
  high: "HIGH",
  major: "HIGH",
  medium: "MEDIUM",
  normal: "MEDIUM",
  low: "LOW",
  minor: "LOW",
  lowest: "LOWEST",
  trivial: "LOWEST",
};

/** A custom field's value as it's stored, or null when the field can't hold it. */
export function customFieldValueOf(field: Pick<ImportCustomField, "type" | "options">, raw: string, order: DayOrder = "dmy"): string | null {
  const text = raw.trim();
  const options = parseFieldOptions(field.options);
  const option = (v: string) => options.find((o) => normal(o) === normal(v));
  switch (field.type) {
    case "NUMBER":
      return Number.isFinite(Number(text)) ? text : null;
    case "DATE":
      return parseImportDate(text, order);
    case "CHECKBOX":
      if (/^(true|yes|y|1|x|checked)$/i.test(text)) return "true";
      return /^(false|no|n|0|unchecked)$/i.test(text) ? "false" : null;
    case "SELECT":
      return option(text) ?? null;
    case "MULTI_SELECT": {
      const wanted = text.startsWith("[") ? parseFieldOptions(text) : option(text) ? [text] : text.split(/[;,|]/).filter((t) => t.trim());
      const found = wanted.map(option);
      return found.length && found.every((o) => o !== undefined) ? JSON.stringify([...new Set(found)]) : null;
    }
    default:
      return text;
  }
}

export interface ImportContext {
  isKanban: boolean;
  statuses: string[];
  users: { id: string; name: string; email?: string | null }[];
  /** Open ones. */
  sprints: { id: string; name: string }[];
  /** Ones that still take issues. */
  versions: { id: string; name: string }[];
  components: { id: string; name: string }[];
  customFields: ImportCustomField[];
}

/** One issue to create, as sent to the server. */
export interface ImportItem {
  /** The line of the file it came from. */
  line: number;
  title: string;
  description?: string;
  type: IssueType;
  priority?: PriorityLevel;
  status?: string;
  assigneeId?: string;
  storyPoints?: number;
  startDate?: string;
  dueDate?: string;
  sprintId?: string;
  versionId?: string;
  labels: string[];
  componentIds: string[];
  estimateSeconds?: number;
  customFieldValues: Record<string, string>;
  /** The line its parent came from. */
  parentLine?: number;
  /** Or the key of one that's in the project already. */
  parentKey?: string;
}

export interface ImportPlan {
  /** Parents before their children. */
  items: ImportItem[];
  skipped: { line: number; reason: string }[];
  /** What can't be kept, and how many rows that's true of. */
  warnings: { text: string; lines: number[] }[];
}

export function planImport(
  file: CsvFile,
  mapping: (string | null)[],
  context: ImportContext,
  options: {
    dayOrder?: DayOrder;
    /** For rows that have nothing in a required field, by its id. */
    defaults?: Record<string, string>;
    /** Keys a parent column names that the project really has. */
    knownKeys?: Set<string>;
  } = {}
): ImportPlan {
  const order = options.dayOrder ?? "dmy";
  const warnings = new Map<string, number[]>();
  const skipped: ImportPlan["skipped"] = [];
  const items: ImportItem[] = [];
  const byName = <T extends { name: string }>(list: T[], name: string) => list.find((x) => normal(x.name) === normal(name) || x.name === name);

  const column = (id: string) => mapping.indexOf(id);
  const keyColumn = column("key");
  const lineOfKey = new Map<string, number>();
  if (keyColumn >= 0) for (const row of file.rows) if (row.cells[keyColumn]) lineOfKey.set(row.cells[keyColumn].toUpperCase(), row.line);

  for (const { line, cells } of file.rows) {
    const cell = (id: string) => (column(id) >= 0 ? cells[column(id)] : "");
    const warn = (text: string) => warnings.set(text, [...(warnings.get(text) ?? []), line]);
    const title = cell("title").replace(/\s+/g, " ").trim();
    if (!title) {
      skipped.push({ line, reason: "It has no title." });
      continue;
    }

    const item: ImportItem = { line, title, type: "TASK", labels: [], componentIds: [], customFieldValues: {} };
    if (cell("description")) item.description = cell("description");

    const type = cell("type");
    if (type) {
      if (TYPES[normal(type)]) item.type = TYPES[normal(type)];
      else warn(`Type “${type}” isn't known, so it becomes Task.`);
    }
    const priority = cell("priority");
    if (priority) {
      if (PRIORITIES[normal(priority)]) item.priority = PRIORITIES[normal(priority)];
      else warn(`Priority “${priority}” isn't known, so it becomes Medium.`);
    }
    const status = cell("status");
    if (status) {
      const match = context.statuses.find((s) => normal(s) === normal(status) || normal(prettifyStatusName(s)) === normal(status));
      if (match) item.status = match;
      else warn(`This project has no status “${status}”, so it starts as a new issue does.`);
    }
    const assignee = cell("assignee");
    if (assignee) {
      const matches = context.users.filter((u) => (u.email && u.email.toLowerCase() === assignee.toLowerCase()) || normal(u.name) === normal(assignee));
      if (matches.length === 1) item.assigneeId = matches[0].id;
      else warn(matches.length ? `More than one person is called “${assignee}”, so it's left unassigned.` : `“${assignee}” isn't in this project, so it's left unassigned.`);
    }
    const points = cell("points");
    if (points) {
      const number = Number(points.replace(",", "."));
      if (Number.isInteger(number) && number >= 0) item.storyPoints = number;
      else warn(`Story points “${points}” isn't a whole number, so it's left empty.`);
    }
    for (const [id, field, label] of [["start", "startDate", "Start date"], ["due", "dueDate", "Due date"]] as const) {
      const raw = cell(id);
      const date = raw && parseImportDate(raw, order);
      if (date) item[field] = date;
      else if (raw) warn(`${label} “${raw}” isn't a date, so it's left empty.`);
    }
    const estimate = cell("estimate");
    if (estimate) {
      const seconds = parseDuration(estimate);
      if (seconds !== null) item.estimateSeconds = seconds;
      else warn(`Time estimate “${estimate}” can't be read (use 2h 30m), so it's left empty.`);
    }
    const sprint = cell("sprint");
    if (sprint && normal(sprint) !== "backlog") {
      const match = byName(context.sprints, sprint);
      if (context.isKanban) warn("This project doesn't use sprints, so they're left out.");
      else if (!match) warn(`There's no open sprint “${sprint}”, so it goes to the backlog.`);
      else if (item.type === "EPIC") warn("Epics can't be in a sprint, so theirs is left out.");
      else item.sprintId = match.id;
    }
    const version = cell("version");
    if (version) {
      const match = byName(context.versions, version);
      if (match) item.versionId = match.id;
      else warn(`There's no unreleased version “${version}”, so it's left out.`);
    }
    item.labels = [...new Set(cell("labels").split(/[\s;,]+/).filter(Boolean))];
    const components = cell("components");
    if (components) {
      for (const name of byName(context.components, components) ? [components] : components.split(/[;,]/).filter((c) => c.trim())) {
        const match = byName(context.components, name);
        if (!match) warn(`There's no component “${name.trim()}”, so it's left out.`);
        else if (!item.componentIds.includes(match.id)) item.componentIds.push(match.id);
      }
    }

    const missing: string[] = [];
    for (const field of context.customFields) {
      const raw = cell(`cf:${field.id}`);
      const value = raw ? customFieldValueOf(field, raw, order) : null;
      if (raw && value === null) warn(`${field.name} can't be “${raw}”, so it's left empty.`);
      const kept = value ?? options.defaults?.[field.id] ?? "";
      if (!isBlankFieldValue(kept)) item.customFieldValues[field.id] = kept;
      else if (field.required) missing.push(field.name);
    }
    if (missing.length) {
      skipped.push({ line, reason: `${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} required in this project.` });
      continue;
    }

    const parent = cell("parent").toUpperCase();
    if (parent) {
      const parentLine = lineOfKey.get(parent);
      if (parentLine !== undefined && parentLine !== line) item.parentLine = parentLine;
      else if (parentLine === undefined && options.knownKeys?.has(parent)) item.parentKey = parent;
      else warn(`There's no issue ${parent} in the file or the project, so it has no parent.`);
    }
    items.push(item);
  }

  // A parent that isn't coming, or that leads back to the issue itself, is no parent.
  const byLine = new Map(items.map((i) => [i.line, i]));
  const warn = (text: string, line: number) => warnings.set(text, [...(warnings.get(text) ?? []), line]);
  for (const item of items) {
    if (item.parentLine === undefined) continue;
    const seen = new Set([item.line]);
    let at: number | undefined = item.parentLine;
    while (at !== undefined && !seen.has(at)) {
      seen.add(at);
      at = byLine.get(at)?.parentLine;
    }
    if (!byLine.has(item.parentLine)) {
      delete item.parentLine;
      warn("Its parent is skipped, so it has none.", item.line);
    } else if (at !== undefined) {
      delete item.parentLine;
      warn("It's its own parent further up, so it has none.", item.line);
    }
  }
  const ordered: ImportItem[] = [];
  const placed = new Set<number>();
  const place = (item: ImportItem) => {
    if (placed.has(item.line)) return;
    placed.add(item.line);
    if (item.parentLine !== undefined) place(byLine.get(item.parentLine)!);
    ordered.push(item);
  };
  items.forEach(place);

  return { items: ordered, skipped, warnings: [...warnings].map(([text, lines]) => ({ text, lines })) };
}
