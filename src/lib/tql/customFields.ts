import type { TQLOperator, TQLValue } from "./ast";
import type { CustomFieldType } from "@/types";

/**
 * Custom fields in TQL. They're written cf[Name], so a field someone calls
 * "Status" or "Customer" never changes what an existing query means.
 */

export interface TQLCustomField {
  id: string;
  projectId: string;
  name: string;
  type: CustomFieldType;
  /** What a select offers. */
  options: string[];
}

/** The name in cf[Name] or cf["Name"], or null when this is some other field. */
export function customFieldName(field: string): string | null {
  const inner = field.match(/^(?:cf|customfield)\[([\s\S]*)\]$/i)?.[1].trim();
  if (!inner) return null;
  const quoted = inner.match(/^"([\s\S]*)"$/);
  return quoted ? quoted[1].replace(/\\([\s\S])/g, "$1") : inner;
}

/** How a query refers to a field. */
export function customFieldRef(name: string): string {
  return /["\\[\]]/.test(name) ? `cf["${name.replace(/[\\"]/g, "\\$&")}"]` : `cf[${name}]`;
}

export const sameFieldName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

const EMPTY_VALUES = ["", "[]"];
const YES = ["true", "1", "yes"];
const NO = ["false", "0", "no"];
const EQUALS: TQLOperator[] = ["=", "IN"];
const DIFFERS: TQLOperator[] = ["!=", "NOT IN"];
const COMPARES: Partial<Record<TQLOperator, "gt" | "gte" | "lt" | "lte">> = { ">": "gt", ">=": "gte", "<": "lt", "<=": "lte" };

type Where = Record<string, any>;

/**
 * Issues where this field meets the condition, or null when a field of this
 * type doesn't take it. As everywhere in TQL, a field has to be set to differ
 * from something; a checkbox that was never touched counts as not ticked.
 */
export function customFieldCondition(
  field: TQLCustomField,
  op: TQLOperator,
  value: TQLValue,
  toDate: (value: TQLValue) => Date | null
): Where | null {
  const has = (condition: Where): Where => ({ customFieldValues: { some: { customFieldId: field.id, ...condition } } });
  const isSet = has({ value: { notIn: EMPTY_VALUES } });
  const here = { projectId: field.projectId };

  if (op === "IS NOT EMPTY" || (op === "!=" && value.type === "EMPTY")) return isSet;
  if (op === "IS EMPTY" || (op === "=" && value.type === "EMPTY")) return { AND: [here, { NOT: isSet }] };

  const values = value.type === "LIST" ? value.values : [value];
  const matching = (condition: Where): Where | null => {
    if (EQUALS.includes(op)) return has(condition);
    return DIFFERS.includes(op) ? { AND: [isSet, { NOT: has(condition) }] } : null;
  };

  if (field.type === "DATE") {
    const keys = values.map((v) => dateKey(v, toDate));
    if (keys.length === 0 || !keys.every((k): k is string => k !== null)) return null;
    const compare = COMPARES[op];
    if (compare) return keys.length === 1 ? has({ value: { [compare]: keys[0], notIn: EMPTY_VALUES } }) : null;
    return matching({ value: { in: keys } });
  }

  const texts = values.map(textOf);
  if (texts.length === 0 || !texts.every((t): t is string => t !== null)) return null;

  switch (field.type) {
    case "NUMBER": {
      const numbers = texts.map(Number);
      if (numbers.some((n) => !Number.isFinite(n)) || texts.some((t) => !t.trim())) return null;
      const compare = COMPARES[op];
      if (compare) return numbers.length === 1 ? has({ numberValue: { [compare]: numbers[0] } }) : null;
      return matching({ numberValue: { in: numbers } });
    }
    case "CHECKBOX": {
      const wanted = texts.map((t) => (YES.includes(t.toLowerCase()) ? true : NO.includes(t.toLowerCase()) ? false : null));
      if (wanted.includes(null)) return null;
      const ticked = has({ value: { in: ["true", "1"] } });
      const negated = DIFFERS.includes(op);
      if (!negated && !EQUALS.includes(op)) return null;
      const states = [true, false].filter((state) => wanted.includes(state) !== negated);
      if (states.length === 2) return here;
      if (states.length === 0) return { AND: [here, { id: { in: [] } }] };
      return states[0] ? ticked : { AND: [here, { NOT: ticked }] };
    }
    case "MULTI_SELECT": {
      // Stored as a JSON list, so an option is found with its quotes.
      const any = (options: string[]): Where => has({ OR: options.map((o) => ({ value: { contains: JSON.stringify(o) } })) });
      const wanted = any(texts.map((t) => optionNamed(field, t)));
      if (EQUALS.includes(op)) return wanted;
      return DIFFERS.includes(op) ? { AND: [isSet, { NOT: wanted }] } : null;
    }
    default: {
      if (op === "~" || op === "!~") {
        if (texts.length !== 1) return null;
        const contains = has({ value: { contains: texts[0] } });
        return op === "~" ? contains : { AND: [isSet, { NOT: contains }] };
      }
      return matching({ value: { in: texts.map((t) => optionNamed(field, t)) } });
    }
  }
}

/** A select's option as it's stored, whatever case it was typed in. */
function optionNamed(field: TQLCustomField, text: string): string {
  return field.options.find((o) => o === text) ?? field.options.find((o) => sameFieldName(o, text)) ?? text;
}

function textOf(value: TQLValue): string | null {
  if (value.type === "STRING") return value.value;
  return value.type === "NUMBER" ? (value.raw ?? String(value.value)) : null;
}

/** Dates are stored as YYYY-MM-DD, which compares as text. */
function dateKey(value: TQLValue, toDate: (value: TQLValue) => Date | null): string | null {
  if (value.type === "STRING" && /^\d{4}-\d{2}-\d{2}$/.test(value.value)) return value.value;
  const date = toDate(value);
  if (!date) return null;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** One field of every type, to tell whether a condition could mean anything before the real fields are known. */
export const ANY_CUSTOM_FIELD: TQLCustomField[] = (["TEXT", "NUMBER", "MULTI_SELECT", "CHECKBOX", "DATE"] as const).map((type) => ({
  id: type,
  projectId: "",
  name: "",
  type,
  options: [],
}));
