import { describe, expect, it } from "vitest";
import { sortBacklog } from "@/lib/backlogSort";
import { needsExpediteRow } from "@/lib/board";

const issue = (id: string, priority: string, dueDate: string | null, createdAt: string) => ({ id, priority: priority as never, dueDate, createdAt });
const list = [
  issue("a", "LOW", null, "2027-01-01"),
  issue("b", "HIGHEST", "2027-03-01", "2027-01-03"),
  issue("c", "MEDIUM", "2027-02-01", "2027-01-02"),
  issue("d", "HIGHEST", null, "2026-12-01"),
];
const ids = (issues: { id: string }[]) => issues.map((i) => i.id).join("");

describe("sorting the backlog", () => {
  it("shows another order without touching the team's", () => {
    expect(ids(sortBacklog(list, "TEAM"))).toBe("abcd");
    expect(ids(sortBacklog(list, "PRIORITY"))).toBe("bdca");
    expect(ids(sortBacklog(list, "DUE"))).toBe("cbad");
    expect(ids(sortBacklog(list, "NEWEST"))).toBe("bcad");
    expect(ids(list)).toBe("abcd");
  });
});

describe("the Expedite row", () => {
  it("is there while Highest priority work is unfinished", () => {
    const at = (priority: string, status: string) => needsExpediteRow([{ priority: "LOW", status: "TODO" }, { priority, status }], ["DONE"]);
    expect([at("HIGHEST", "TODO"), at("HIGHEST", "DONE"), at("HIGH", "TODO")]).toEqual([true, false, false]);
  });
});
