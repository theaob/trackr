import prisma from "@/lib/db";
import type { SessionUser } from "@/lib/auth/publicUser";
import { accessibleProjectIds } from "@/lib/auth/guards";
import { getProjectMembers } from "@/lib/actions/access";
import { issueIdForKey } from "@/lib/issueKeys";
import { personMatches } from "@/lib/spotlight";

/**
 * Turning what a person would say ("APOLLO", "Sarah", "Sprint 4") into the
 * records the server actions take. Anything that could mean two things is an
 * error naming the choices, never a guess.
 */

/** A problem to report to the model in words it can act on. */
export class ToolError extends Error {}

export interface ProjectRef {
  id: string;
  key: string;
  name: string;
  description: string | null;
  boardType: string;
  leadId: string | null;
  archivedAt: Date | null;
}

export interface Person {
  id: string;
  name: string;
  email: string;
  /** Job title. */
  title: string;
  projectRole: string;
}

/** A project the user can read. Unknown and off-limits look the same. */
export async function findProject(user: SessionUser, key: string): Promise<ProjectRef> {
  const project = await prisma.project.findFirst({
    where: { key: key.trim().toUpperCase(), id: { in: await accessibleProjectIds(user.id) } },
    select: { id: true, key: true, name: true, description: true, boardType: true, leadId: true, archivedAt: true },
  });
  if (!project) throw new ToolError(`No project "${key}". list_projects shows the ones you can see.`);
  return project;
}

/** An issue the user can read, by key, or by one it had before it moved project. */
export async function findIssue(user: SessionUser, key: string) {
  const issue = await prisma.issue.findFirst({
    where: { id: (await issueIdForKey(key)) ?? "", projectId: { in: await accessibleProjectIds(user.id) } },
    select: {
      id: true,
      key: true,
      title: true,
      status: true,
      priority: true,
      projectId: true,
      assigneeId: true,
      assignee: { select: { name: true } },
    },
  });
  if (!issue) throw new ToolError(`No issue "${key}".`);
  return issue;
}

/**
 * Who an issue in the project can be assigned to: its members and its lead,
 * without deactivated accounts.
 * Empty unless the user is on the team, since this carries email addresses.
 */
export async function projectPeople(projectId: string): Promise<Person[]> {
  const members = (await getProjectMembers(projectId)).filter((m) => !m.user.deactivatedAt);
  if (members.length === 0) return [];

  const people: Person[] = members.map((m) => ({
    id: m.user.id,
    name: m.user.name,
    email: m.user.email,
    title: m.user.role,
    projectRole: m.customRole?.name ?? m.role,
  }));
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    select: { lead: { select: { id: true, name: true, email: true, role: true, deactivatedAt: true } } },
  });
  const lead = project?.lead;
  if (lead && !lead.deactivatedAt && !people.some((p) => p.id === lead.id)) {
    people.push({ id: lead.id, name: lead.name, email: lead.email, title: lead.role, projectRole: "ADMIN" });
  }
  return people.sort((a, b) => a.name.localeCompare(b.name));
}

/** One person from an id, email, full name or part of a name, or "me". */
export function matchPerson(people: Person[], who: string, user: SessionUser): Person {
  const query = who.trim();
  const lower = query.toLowerCase();
  const list = (some: Person[]) => some.map((p) => `${p.name} <${p.email}>`).join(", ");

  const exact = people.filter((p) =>
    lower === "me" ? p.id === user.id : p.id === query || p.email.toLowerCase() === lower
  );
  if (exact.length > 0) return exact[0];

  const named = people.filter((p) => p.name.toLowerCase() === lower);
  const matches = named.length > 0 ? named : lower === "me" ? [] : people.filter((p) => personMatches(p.name, query));
  if (query && matches.length === 1) return matches[0];
  if (query && matches.length > 1) {
    throw new ToolError(`"${who}" could be any of: ${list(matches)}. Use an email or id.`);
  }
  throw new ToolError(
    `Nobody called "${who}" is on this project. Issues can be assigned to: ${list(people) || "nobody yet"}.`
  );
}

/** One named record (an open sprint, a version) from an id or its exact name. */
export function matchNamed<T extends { id: string; name: string }>(items: T[], value: string, what: string): T {
  const lower = value.trim().toLowerCase();
  const byId = items.find((i) => i.id === value.trim());
  if (byId) return byId;
  const matches = items.filter((i) => i.name.trim().toLowerCase() === lower);
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    throw new ToolError(`More than one ${what} is called "${value}". Use an id: ${matches.map((m) => m.id).join(", ")}.`);
  }
  throw new ToolError(`No ${what} "${value}". Choose from: ${items.map((i) => i.name).join(", ") || "none"}.`);
}

export type CustomFieldInput = string | number | boolean | string[];

/** The project's components with these names. */
export async function componentsNamed(projectId: string, names: string[]) {
  if (names.length === 0) return [];
  const components = await prisma.component.findMany({ where: { projectId }, select: { id: true, name: true } });
  return names.map((name) => matchNamed(components, name, "component"));
}

/** Custom field values by field name, as the stored text by field id. null is a field to clear. */
export async function customFieldValuesByName(
  projectId: string,
  given: Record<string, CustomFieldInput | null>
): Promise<Record<string, string>> {
  const names = Object.keys(given);
  if (names.length === 0) return {};
  const fields = await prisma.customField.findMany({ where: { projectId } });

  return Object.fromEntries(
    names.map((name) => {
      const field = fields.find((f) => f.name.toLowerCase() === name.trim().toLowerCase());
      if (!field) {
        throw new ToolError(`No custom field "${name}". Fields: ${fields.map((f) => f.name).join(", ") || "none"}.`);
      }
      const value = given[name];
      if (value === null || (Array.isArray(value) ? value.length === 0 : String(value).trim() === "")) {
        if (field.required) throw new ToolError(`"${field.name}" is required in this project.`);
        return [field.id, ""];
      }
      const wrong = (expected: string) => new ToolError(`"${field.name}" takes ${expected}.`);

      if (field.type === "MULTI_SELECT" || field.type === "SELECT") {
        const options: string[] = field.options ? JSON.parse(field.options) : [];
        const picked = (Array.isArray(value) ? value : [value]).map(String);
        const matched = picked.map((p) => options.find((o) => o.toLowerCase() === p.trim().toLowerCase()));
        if (matched.includes(undefined)) throw wrong(`one of: ${options.join(", ")}`);
        if (field.type === "MULTI_SELECT") return [field.id, JSON.stringify(matched)];
        if (matched.length !== 1) throw wrong("one option");
        return [field.id, matched[0]!];
      }
      if (Array.isArray(value)) throw wrong("a single value");
      const text = String(value).trim();
      if (field.type === "CHECKBOX" && !["true", "false"].includes(text)) throw wrong("true or false");
      if (field.type === "NUMBER" && (text === "" || !Number.isFinite(Number(text)))) throw wrong("a number");
      if (field.type === "DATE" && !/^\d{4}-\d{2}-\d{2}$/.test(text)) throw wrong("a date as YYYY-MM-DD");
      if (field.type === "URL" && !/^https?:\/\//i.test(text)) throw wrong("a web address");
      return [field.id, text];
    })
  );
}
