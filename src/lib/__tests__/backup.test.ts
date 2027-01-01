import { execFileSync, spawnSync } from "child_process";
import fs from "fs";
import path from "path";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Backups of a real database and files, read back with the system's tar and
// put back with the real restore script.
const env = vi.hoisted(() => {
  const root = `${process.env.TMPDIR || "/tmp"}/tamam-backup-${process.pid}-${Date.now()}`;
  process.env.DATABASE_URL = `file:${root}/data/dev.db`;
  process.env.TAMAM_DATA_DIR = `${root}/data`;
  return { root, data: `${root}/data` };
});
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => undefined }),
  headers: async () => new Headers(),
}));

import { GET } from "@/app/api/backups/[name]/route";
import prisma from "@/lib/db";
import { runAsUser } from "@/lib/auth/actingUser";
import { createBackupNow, deleteBackup, getBackups, saveBackupSettings } from "@/lib/actions/backups";
import { createBackup, deleteBackupFile, isBackupName, isBackupRunning, listBackups, runDueBackup } from "@/lib/backup";

const DAY_MS = 24 * 60 * 60 * 1000;
const backups = path.join(env.data, "backups");
const ids: Record<string, string> = {};
const as = async <T>(who: string, work: () => Promise<T>) =>
  runAsUser(await prisma.user.findUniqueOrThrow({ where: { id: ids[who] } }), work);
const write = (file: string, data: string | Buffer) => {
  fs.mkdirSync(path.dirname(path.join(env.data, file)), { recursive: true });
  fs.writeFileSync(path.join(env.data, file), data);
};
const inArchive = (name: string) =>
  execFileSync("tar", ["-tzf", path.join(backups, name)], { encoding: "utf8" }).trim().split("\n");
const download = (name: string) =>
  GET(new NextRequest(`http://localhost/api/backups/x`), { params: Promise.resolve({ name }) });
const until = async (done: () => boolean | Promise<boolean>) => {
  for (let i = 0; i < 200 && !(await done()); i++) await new Promise((r) => setTimeout(r, 20));
};

// Sizes around tar's 512-byte blocks.
const FILES: Record<string, Buffer> = {
  "attachments/issue1/stored-a": Buffer.from("hello"),
  "attachments/issue1/stored-b": Buffer.alloc(512, 1),
  "attachments/issue2/stored-c": Buffer.alloc(100_001, 7),
  "attachments/issue2/empty": Buffer.alloc(0),
  "avatars/user1.png": Buffer.alloc(513, 2),
};

beforeAll(async () => {
  fs.mkdirSync(env.data, { recursive: true });
  execFileSync(
    process.execPath,
    [path.resolve("node_modules/prisma/build/index.js"), "db", "push", "--skip-generate"],
    { env: process.env, stdio: "ignore" }
  );
  for (const [id, admin] of [["ada", true], ["sam", false]] as const) {
    ids[id] = (await prisma.user.create({ data: { name: id, email: `${id}@team.dev`, isInstanceAdmin: admin } })).id;
  }
  for (const [file, data] of Object.entries(FILES)) write(file, data);
  write(".session-secret", "do not copy");
  write("attachments/.DS_Store", "not an upload");
});

beforeEach(async () => {
  fs.rmSync(backups, { recursive: true, force: true });
  await prisma.instanceSettings.deleteMany({});
  await prisma.notification.deleteMany({});
});

afterAll(async () => {
  await prisma.$disconnect();
  fs.rmSync(env.root, { recursive: true, force: true });
});

describe("a backup", () => {
  it("holds the database and every upload, and not the session secret", async () => {
    const { name, size, kind } = await createBackup("manual");
    expect(kind).toBe("manual");
    expect(size).toBe(fs.statSync(path.join(backups, name)).size);
    expect(inArchive(name).sort()).toEqual(["backup.json", "dev.db", ...Object.keys(FILES)].sort());

    const out = path.join(env.root, "out");
    fs.mkdirSync(out);
    execFileSync("tar", ["-xzf", path.join(backups, name), "-C", out]);
    for (const [file, data] of Object.entries(FILES)) expect(fs.readFileSync(path.join(out, file)).equals(data)).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(out, "backup.json"), "utf8"))).toMatchObject({ app: "tamam" });
  });

  it("can be read by nobody else on the machine, and leaves no scraps behind", async () => {
    write("backups/.partial-old.db", "left by a crash");
    const { name } = await createBackup("manual");
    expect(fs.readdirSync(backups)).toEqual([name]);
    expect(fs.statSync(backups).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(backups, name)).mode & 0o777).toBe(0o600);
  });

  it("is made one at a time, and never overwrites another", async () => {
    const first = createBackup("manual");
    expect(isBackupRunning()).toBe(true);
    await expect(createBackup("manual")).rejects.toThrow("already being made");
    await first;
    await createBackup("manual");
    expect(await listBackups()).toHaveLength(2);
    expect(isBackupRunning()).toBe(false);
  });
});

describe("backups", () => {
  it("are for instance administrators only", async () => {
    const { name } = await createBackup("manual");
    for (const action of [getBackups, createBackupNow, () => deleteBackup(name), () => saveBackupSettings({ automatic: true, keep: 7 })]) {
      expect(await as("sam", action)).toMatchObject({ success: false });
    }
    expect((await as("sam", () => download(name))).status).toBe(403);
    expect((await download(name)).status).toBe(401);
    expect(await listBackups()).toHaveLength(1);
  });

  it("are listed, downloaded and deleted", async () => {
    const made = await as("ada", createBackupNow);
    if (!made.success) throw new Error("no backup");
    expect(await as("ada", getBackups)).toMatchObject({ backups: [made.backup], running: false });

    const res = await as("ada", () => download(made.backup.name));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = Buffer.from(await res.arrayBuffer());
    expect(body.equals(fs.readFileSync(path.join(backups, made.backup.name)))).toBe(true);
    expect(res.headers.get("content-length")).toBe(String(body.length));

    expect(await as("ada", () => deleteBackup(made.backup.name))).toEqual({ success: true });
    expect(await listBackups()).toEqual([]);
  });

  it("can't be used to reach another file", async () => {
    for (const name of ["../dev.db", "..%2Fdev.db", ".session-secret", "tamam-20270101-000000-manual.tar.gz/../../dev.db", ""]) {
      expect(isBackupName(name)).toBe(false);
      expect((await as("ada", () => download(name))).status).toBe(404);
      expect(await as("ada", () => deleteBackup(name))).toMatchObject({ success: false });
    }
    await expect(deleteBackupFile("../dev.db")).rejects.toThrow();
    expect(fs.existsSync(path.join(env.data, "dev.db"))).toBe(true);
  });
});

describe("automatic backups", () => {
  const automatic = async () => (await listBackups()).filter((b) => b.kind === "auto");

  it("are off until turned on, and then start right away", async () => {
    await runDueBackup();
    expect(await listBackups()).toEqual([]);

    expect(await as("ada", () => saveBackupSettings({ automatic: true, keep: 7 }))).toEqual({ success: true });
    await until(async () => (await automatic()).length === 1 && !isBackupRunning());
    expect(await automatic()).toHaveLength(1);
    expect(await as("ada", () => saveBackupSettings({ automatic: true, keep: 0 }))).toMatchObject({ success: false });
  });

  it("come once a day, keep the newest, and leave backups made by hand alone", async () => {
    await prisma.instanceSettings.create({ data: { id: "default", automaticBackups: true, automaticBackupsKept: 2 } });
    const old = ["20200101-000000-auto", "20200102-000000-auto", "20200103-000000-manual"].map((n) => `tamam-${n}.tar.gz`);
    for (const name of old) write(`backups/${name}`, "x");

    await runDueBackup();
    const [newest, second, ...rest] = await automatic();
    expect([second.name, rest]).toEqual([old[1], []]);
    expect((await listBackups()).some((b) => b.name === old[2])).toBe(true);

    await runDueBackup();
    expect(await automatic()).toEqual([newest, second]);
    await runDueBackup(Date.now() + DAY_MS);
    expect((await automatic()).some((b) => b.name === old[1])).toBe(false);
  });

  it("tell the administrators once when they stop working, and clear that when they work again", async () => {
    await prisma.instanceSettings.create({ data: { id: "default", automaticBackups: true } });
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    // A file where the folder should be.
    write("backups", "in the way");
    await runDueBackup();
    await runDueBackup();
    quiet.mockRestore();
    expect((await prisma.instanceSettings.findFirstOrThrow()).lastBackupError).toBeTruthy();
    expect(await prisma.notification.findMany({ select: { userId: true, link: true } })).toEqual([
      { userId: ids.ada, link: "/settings?section=backups" },
    ]);

    fs.rmSync(backups);
    await runDueBackup();
    expect((await prisma.instanceSettings.findFirstOrThrow()).lastBackupError).toBeNull();
  });
});

describe("restoring", () => {
  const restore = (...args: string[]) =>
    spawnSync(process.execPath, [path.resolve("scripts/restore-backup.cjs"), ...args], { env: process.env, encoding: "utf8" });

  it("brings back the database and files, and sets aside what was there", async () => {
    const { name } = await createBackup("manual");
    await prisma.user.create({ data: { name: "late", email: "late@team.dev" } });
    write("attachments/issue1/stored-a", "changed since");
    write("attachments/issue9/added-later", "new");
    await prisma.$disconnect();

    expect(restore("--list").stdout).toContain(name);
    const res = restore(name);
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);

    expect((await prisma.user.findMany({ select: { name: true } })).map((u) => u.name).sort()).toEqual(["ada", "sam"]);
    for (const [file, data] of Object.entries(FILES)) expect(fs.readFileSync(path.join(env.data, file)).equals(data)).toBe(true);
    expect(fs.existsSync(path.join(env.data, "attachments/issue9"))).toBe(false);
    expect(fs.readFileSync(path.join(env.data, ".session-secret"), "utf8")).toBe("do not copy");

    const aside = fs.readdirSync(env.data).find((n) => n.startsWith("before-restore-"))!;
    expect(fs.readFileSync(path.join(env.data, aside, "attachments/issue9/added-later"), "utf8")).toBe("new");
    expect(fs.existsSync(path.join(env.data, aside, "dev.db"))).toBe(true);
    expect(fs.readdirSync(env.data).some((n) => n.startsWith(".restoring-"))).toBe(false);
  });

  it("refuses anything that isn't a backup, without touching the data", async () => {
    await prisma.$disconnect();
    const before = fs.readFileSync(path.join(env.data, "dev.db"));
    const pack = path.join(env.root, "pack");
    fs.mkdirSync(pack);
    fs.writeFileSync(path.join(pack, "dev.db"), "x");
    fs.writeFileSync(path.join(pack, "evil.sh"), "x");
    const archive = (name: string, ...args: string[]) => {
      execFileSync("tar", ["-czPf", path.join(env.root, name), "-C", pack, ...args], { stdio: "ignore" });
      return path.join(env.root, name);
    };
    for (const file of [
      archive("extra.tar.gz", "dev.db", "evil.sh"),
      archive("outside.tar.gz", "dev.db", "../pack/evil.sh"),
      archive("nodb.tar.gz", "--transform=s/evil.sh/backup.json/", "evil.sh"),
      path.join(env.root, "missing.tar.gz"),
    ]) {
      const res = restore(file);
      expect(res.status).toBe(1);
      expect(res.stderr).toMatch(/isn't a Tamam backup|No backup at/);
    }
    expect(fs.readFileSync(path.join(env.data, "dev.db")).equals(before)).toBe(true);
  });
});
