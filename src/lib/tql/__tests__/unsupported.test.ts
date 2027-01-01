import { describe, expect, it } from "vitest";
import { TQLParser } from "../parser";
import { unsupportedTqlParts } from "../unsupported";

function check(tql: string) {
  const parsed = TQLParser.parse(tql);
  if (!parsed.success) throw new Error(parsed.error.message);
  return unsupportedTqlParts(parsed.query);
}

describe("unsupportedTqlParts", () => {
  it("accepts what the compiler understands", () => {
    for (const tql of [
      'project = APOLLO AND assignee IS EMPTY AND status NOT IN ("DONE") ORDER BY priority DESC',
      "assignee = currentUser() OR reporter != currentUser()",
      "sprint IN openSprints() AND priority >= HIGH",
      'text ~ "login" AND NOT (type = EPIC)',
      'created >= "-7d" AND storyPoints > 3',
    ]) {
      expect(check(tql), tql).toEqual([]);
    }
  });

  it("names unknown fields and operators a field doesn't take, wherever they are", () => {
    expect(check("asignee = Ada")).toEqual(["asignee ="]);
    expect(check('project = APOLLO AND (type = BUG OR NOT summry ~ "x")')).toEqual(["summry ~"]);
    expect(check('dueDate < "soon"')).toEqual(["dueDate <"]);
    expect(check("type = BUG ORDER BY colour")).toEqual(["ORDER BY colour"]);
  });
});
