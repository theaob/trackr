/** TQL from its parsed form: for chips, saved views and error messages. */
import type { TQLNode, TQLValue } from "./ast";

export const quote = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
const RELATIVE = /^[+-]?\d+[a-z]+$/i;

export function printValue(v: TQLValue): string {
  switch (v.type) {
    case "STRING":
      return RELATIVE.test(v.value) ? v.value : quote(v.value);
    case "NUMBER":
      return v.raw ?? String(v.value);
    case "FUNCTION":
      return `${v.name}(${v.args.map(printValue).join(", ")})`;
    case "LIST":
      return `(${v.values.map(printValue).join(", ")})`;
    case "EMPTY":
      return "EMPTY";
  }
}

/** A condition as TQL text, parenthesized where precedence needs it. */
export function printNode(node: TQLNode, parent?: "AND" | "OR" | "NOT"): string {
  if (node.type === "PREDICATE") {
    if (node.operator === "IS EMPTY" || node.operator === "IS NOT EMPTY") return `${node.field} ${node.operator.toLowerCase().replace("empty", "EMPTY")}`;
    return `${node.field} ${node.operator === "IN" || node.operator === "NOT IN" ? node.operator.toLowerCase() : node.operator} ${printValue(node.value)}`;
  }
  if (node.type === "NOT") return `NOT ${printNode(node.child, "NOT")}`;
  const text = `${printNode(node.left, node.type)} ${node.type} ${printNode(node.right, node.type)}`;
  return parent && parent !== node.type ? `(${text})` : text;
}
