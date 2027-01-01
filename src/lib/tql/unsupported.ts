import { TQLNode, TQLPredicateNode, TQLQuery } from "./ast";
import { TQLCompiler, TQLCompilerContext } from "./compiler";

/**
 * The parts of a well-formed query the compiler would silently ignore: an
 * unknown field, or an operator or value a field doesn't take.
 *
 * An ignored condition matches every issue. In the Issues page people see that
 * and fix the query; a program acting on the results would not notice.
 */
export function unsupportedTqlParts(query: TQLQuery, context: TQLCompilerContext = {}): string[] {
  // No project boundary here, so an ignored part compiles to nothing at all.
  const compiler = new TQLCompiler({ ...context, accessibleProjectIds: undefined });
  const ignored: string[] = [];

  for (const predicate of predicatesOf(query.where)) {
    const { where } = compiler.compile({ where: predicate, orderBy: [] });
    if (Object.keys(where).length === 0) ignored.push(`${predicate.field} ${predicate.operator}`);
  }
  for (const order of query.orderBy) {
    if (compiler.compile({ orderBy: [order] }).orderBy.length === 0) ignored.push(`ORDER BY ${order.field}`);
  }
  return ignored;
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
