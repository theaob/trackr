import {
  TQLNode,
  TQLQuery,
  TQLPredicateNode,
  TQLValue,
  TQLOrderBy,
} from "./ast";
import { ANY_CUSTOM_FIELD, customFieldCondition, customFieldName, sameFieldName, type TQLCustomField } from "./customFields";

export interface TQLCompilerContext {
  currentUserId?: string | null;
  accessibleProjectIds?: string[];
  activeSprintIds?: string[];
  unreleasedVersionIds?: string[];
  /**
   * Projects in which assignee/reporter may be matched by email. Anywhere
   * else only id and name match, so a query can't test whether someone in a
   * published project has a given email. Leave undefined for server-side
   * filters that aren't run on a user's behalf (webhooks).
   */
  emailMatchProjectIds?: string[];
  /**
   * Which statuses count as to do, in progress and done, per group of projects
   * that share the same workflow categories. Without it, the built-in status
   * names are assumed.
   */
  statusCategories?: StatusCategoryGroup[];
  /** The custom fields cf[Name] can refer to. Without them, any name is taken. */
  customFields?: TQLCustomField[];
}

export type TQLStatusCategory = "TODO" | "IN_PROGRESS" | "DONE";

export interface StatusCategoryGroup {
  projectIds: string[];
  statuses: Record<TQLStatusCategory, string[]>;
}

export interface TQLCompiledQuery {
  where: Record<string, any>;
  orderBy: Record<string, "asc" | "desc">[];
}

const PRIORITY_ORDER = ["LOWEST", "LOW", "MEDIUM", "HIGH", "HIGHEST"];
const TYPES = ["EPIC", "STORY", "TASK", "BUG", "SUBTASK"];

/** Status names assumed when the projects' own workflows aren't given. */
const ASSUMED_CATEGORIES: Record<TQLStatusCategory, string[]> = {
  TODO: ["TODO", "Backlog", "To Do", "Open"],
  IN_PROGRESS: ["IN_PROGRESS", "In Progress", "In Review", "Review"],
  DONE: ["DONE", "Done", "Closed", "Resolved"],
};

export class TQLCompiler {
  private context: TQLCompilerContext;

  constructor(context: TQLCompilerContext = {}) {
    this.context = context;
  }

  /** An email condition, confined to the projects where matching by email is allowed. */
  private whereEmailMayMatch(condition: Record<string, any>): Record<string, any> {
    const ids = this.context.emailMatchProjectIds;
    if (ids === undefined) return condition;
    return { AND: [{ projectId: { in: ids } }, condition] };
  }

  public compile(query: TQLQuery): TQLCompiledQuery {
    const where: Record<string, any> = {};

    // Security boundary: Restrict to accessible projects
    if (this.context.accessibleProjectIds) {
      where.projectId = { in: this.context.accessibleProjectIds };
    }

    if (query.where) {
      const astWhere = this.compileNode(query.where);
      if (astWhere) {
        if (where.projectId) {
          where.AND = [astWhere];
        } else {
          Object.assign(where, astWhere);
        }
      }
    }

    const orderBy: Record<string, "asc" | "desc">[] = [];
    for (const item of query.orderBy) {
      const field = this.mapSortField(item.field);
      if (field) {
        orderBy.push({
          [field]: item.direction.toLowerCase() as "asc" | "desc",
        });
      }
    }

    return { where, orderBy };
  }

  private compileNode(node: TQLNode): any {
    switch (node.type) {
      case "AND": {
        const left = this.compileNode(node.left);
        const right = this.compileNode(node.right);
        if (!left) return right;
        if (!right) return left;
        return { AND: [left, right] };
      }
      case "OR": {
        const left = this.compileNode(node.left);
        const right = this.compileNode(node.right);
        if (!left) return right;
        if (!right) return left;
        return { OR: [left, right] };
      }
      case "NOT": {
        const child = this.compileNode(node.child);
        return child ? { NOT: child } : {};
      }
      case "PREDICATE":
        return this.compilePredicate(node);
      default:
        return {};
    }
  }

  private compilePredicate(node: TQLPredicateNode): any {
    const field = node.field.toLowerCase();
    const op = node.operator;
    const val = node.value;

    const customField = customFieldName(node.field);
    if (customField !== null) return this.compileCustomField(customField, op, val);

    // 1. PROJECT
    if (field === "project" || field === "projectkey") {
      const names = this.extractStrings(val);
      if (names.length === 0) return {};
      // Keys are upper case; names are as people typed them.
      const keys = names.map((s) => s.toUpperCase());
      const project = {
        OR: names.length === 1 ? [{ key: keys[0] }, { name: names[0] }] : [{ key: { in: keys } }, { name: { in: names } }],
      };
      if (op === "=" || op === "IN") return { project };
      if (op === "!=" || op === "NOT IN") return { NOT: { project } };
    }

    // 2. ISSUE KEY / ID
    if (field === "key" || field === "issuekey" || field === "id") {
      const strValues = this.extractStrings(val).map((s) => s.toUpperCase());
      if (strValues.length === 0) return {};
      if (op === "=" || op === "IN") {
        return strValues.length === 1 ? { key: strValues[0] } : { key: { in: strValues } };
      }
      if (op === "!=" || op === "NOT IN") {
        return { key: { notIn: strValues } };
      }
    }

    // 3. ISSUE TYPE
    if (field === "type" || field === "issuetype") {
      const strValues = this.extractStrings(val).map((s) => s.toUpperCase());
      if (strValues.length === 0 || !strValues.every((t) => TYPES.includes(t))) return {};
      if (op === "=" || op === "IN") {
        return strValues.length === 1 ? { type: strValues[0] } : { type: { in: strValues } };
      }
      if (op === "!=" || op === "NOT IN") {
        return { type: { notIn: strValues } };
      }
    }

    // 4. STATUS
    if (field === "status") {
      const strValues = this.extractStrings(val);
      if (strValues.length === 0) return {};
      if (op === "=" || op === "IN") {
        return strValues.length === 1 ? { status: strValues[0] } : { status: { in: strValues } };
      }
      if (op === "!=" || op === "NOT IN") {
        return { status: { notIn: strValues } };
      }
    }

    // 5. STATUS CATEGORY
    if (field === "statuscategory" || field === "category") {
      const categories = this.extractStrings(val).map((s) => {
        const u = s.toUpperCase().replace(/[\s-]+/g, "_");
        return u === "TO_DO" ? "TODO" : u;
      });
      if (categories.length === 0 || !categories.every((c) => c in ASSUMED_CATEGORIES)) return {};
      const condition = this.inCategories(categories as TQLStatusCategory[]);
      if (op === "=" || op === "IN") return condition;
      if (op === "!=" || op === "NOT IN") return { NOT: condition };
    }

    // 6. PRIORITY
    if (field === "priority") {
      const strVal = this.extractSingleString(val)?.toUpperCase();
      if (strVal) {
        const idx = PRIORITY_ORDER.indexOf(strVal);
        if (idx !== -1) {
          if (op === ">=") {
            return { priority: { in: PRIORITY_ORDER.slice(idx) } };
          }
          if (op === ">") {
            return { priority: { in: PRIORITY_ORDER.slice(idx + 1) } };
          }
          if (op === "<=") {
            return { priority: { in: PRIORITY_ORDER.slice(0, idx + 1) } };
          }
          if (op === "<") {
            return { priority: { in: PRIORITY_ORDER.slice(0, idx) } };
          }
        }
      }
      const strValues = this.extractStrings(val).map((s) => s.toUpperCase());
      if (strValues.length === 0 || !strValues.every((p) => PRIORITY_ORDER.includes(p))) return {};
      if (op === "=" || op === "IN") {
        return strValues.length === 1 ? { priority: strValues[0] } : { priority: { in: strValues } };
      }
      if (op === "!=" || op === "NOT IN") {
        return { priority: { notIn: strValues } };
      }
    }

    // 7-8. ASSIGNEE / REPORTER
    if (field === "assignee" || field === "reporter") {
      return this.compilePerson(field, op, val);
    }

    // 9. SPRINT
    if (field === "sprint") {
      if (op === "IS NOT EMPTY") {
        return { sprintId: { not: null } };
      }
      if (op === "IS EMPTY" || val.type === "EMPTY") {
        return { sprintId: null };
      }

      return this.compileNamed("sprint", op, val, ["opensprints", "activesprint"], this.context.activeSprintIds);
    }

    // 10. VERSION / FIXVERSION
    if (field === "version" || field === "fixversion") {
      if (op === "IS NOT EMPTY") {
        return { versionId: { not: null } };
      }
      if (op === "IS EMPTY" || val.type === "EMPTY") {
        return { versionId: null };
      }

      return this.compileNamed("version", op, val, ["unreleasedversions"], this.context.unreleasedVersionIds);
    }

    // 11. PARENT / EPIC
    if (field === "parent" || field === "epic") {
      if (op === "IS NOT EMPTY") {
        return { parentId: { not: null } };
      }
      if (op === "IS EMPTY" || val.type === "EMPTY") {
        return { parentId: null };
      }
      const parent = { key: { in: this.extractStrings(val).map((s) => s.toUpperCase()) } };
      if (parent.key.in.length === 0) return {};
      if (op === "=" || op === "IN") return { parent };
      if (op === "!=" || op === "NOT IN") return { AND: [{ parentId: { not: null } }, { NOT: { parent } }] };
    }

    // 12. LABELS / LABEL
    if (field === "labels" || field === "label") {
      if (op === "IS NOT EMPTY") {
        return { labels: { some: {} } };
      }
      if (op === "IS EMPTY" || val.type === "EMPTY") {
        return { labels: { none: {} } };
      }
      const strValues = this.extractStrings(val);
      if (strValues.length === 0) return {};
      if (op === "=" || op === "IN") {
        return {
          labels: {
            some: {
              label: {
                name: { in: strValues },
              },
            },
          },
        };
      }
      if (op === "!=" || op === "NOT IN") {
        return {
          labels: {
            none: {
              label: {
                name: { in: strValues },
              },
            },
          },
        };
      }
    }

    // 13. COMPONENT / COMPONENTS
    if (field === "component" || field === "components") {
      if (op === "IS NOT EMPTY") {
        return { components: { some: {} } };
      }
      if (op === "IS EMPTY" || val.type === "EMPTY") {
        return { components: { none: {} } };
      }
      const strValues = this.extractStrings(val);
      if (strValues.length === 0) return {};
      if (op === "=" || op === "IN") {
        return {
          components: {
            some: {
              component: {
                name: { in: strValues },
              },
            },
          },
        };
      }
      if (op === "!=" || op === "NOT IN") {
        return {
          components: {
            none: {
              component: {
                name: { in: strValues },
              },
            },
          },
        };
      }
    }

    // 14. STORY POINTS
    if (field === "storypoints" || field === "points") {
      if (op === "IS NOT EMPTY") {
        return { storyPoints: { not: null } };
      }
      if (op === "IS EMPTY" || val.type === "EMPTY") {
        return { storyPoints: null };
      }
      const num = this.extractNumber(val);
      if (num !== null) {
        if (op === "=") return { storyPoints: num };
        if (op === "!=") return { storyPoints: { not: num } };
        if (op === ">=") return { storyPoints: { gte: num } };
        if (op === ">") return { storyPoints: { gt: num } };
        if (op === "<=") return { storyPoints: { lte: num } };
        if (op === "<") return { storyPoints: { lt: num } };
      }
    }

    // 15. DATES: created, updated, duedate
    if (field === "created" || field === "createdat" || field === "updated" || field === "updatedat" || field === "duedate") {
      const dbField = field.startsWith("create") ? "createdAt" : field.startsWith("update") ? "updatedAt" : "dueDate";
      if (op === "IS NOT EMPTY") {
        return { [dbField]: { not: null } };
      }
      if (op === "IS EMPTY" || val.type === "EMPTY") {
        return { [dbField]: null };
      }

      const date = this.parseDateValue(val);
      if (date) {
        if (op === ">=") return { [dbField]: { gte: date } };
        if (op === ">") return { [dbField]: { gt: date } };
        if (op === "<=") return { [dbField]: { lte: date } };
        if (op === "<") return { [dbField]: { lt: date } };
        if (op === "=") return { [dbField]: date };
        if (op === "!=") return { [dbField]: { not: date } };
      }
    }

    // 16. TEXT SEARCH: summary, description, text
    if (field === "summary" || field === "title") {
      const str = this.extractSingleString(val);
      if (str) {
        if (op === "~") return { title: { contains: str } };
        if (op === "!~") return { NOT: { title: { contains: str } } };
        if (op === "=") return { title: str };
        if (op === "!=") return { NOT: { title: str } };
      }
    }

    if (field === "description") {
      const str = this.extractSingleString(val);
      if (str) {
        if (op === "~") return { description: { contains: str } };
        if (op === "!~") return { NOT: { description: { contains: str } } };
      }
    }

    if (field === "text") {
      const str = this.extractSingleString(val);
      if (str) {
        const textWhere = {
          OR: [
            { key: { contains: str } },
            { title: { contains: str } },
            { description: { contains: str } },
          ],
        };
        if (op === "~" || op === "=") return textWhere;
        if (op === "!~" || op === "!=") return { NOT: textWhere };
      }
    }

    // Nothing here understands it. unsupportedTqlParts() reports these, so a
    // query with a mistyped field is refused instead of matching everything.
    return {};
  }

  /** cf[Name]: every project can have its own field of that name, and of another type. */
  private compileCustomField(name: string, op: TQLPredicateNode["operator"], val: TQLValue): any {
    const fields = this.context.customFields?.filter((f) => sameFieldName(f.name, name)) ?? ANY_CUSTOM_FIELD;
    const conditions = fields.flatMap((f) => customFieldCondition(f, op, val, (v) => this.parseDateValue(v)) ?? []);
    if (conditions.length === 0) return {};
    return conditions.length === 1 ? conditions[0] : { OR: conditions };
  }

  /** Issues whose status is in one of these categories, in their own project's workflow. */
  private inCategories(categories: TQLStatusCategory[]): Record<string, any> {
    const namesIn = (statuses: Record<TQLStatusCategory, string[]>) => categories.flatMap((c) => statuses[c]);
    const groups = this.context.statusCategories;
    if (!groups) return { status: { in: namesIn(ASSUMED_CATEGORIES) } };
    return {
      OR: groups.map((g) => ({ projectId: { in: g.projectIds }, status: { in: namesIn(g.statuses) } })),
    };
  }

  /** Assignee and reporter: an id, a name (or part of one), an email, or currentUser(). */
  private compilePerson(field: "assignee" | "reporter", op: TQLPredicateNode["operator"], val: TQLValue): any {
    const idField = `${field}Id`;
    if (op === "IS NOT EMPTY" || (op === "!=" && val.type === "EMPTY")) return { [idField]: { not: null } };
    if (op === "IS EMPTY" || val.type === "EMPTY") return { [idField]: null };

    const conditions: Record<string, any>[] = [];
    for (const v of val.type === "LIST" ? val.values : [val]) {
      const text = this.extractStrings(v)[0];
      if (v.type === "EMPTY") conditions.push({ [idField]: null });
      else if (v.type === "FUNCTION" && v.name.toLowerCase() === "currentuser") {
        conditions.push({ [idField]: this.context.currentUserId || "__NO_MATCH__" });
      } else if (text) {
        conditions.push({
          OR: [
            { [field]: { id: text } },
            { [field]: { name: { contains: text } } },
            this.whereEmailMayMatch({ [field]: { email: text } }),
          ],
        });
      } else return {};
    }
    if (conditions.length === 0) return {};

    const matches = conditions.length === 1 ? conditions[0] : { OR: conditions };
    if (op === "=" || op === "IN") return matches;
    // Like every other "not", someone has to be set for it to differ.
    if (op === "!=" || op === "NOT IN") return { AND: [{ [idField]: { not: null } }, { NOT: matches }] };
    return {};
  }

  /** Sprint and version: names or ids, or a function standing for a set of them. */
  private compileNamed(
    field: "sprint" | "version",
    op: TQLPredicateNode["operator"],
    val: TQLValue,
    functions: string[],
    functionIds: string[] = []
  ): any {
    const values = val.type === "LIST" ? val.values : [val];
    const names = this.extractStrings({ type: "LIST", values });
    const called = values.filter((v) => v.type === "FUNCTION" && functions.includes(v.name.toLowerCase())).length;
    if (values.length === 0 || names.length + called < values.length) return {};

    const idField = `${field}Id`;
    const ids = { [idField]: { in: functionIds } };
    const named = { [field]: { OR: [{ id: { in: names } }, { name: { in: names } }] } };
    const matches = !called ? named : !names.length ? ids : { OR: [ids, named] };
    if (op === "=" || op === "IN") return matches;
    if (op === "!=" || op === "NOT IN") return { AND: [{ [idField]: { not: null } }, { NOT: matches }] };
    return {};
  }

  private mapSortField(field: string): string | null {
    const f = field.toLowerCase();
    switch (f) {
      case "key":
      case "issuekey":
        return "key";
      case "summary":
      case "title":
        return "title";
      case "type":
      case "issuetype":
        return "type";
      case "status":
        return "status";
      case "priority":
        return "priority";
      case "storypoints":
      case "points":
        return "storyPoints";
      case "created":
      case "createdat":
        return "createdAt";
      case "updated":
      case "updatedat":
        return "updatedAt";
      case "duedate":
        return "dueDate";
      default:
        return null;
    }
  }

  /** The text values, leaving out functions and EMPTY. A number reads as it was typed. */
  private extractStrings(val: TQLValue): string[] {
    if (val.type === "STRING") return [val.value];
    if (val.type === "NUMBER") return [val.raw ?? String(val.value)];
    if (val.type === "LIST") return val.values.flatMap((v) => this.extractStrings(v));
    return [];
  }

  private extractSingleString(val: TQLValue): string | null {
    return val.type === "STRING" || val.type === "NUMBER" ? this.extractStrings(val)[0] : null;
  }

  private extractNumber(val: TQLValue): number | null {
    if (val.type === "NUMBER") return val.value;
    if (val.type === "STRING") {
      const n = Number(val.value);
      return isNaN(n) ? null : n;
    }
    return null;
  }

  private parseDateValue(val: TQLValue): Date | null {
    // Functions: now(), startOfDay(), endOfDay()
    if (val.type === "FUNCTION") {
      const fname = val.name.toLowerCase();
      const now = new Date();
      if (fname === "now") return now;
      if (fname === "startofday") {
        now.setHours(0, 0, 0, 0);
        return now;
      }
      if (fname === "endofday") {
        now.setHours(23, 59, 59, 999);
        return now;
      }
    }

    if (val.type === "STRING") {
      const s = val.value.trim();

      // Relative durations: -7d, -24h, -2w, -1m, -1y, +3d
      const match = s.match(/^([+-]?\d+)([dwmyh])$/i);
      if (match) {
        const amount = parseInt(match[1], 10);
        const unit = match[2].toLowerCase();
        const date = new Date();

        if (unit === "h") date.setHours(date.getHours() + amount);
        else if (unit === "d") date.setDate(date.getDate() + amount);
        else if (unit === "w") date.setDate(date.getDate() + amount * 7);
        else if (unit === "m") date.setMonth(date.getMonth() + amount);
        else if (unit === "y") date.setFullYear(date.getFullYear() + amount);

        return date;
      }

      // ISO date string
      const parsed = new Date(s);
      if (!isNaN(parsed.getTime())) {
        return parsed;
      }
    }

    return null;
  }
}
