import { execFileSync } from "child_process";
import fs from "fs";
import path from "path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// A version's life, through the real actions against a throwaway database.
const dbFile = vi.hoisted(() => {
  const file = `${process.env.TMPDIR || "/tmp"}/tamam-releases-${process.pid}-${Date.now()}.db`;
  process.env.DATABASE_URL = `file:${file}`;
  return file;
});
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => undefined }),
  headers: async () => new Headers(),
}));

import prisma from "@/lib/db";
import { runAsUser } from "@/lib/auth/actingUser";
import { bulkEditIssues } from "@/lib/actions/bulkIssues";
import { createIssue, updateIssue } from "@/lib/actions/issues";
import {
  addIssuesToVersion,
  archiveVersion,
  createVersion,
  deleteVersion,
  getProjectVersions,
  getVersionReleaseNotesData,
  releaseVersion,
  removeIssueFromVersion,
  unreleaseVersion,
  updateVersion,
} from "@/lib/actions/versions";
import { nextVersionName, statusAfterUnarchive } from "@/lib/versionRules";

const ids: Record<string, string> = {};
const as = async <T>(who: string, work: () => Promise<T>) =>
  runAsUser(await prisma.user.findUniqueOrThrow({ where: { id: ids[who] } }), work);
const ada = <T>(work: () => Promise<T>) => as("ada", work);
const row = (id: string) => prisma.version.findUniqueOrThrow({ where: { id } });
const versionOf = async (issueId: string) => (await prisma.issue.findUniqueOrThrow({ where: { id: issueId } })).versionId;

const makeVersion = (name: string, issueIds: string[] = []) =>
  ada(async () => {
    const res = await createVersion({ projectId: ids.project, name, issueIds });
    if (!res.success) throw new Error(res.error);
    return res.version.id as string;
  });
const makeIssue = (title: string, status = "TODO", extra: object = {}) =>
  ada(async () => {
    const res = (await createIssue({ projectId: ids.project, title, type: "TASK", status, ...extra } as never)) as {
      success: boolean;
      error?: string;
      issue: { id: string };
    };
    if (!res.success) throw new Error(res.error);
    return res.issue.id;
  });

beforeAll(async () => {
  execFileSync(
    process.execPath,
    [path.resolve("node_modules/prisma/build/index.js"), "db", "push", "--skip-generate"],
    { env: { ...process.env, DATABASE_URL: `file:${dbFile}` }, stdio: "ignore" }
  );
  for (const id of ["ada", "sam"]) ids[id] = (await prisma.user.create({ data: { name: id, email: `${id}@team.dev` } })).id;
});

beforeEach(async () => {
  await prisma.project.deleteMany({});
  const project = (key: string) =>
    prisma.project.create({
      data: {
        name: key,
        key,
        leadId: ids.ada,
        members: { create: [{ userId: ids.ada, role: "ADMIN" }, { userId: ids.sam, role: "VIEWER" }] },
      },
    });
  ids.project = (await project("REL")).id;
  ids.other = (await project("OTH")).id;
});

afterAll(async () => {
  await prisma.$disconnect();
  for (const f of [dbFile, `${dbFile}-journal`]) fs.rmSync(f, { force: true });
});

describe("releasing a version", () => {
  it("dates it, and leaves unfinished issues in it unless told otherwise", async () => {
    const issue = await makeIssue("Open");
    const v = await makeVersion("1.0", [issue]);
    await ada(() => releaseVersion(v, {}));
    expect(await row(v)).toMatchObject({ status: "RELEASED", releaseDate: expect.any(Date) });
    expect(await versionOf(issue)).toBe(v);
  });

  it("moves unfinished issues to another version, or out, and records it", async () => {
    const [open, done] = [await makeIssue("Open"), await makeIssue("Done", "DONE")];
    const next = await makeVersion("1.1");
    const v = await makeVersion("1.0", [open, done]);
    expect(await ada(() => releaseVersion(v, { moveUnresolvedToVersionId: next }))).toMatchObject({ success: true });
    expect([await versionOf(open), await versionOf(done)]).toEqual([next, v]);
    const log = await prisma.activityLog.findMany({ where: { issueId: open, field: "version" }, orderBy: { createdAt: "asc" } });
    expect(log.at(-1)).toMatchObject({ oldValue: "1.0", newValue: "1.1" });

    await ada(() => releaseVersion(next, { moveUnresolvedToVersionId: null }));
    expect(await versionOf(open)).toBeNull();
  });

  it("won't move them to a closed version or another project's, and then doesn't release", async () => {
    const closed = await makeVersion("0.9");
    await ada(() => releaseVersion(closed, {}));
    const foreign = (await prisma.version.create({ data: { name: "x", projectId: ids.other } })).id;
    const v = await makeVersion("1.0", [await makeIssue("Open")]);
    for (const target of [closed, foreign]) {
      expect(await ada(() => releaseVersion(v, { moveUnresolvedToVersionId: target }))).toMatchObject({ success: false });
    }
    expect((await row(v)).status).toBe("UNRELEASED");
  });

  it("can be taken back, once", async () => {
    const v = await makeVersion("1.0");
    await ada(() => releaseVersion(v, {}));
    expect(await ada(() => unreleaseVersion(v))).toMatchObject({ success: true });
    expect((await row(v)).status).toBe("UNRELEASED");
    expect(await ada(() => unreleaseVersion(v))).toMatchObject({ success: false });
  });
});

describe("archiving a version", () => {
  it.each(["UNRELEASED", "RELEASED"])("goes back to %s when restored", async (status) => {
    const v = await makeVersion("1.0");
    if (status === "RELEASED") await ada(() => releaseVersion(v, {}));
    // Archiving twice doesn't lose what it was.
    await ada(() => archiveVersion(v, true));
    await ada(() => archiveVersion(v, true));
    expect((await row(v)).status).toBe("ARCHIVED");
    await ada(() => archiveVersion(v, false));
    expect(await row(v)).toMatchObject({ status, statusBeforeArchive: null });
  });

  it("goes by the release date for versions archived before that was recorded", () => {
    const now = new Date("2027-01-02");
    const old = (releaseDate: string | null) =>
      statusAfterUnarchive({ statusBeforeArchive: null, releaseDate: releaseDate ? new Date(releaseDate) : null }, now);
    expect([old("2026-12-01"), old("2027-03-01"), old(null)]).toEqual(["RELEASED", "UNRELEASED", "UNRELEASED"]);
  });
});

describe("the next version", () => {
  it("is named after this one", () => {
    expect(["0.48.1", "2.09", "Sprint 9 (beta)", "1.9.0-rc", "Aurora"].map((n) => nextVersionName(n))).toEqual([
      "0.48.2", "2.10", "Sprint 10 (beta)", "1.9.1-rc", "",
    ]);
    expect(nextVersionName("1.0", ["1.1", " 1.2 "])).toBe("1.3");
  });

  it("is created with the release, and takes what isn't done", async () => {
    const [open, done] = [await makeIssue("Open"), await makeIssue("Done", "DONE")];
    const v = await makeVersion("5.0", [open, done]);
    const res = await ada(() => releaseVersion(v, { nextVersionName: " 5.1 ", moveUnresolvedToNext: true }));
    expect(res).toMatchObject({
      success: true,
      version: { status: "RELEASED", issueCount: { total: 1, done: 1 } },
      nextVersion: { name: "5.1", status: "UNRELEASED", issueCount: { total: 1, done: 0 } },
    });
    expect([await versionOf(open), await versionOf(done)]).toEqual([(res as any).nextVersion.id, v]);
  });

  it("needs a name of its own, or nothing is released", async () => {
    const v = await makeVersion("6.0");
    await makeVersion("6.1");
    expect(await ada(() => releaseVersion(v, { nextVersionName: "6.1" }))).toMatchObject({ success: false, error: expect.stringContaining("already") });
    expect(await ada(() => releaseVersion(v, { nextVersionName: " ", moveUnresolvedToNext: true }))).toMatchObject({ success: false });
    expect((await row(v)).status).toBe("UNRELEASED");
  });
});

describe.each(["released", "archived"])("a version that is %s", (state) => {
  let v: string;
  let inside: string;
  let outside: string;
  beforeEach(async () => {
    inside = await makeIssue("Inside", "DONE");
    outside = await makeIssue("Outside", "DONE");
    v = await makeVersion("1.0", [inside]);
    await ada<unknown>(() => (state === "released" ? releaseVersion(v, {}) : archiveVersion(v, true)));
  });

  it("doesn't take new issues, whichever way they come", async () => {
    const refused = { success: false, error: expect.stringContaining(`1.0 is ${state}`) };
    await ada(async () => {
      expect(await addIssuesToVersion(v, [outside])).toMatchObject(refused);
      expect(await updateVersion(v, { name: "1.0.0", issueIds: [inside, outside] })).toMatchObject(refused);
      expect(await updateIssue(outside, { versionId: v })).toMatchObject(refused);
      expect(await createIssue({ projectId: ids.project, title: "New", type: "TASK", versionId: v })).toMatchObject(refused);
      expect(await bulkEditIssues([inside, outside], { fields: { versionId: v } })).toMatchObject({
        succeeded: 1,
        failed: [{ id: outside }],
      });
    });
    expect(await prisma.issue.count({ where: { versionId: v } })).toBe(1);
    expect((await row(v)).name).toBe("1.0");
  });

  it("can still be renamed, and have issues edited or taken out", async () => {
    await ada(async () => {
      expect(await updateVersion(v, { name: "1.0.0", issueIds: [inside] })).toMatchObject({ success: true });
      expect(await updateIssue(inside, { title: "Renamed", versionId: v })).toMatchObject({ success: true });
      expect(await removeIssueFromVersion(inside)).toMatchObject({ success: true });
    });
    expect(await versionOf(inside)).toBeNull();
  });
});

describe("versions", () => {
  it("count their issues, and describe them in the release notes", async () => {
    const v = await makeVersion("1.0", [
      await makeIssue("Fixed it", "DONE", { type: "BUG", storyPoints: 3 }),
      await makeIssue("Later", "TODO", { type: "STORY", storyPoints: 5 }),
    ]);
    await ada(async () => {
      const [version] = (await getProjectVersions(ids.project)) as unknown as { issueCount: object }[];
      expect(version.issueCount).toMatchObject({ total: 2, done: 1, todo: 1, storyPoints: 8, completedStoryPoints: 3 });
      expect(JSON.stringify(await getVersionReleaseNotesData(v))).toContain("Fixed it");
    });
  });

  it("leave their issues behind when deleted", async () => {
    const issue = await makeIssue("Kept");
    const v = await makeVersion("1.0", [issue]);
    await ada(() => deleteVersion(v));
    expect(await versionOf(issue)).toBeNull();
  });

  it("only take issues from their own project", async () => {
    const foreign = await ada(() => createIssue({ projectId: ids.other, title: "Theirs", type: "TASK" }));
    const id = (foreign as unknown as { issue: { id: string } }).issue.id;
    const v = await makeVersion("1.0", [id]);
    await ada(() => addIssuesToVersion(v, [id]));
    await ada(() => updateVersion(v, { issueIds: [id] }));
    expect(await versionOf(id)).toBeNull();
  });

  it("aren't a viewer's to change", async () => {
    const v = await makeVersion("1.0");
    for (const attempt of [
      () => createVersion({ projectId: ids.project, name: "2.0" }),
      () => updateVersion(v, { name: "2.0" }),
      () => releaseVersion(v, {}),
      () => unreleaseVersion(v),
      () => archiveVersion(v, true),
      () => deleteVersion(v),
    ]) {
      expect(await as("sam", attempt)).toMatchObject({ success: false });
    }
    expect(await row(v)).toMatchObject({ name: "1.0", status: "UNRELEASED" });
    expect(await prisma.version.count({ where: { projectId: ids.project } })).toBe(1);
  });
});
