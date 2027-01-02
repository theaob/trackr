import { describe, expect, it } from "vitest";
import { issuesToCSV } from "@/lib/issueCsv";
import { COLUMNS } from "@/lib/issueQuery";
import { customFieldValueOf, guessDayOrder, guessMapping, parseCsv, parseImportDate, planImport, type ImportContext } from "@/lib/issueImport";

const context: ImportContext = {
  isKanban: false,
  statuses: ["BACKLOG", "TODO", "IN_PROGRESS", "DONE"],
  users: [{ id: "u1", name: "Ada Lovelace", email: "ada@x.dev" }, { id: "u2", name: "Sam" }, { id: "u3", name: "sam" }],
  sprints: [{ id: "s1", name: "Sprint 1" }],
  versions: [{ id: "v1", name: "1.0" }],
  components: [{ id: "c1", name: "API" }, { id: "c2", name: "Web, mobile" }],
  customFields: [{ id: "f1", name: "Size", type: "SELECT", options: '["S","M"]', required: false }],
};
const plan = (csv: string, options = {}, ctx = context) => {
  const file = parseCsv(csv);
  return planImport(file, guessMapping(file.headers, ctx.customFields), ctx, options);
};

describe("reading CSV", () => {
  it("handles quotes, line breaks inside them, other delimiters and short rows", () => {
    expect(parseCsv('\uFEFFTitle,Notes\r\n"Say ""hi"", now","two\r\nlines"\r\n\r\nLast')).toEqual({
      headers: ["Title", "Notes"],
      rows: [{ line: 2, cells: ['Say "hi", now', "two\r\nlines"] }, { line: 5, cells: ["Last", ""] }],
    });
    expect(parseCsv("a;b\n1,5;2").rows[0].cells).toEqual(["1,5", "2"]);
    expect(parseCsv("a\tb\r1\t2").rows[0]).toEqual({ line: 2, cells: ["1", "2"] });
    expect(parseCsv("a,\n1,2").headers).toEqual(["a", "Column 2"]);
    expect(parseCsv("")).toEqual({ headers: [], rows: [] });
  });
});

describe("dates", () => {
  it("are read the way round the file writes them", () => {
    const read = (d: string, order: "dmy" | "mdy" = "dmy") => parseImportDate(d, order);
    expect(read("3/4/2026")).toBe("2026-04-03");
    expect(read("3/4/2026", "mdy")).toBe("2026-03-04");
    for (const d of ["2026-04-03", "2026-04-03T10:00:00Z", "03/Apr/26 9:15 AM", "3 April 2026", "Apr 3, 2026", "3.4.26"]) expect(read(d), d).toBe("2026-04-03");
    for (const d of ["31/2/2026", "soon", "13/13/2026", "3 Foo 2026"]) expect(read(d), d).toBeNull();
    expect(guessDayOrder(["3/4/2026"])).toEqual({ order: "dmy", certain: false });
    expect(guessDayOrder(["3/4/2026", "3/14/2026"])).toEqual({ order: "mdy", certain: true });
    expect(guessDayOrder(["2026-01-01", ""])).toBeNull();
  });
});

it("stores custom field values only when the field can hold them", () => {
  expect(customFieldValueOf({ type: "MULTI_SELECT", options: '["A","B"]' }, "b; a")).toBe('["B","A"]');
  expect(customFieldValueOf({ type: "MULTI_SELECT", options: '["A","B"]' }, "a; c")).toBeNull();
  expect(customFieldValueOf({ type: "CHECKBOX" }, "Yes")).toBe("true");
  expect(customFieldValueOf({ type: "NUMBER" }, "4x")).toBeNull();
});

describe("planning an import", () => {
  it("matches what the project has, and says what it can't keep", () => {
    const res = plan(
      [
        "Summary,Issue Type,Status,Priority,Assignee,Story Points,Labels,Component/s,Sprint,Fix Version/s,Due Date,Size",
        'One,Bug,In Progress,Major,ADA@x.dev,3,"a; b","Web, mobile",sprint 1,1.0,2026-05-01,m',
        "Two,Saga,Parked,Odd,Sam,1.5,,DB,Old,9.9,soon,XL",
        ",Task,,,,,,,,,,",
      ].join("\n")
    );
    expect(res.items[0]).toEqual({
      line: 2, title: "One", type: "BUG", status: "IN_PROGRESS", priority: "HIGH", assigneeId: "u1", storyPoints: 3, labels: ["a", "b"],
      componentIds: ["c2"], sprintId: "s1", versionId: "v1", dueDate: "2026-05-01", customFieldValues: { f1: "M" },
    });
    expect(res.items[1]).toEqual({ line: 3, title: "Two", type: "TASK", labels: [], componentIds: [], customFieldValues: {} });
    expect(res.warnings).toHaveLength(10);
    expect(res.skipped).toEqual([{ line: 4, reason: "It has no title." }]);
  });

  it("puts parents first, and drops ones that aren't there or go in circles", () => {
    const res = plan("Key,Title,Parent\nX-2,Child,x-1\nX-1,Parent,\nX-3,Ring,X-4\nX-4,Ring,X-3\nX-5,Lost,Q-9\nX-6,Here,B-1\nX-7,Self,X-7", { knownKeys: new Set(["B-1"]) });
    expect(res.items.slice(0, 2).map((i) => [i.line, i.parentLine])).toEqual([[3, undefined], [2, 3]]);
    expect(res.items.find((i) => i.line === 7)?.parentKey).toBe("B-1");
    const parentOf = new Map(res.items.map((i) => [i.line, i.parentLine]));
    expect([parentOf.get(4), parentOf.get(5)].filter(Boolean).length).toBeLessThan(2);
    expect(parentOf.get(8)).toBeUndefined();
    expect(res.items).toHaveLength(7);
  });

  it("skips rows without a required field, unless there's something to use", () => {
    const ctx = { ...context, customFields: [{ ...context.customFields[0], required: true }] };
    expect(plan("Title,Size\nOne,\nTwo,S", {}, ctx).skipped).toEqual([{ line: 2, reason: "Size is required in this project." }]);
    expect(plan("Title\nOne", { defaults: { f1: "S" } }, ctx).items[0].customFieldValues).toEqual({ f1: "S" });
  });

  it("reads back what the Issues page exports", () => {
    const issue = {
      id: "1", key: "APOLLO-1", title: '=SUM(1), "quoted"', type: "STORY", status: "IN_PROGRESS", priority: "HIGHEST", storyPoints: 5,
      assignee: { name: "Ada Lovelace" }, sprint: { name: "Sprint 1" }, version: { name: "1.0" }, labels: [{ label: { name: "ui" } }, { label: { name: "web" } }],
      dueDate: "2026-05-01T00:00:00.000Z", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    };
    const res = plan(issuesToCSV([issue as never], COLUMNS.map((c) => c.id)));
    expect(res).toEqual({
      skipped: [],
      warnings: [],
      items: [{
        line: 2, title: '=SUM(1), "quoted"', type: "STORY", status: "IN_PROGRESS", priority: "HIGHEST", storyPoints: 5, assigneeId: "u1", sprintId: "s1",
        versionId: "v1", labels: ["ui", "web"], dueDate: "2026-05-01", componentIds: [], customFieldValues: {},
      }],
    });
  });
});
