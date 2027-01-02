import type { TQLNode, TQLPredicateNode, TQLQuery } from "./ast";
import { TQLCompiler } from "./compiler";
import { customFieldName, sameFieldName, type TQLCustomField } from "./customFields";
import { TQLParser } from "./parser";
import { printNode } from "./print";

/**
 * The parts of a well-formed query that mean nothing here: an unknown field,
 * or an operator or value a field doesn't take. The compiler skips them, and a
 * skipped condition matches every issue.
 */
export function unsupportedTqlParts(query: TQLQuery, customFields?: TQLCustomField[]): string[] {
  // No project boundary here, so a skipped part compiles to nothing at all.
  const compiler = new TQLCompiler({ customFields });
  const skipped: string[] = [];

  for (const predicate of predicatesOf(query.where)) {
    const { where } = compiler.compile({ where: predicate, orderBy: [] });
    if (Object.keys(where).length === 0) skipped.push(printNode(predicate));
  }
  for (const order of query.orderBy) {
    if (compiler.compile({ orderBy: [order] }).orderBy.length === 0) skipped.push(`ORDER BY ${order.field}`);
  }
  return skipped;
}

/**
 * Reads a query, refusing one with a mistake or a part that means nothing.
 * Custom fields are only looked up when they're given; without them, cf[Name]
 * is taken on trust and the search itself says when there's no such field.
 */
export function checkTql(tql: string, customFields?: TQLCustomField[]): { ok: true; query: TQLQuery } | { ok: false; error: string } {
  const parsed = TQLParser.parse(tql);
  if (!parsed.success) return { ok: false, error: parsed.error.message };
  if (customFields) {
    const names = new Set(predicatesOf(parsed.query.where).map((p) => customFieldName(p.field)));
    for (const name of names) {
      if (name !== null && !customFields.some((f) => sameFieldName(f.name, name))) {
        return { ok: false, error: `There's no custom field called "${name}".` };
      }
    }
  }
  const skipped = unsupportedTqlParts(parsed.query, customFields);
  if (skipped.length > 0) {
    return { ok: false, error: `Not understood: ${skipped.join("; ")}. Check the field name, operator and value. Custom fields are written cf[Name].` };
  }
  return { ok: true, query: parsed.query };
}

/** Whether a query mentions any custom field. */
export function usesCustomFields(query: TQLQuery): boolean {
  return predicatesOf(query.where).some((p) => customFieldName(p.field) !== null);
}

function predicatesOf(node: TQLNode | undefined): TQLPredicateNode[] {
  if (!node) return [];
  switch (node.type) {
    case "PREDICATE":
      return [node];
    case "NOT":
      return predicatesOf(node.child);
    default:
      return [...predicatesOf(node.left), ...predicatesOf(node.right)];
  }
}
