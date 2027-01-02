import { execFileSync } from "child_process";
import fs from "fs";
import path from "path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// What Tamam relies on from Prisma's SQLite adapter, and adds to it.
const dbFile = vi.hoisted(() => {
  const file = `${process.env.TMPDIR || "/tmp"}/tamam-database-${process.pid}-${Date.now()}.db`;
  process.env.DATABASE_URL = `file:${file}`;
  return file;
});

import { GET as health } from "@/app/api/health/route";
import prisma from "@/lib/db";
import { databaseFile } from "../../../scripts/database.cjs";

beforeAll(() => {
  execFileSync(process.execPath, [path.resolve("node_modules/prisma/build/index.js"), "db", "push"], {
    env: { ...process.env, DATABASE_URL: `file:${dbFile}` },
    stdio: "ignore",
  });
});
beforeEach(() => prisma.user.deleteMany({}));
afterAll(async () => {
  await prisma.$disconnect();
  for (const f of [dbFile, `${dbFile}-journal`]) fs.rmSync(f, { force: true });
});

const add = (name: string, client: Pick<typeof prisma, "user"> = prisma) => client.user.create({ data: { name, email: `${name}@x.dev` } });
const names = async () => (await prisma.user.findMany({ orderBy: { name: "asc" } })).map((u) => u.name);
const pause = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("the database", () => {
  it("keeps a change made meanwhile when someone else's transaction is rolled back", async () => {
    let began!: () => void;
    const open = new Promise<void>((resolve) => (began = resolve));
    const failing = prisma.$transaction(async (tx) => {
      await add("undone", tx);
      began();
      await pause();
      throw new Error("no");
    });
    await open;
    const meanwhile = add("kept");
    const seen = names();
    await expect(failing).rejects.toThrow("no");
    await meanwhile;
    // Nor does anyone see what isn't there in the end.
    expect(await seen).not.toContain("undone");
    expect(await names()).toEqual(["kept"]);
  });

  it("carries on after transactions that fail, at once, by taking too long or by waiting too long", async () => {
    await add("a");
    await expect(prisma.$transaction([add("b"), add("a")])).rejects.toThrow();
    await expect(
      prisma.$transaction(
        async (tx) => {
          await add("late", tx);
          await new Promise((resolve) => setTimeout(resolve, 300));
          await add("later", tx);
        },
        { timeout: 50 }
      )
    ).rejects.toThrow();
    const slow = prisma.$transaction(async (tx) => {
      await add("slow", tx);
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    await expect(prisma.$transaction((tx) => add("impatient", tx), { maxWait: 50 })).rejects.toThrow();
    await slow;
    await Promise.all(["c", "d"].map((name) => prisma.$transaction((tx) => add(name, tx))));
    expect(await names()).toEqual(["a", "c", "d", "slow"]);
  });

  it("stores dates as earlier versions did, so old and new ones compare", async () => {
    const at = new Date("2026-05-04T10:20:30.456Z");
    await prisma.user.create({ data: { name: "new", email: "new@x.dev", createdAt: at } });
    const [row] = await prisma.$queryRaw<{ type: string; value: bigint }[]>`SELECT typeof(createdAt) AS type, createdAt + 0 AS value FROM User`;
    expect([row.type, Number(row.value)]).toEqual(["integer", at.getTime()]);
    expect(await prisma.user.count({ where: { createdAt: { gt: new Date(at.getTime() - 1), lte: at } } })).toBe(1);
  });

  it("loads what belongs to more than 999 rows at once, in order, as a long backlog needs", async () => {
    await prisma.user.createMany({ data: Array.from({ length: 1200 }, (_, i) => ({ name: `n${i}`, email: `${i}@x.dev` })) });
    const people = await prisma.user.findMany({ include: { notifications: { orderBy: { createdAt: "asc" } } } });
    expect(people).toHaveLength(1200);
    const { count } = await prisma.user.updateMany({ where: { id: { in: people.map((p) => p.id) } }, data: { name: "same" } });
    expect(count).toBe(1200);
  });

  it("is found from DATABASE_URL, relative to the prisma folder", () => {
    const before = process.env.DATABASE_URL;
    try {
      process.env.DATABASE_URL = "file:./dev.db?connection_limit=1";
      expect(databaseFile()).toBe(path.resolve("prisma/dev.db"));
      process.env.DATABASE_URL = "file:/app/data/dev.db";
      expect(databaseFile()).toBe("/app/data/dev.db");
    } finally {
      process.env.DATABASE_URL = before;
    }
  });
});

describe("the health check", () => {
  it("says whether the database can be read, and nothing else", async () => {
    const well = await health();
    expect([well.status, await well.json()]).toEqual([200, { ok: true }]);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const intact = fs.readFileSync(dbFile);
    fs.writeFileSync(dbFile, Buffer.alloc(intact.length, "x"));
    const ill = await health();
    fs.writeFileSync(dbFile, intact);
    expect([ill.status, await ill.json()]).toEqual([503, { ok: false }]);
    expect((await health()).status).toBe(200);
    log.mockRestore();
  });
});
