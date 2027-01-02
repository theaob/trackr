/**
 * Backups: one .tar.gz holding a consistent copy of the database and every
 * uploaded file, written into the data directory. scripts/restore-backup.cjs
 * puts one back.
 *
 * Deliberately not a "use server" file: nothing here checks who is asking.
 * A backup holds password hashes and webhook secrets, so every way to reach
 * one is for instance administrators only.
 */

import { createReadStream, createWriteStream, promises as fs } from "fs";
import crypto from "crypto";
import path from "path";
import { Readable } from "stream";
import { pipeline } from "stream/promises";
import { createGzip } from "zlib";
import packageJson from "../../package.json";
import prisma from "@/lib/db";
import { createNotifications } from "@/lib/emailNotifications";
import { attachmentDir, avatarDir, backupDir } from "@/lib/paths";

export type BackupKind = "manual" | "auto";

export interface BackupFile {
  name: string;
  kind: BackupKind;
  size: number;
  /** ISO time. */
  createdAt: string;
}

/** The only names listed, downloaded or deleted, so a crafted one can't reach another file. */
const BACKUP_NAME = /^tamam-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-(manual|auto)\.tar\.gz$/;
const TEMP_PREFIX = ".partial-";

/** A problem to show the administrator as it is. */
export class BackupError extends Error {}

export function isBackupName(name: unknown): name is string {
  return typeof name === "string" && BACKUP_NAME.test(name);
}

function backupName(kind: BackupKind, at: Date): string {
  const stamp = at.toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
  return `tamam-${stamp}-${kind}.tar.gz`;
}

/** Every backup on disk, newest first. */
export async function listBackups(): Promise<BackupFile[]> {
  const names = await fs.readdir(backupDir()).catch(() => [] as string[]);
  const backups = await Promise.all(
    names.map(async (name): Promise<BackupFile | null> => {
      const match = BACKUP_NAME.exec(name);
      if (!match) return null;
      const stat = await fs.stat(path.join(backupDir(), name)).catch(() => null);
      if (!stat?.isFile()) return null;
      const [, y, mo, d, h, mi, s, kind] = match;
      return { name, kind: kind as BackupKind, size: stat.size, createdAt: `${y}-${mo}-${d}T${h}:${mi}:${s}.000Z` };
    })
  );
  return backups
    .filter((b): b is BackupFile => b !== null)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function deleteBackupFile(name: string): Promise<void> {
  if (!isBackupName(name)) throw new BackupError("There's no backup with that name.");
  await fs.rm(path.join(backupDir(), name), { force: true });
}

/** A backup's contents, or null when there's no such backup. */
export async function openBackup(name: string): Promise<{ size: number; stream: Readable } | null> {
  if (!isBackupName(name)) return null;
  const file = path.join(backupDir(), name);
  const stat = await fs.stat(file).catch(() => null);
  return stat?.isFile() ? { size: stat.size, stream: createReadStream(file) } : null;
}

// ---- Writing one -------------------------------------------------------------

// On globalThis because Next bundles routes, actions and instrumentation
// separately: each would otherwise think no backup was running.
const holder = globalThis as unknown as { __tamamBackup?: { running: boolean; timer?: NodeJS.Timeout } };
const state = (holder.__tamamBackup ??= { running: false });

export function isBackupRunning(): boolean {
  return state.running;
}

export async function createBackup(kind: BackupKind): Promise<BackupFile> {
  if (state.running) throw new BackupError("A backup is already being made.");
  state.running = true;
  try {
    return await writeBackup(kind);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOSPC" || /disk is full/i.test(String(error))) {
      throw new BackupError("The disk filled up before the backup was finished.");
    }
    throw error;
  } finally {
    state.running = false;
  }
}

async function writeBackup(kind: BackupKind): Promise<BackupFile> {
  const dir = path.resolve(backupDir());
  await fs.mkdir(dir, { recursive: true });
  // A private directory keeps every file in it private too.
  await fs.chmod(dir, 0o700);
  // Left by a backup that was cut off, by a restart for one.
  for (const name of await fs.readdir(dir)) {
    if (name.startsWith(TEMP_PREFIX)) await fs.rm(path.join(dir, name), { force: true });
  }

  const files = [...(await filesIn(attachmentDir(), "attachments")), ...(await filesIn(avatarDir(), "avatars"))];
  await checkFreeSpace(dir, files);

  const temp = path.join(dir, TEMP_PREFIX + crypto.randomUUID());
  const snapshot = `${temp}.db`;
  const archive = `${temp}.tar.gz`;
  try {
    // SQLite's own way to copy a database that's in use: the copy is complete
    // and consistent, whatever is being written meanwhile.
    await prisma.$executeRawUnsafe(`VACUUM INTO '${snapshot.replace(/'/g, "''")}'`);

    const createdAt = new Date();
    const manifest = JSON.stringify({ app: "tamam", version: packageJson.version, createdAt: createdAt.toISOString() }, null, 2);
    await pipeline(
      Readable.from(tarEntries(manifest, snapshot, files)),
      createGzip(),
      createWriteStream(archive, { mode: 0o600 })
    );

    const name = await freeName(dir, kind, createdAt);
    await fs.rename(archive, path.join(dir, name));
    const made = (await listBackups()).find((b) => b.name === name);
    if (!made) throw new BackupError("The backup was written but can't be found.");
    return made;
  } finally {
    await fs.rm(snapshot, { force: true });
    await fs.rm(archive, { force: true });
  }
}

/** Two backups in the same second would share a name; the later one takes the next free second. */
async function freeName(dir: string, kind: BackupKind, at: Date): Promise<string> {
  const taken = new Set(await fs.readdir(dir));
  let name = backupName(kind, at);
  for (let s = 1; taken.has(name); s++) name = backupName(kind, new Date(at.getTime() + s * 1000));
  return name;
}

interface DataFile {
  /** Where it is on disk. */
  file: string;
  /** Where it goes in the archive. */
  entry: string;
  size: number;
}

/** Uploads as Tamam names them. Anything else in those folders isn't Tamam's, and restoring would refuse it. */
const UPLOAD_ENTRY = /^(attachments\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+|avatars\/[A-Za-z0-9_-]+\.[a-z]+)$/;

async function filesIn(dir: string, entry: string): Promise<DataFile[]> {
  const found: DataFile[] = [];
  for (const item of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const file = path.join(dir, item.name);
    if (item.isDirectory()) found.push(...(await filesIn(file, `${entry}/${item.name}`)));
    else if (item.isFile() && UPLOAD_ENTRY.test(`${entry}/${item.name}`)) {
      const stat = await fs.stat(file).catch(() => null);
      if (stat) found.push({ file, entry: `${entry}/${item.name}`, size: stat.size });
    }
  }
  return found;
}

/** Filling the disk would stop Tamam itself from saving anything, so refuse before getting there. */
async function checkFreeSpace(dir: string, files: DataFile[]) {
  const [{ page_count }] = await prisma.$queryRawUnsafe<{ page_count: bigint }[]>("PRAGMA page_count");
  const [{ page_size }] = await prisma.$queryRawUnsafe<{ page_size: bigint }[]>("PRAGMA page_size");
  // The copy of the database, then the archive, at worst as big as what's in it.
  const needed = 2 * Number(page_count) * Number(page_size) + files.reduce((sum, f) => sum + f.size, 0);
  const disk = await fs.statfs(dir).catch(() => null);
  const free = disk ? disk.bavail * disk.bsize : 0;
  // Some file systems report no free space at all; those find out by trying.
  if (free > 0 && free < needed + 50 * 1024 * 1024) {
    throw new BackupError("There isn't enough free disk space for a backup. Delete old ones or make room first.");
  }
}

const TAR_BLOCK = 512;

/** The archive, piece by piece, in the format `tar -xzf` reads. */
async function* tarEntries(manifest: string, snapshot: string, files: DataFile[]): AsyncGenerator<Buffer> {
  const info = Buffer.from(manifest);
  yield tarHeader("backup.json", info.length);
  yield padded(info);

  const { size } = await fs.stat(snapshot);
  yield tarHeader("dev.db", size);
  for await (const chunk of createReadStream(snapshot)) yield chunk as Buffer;
  yield Buffer.alloc(padding(size));

  for (const { file, entry } of files) {
    // Uploads are at most 25 MB. One deleted since it was listed is left out.
    const data = await fs.readFile(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!data) continue;
    yield tarHeader(entry, data.length);
    yield padded(data);
  }
  yield Buffer.alloc(TAR_BLOCK * 2);
}

const padding = (size: number) => (TAR_BLOCK - (size % TAR_BLOCK)) % TAR_BLOCK;
const padded = (data: Buffer) => Buffer.concat([data, Buffer.alloc(padding(data.length))]);

/** A ustar header for a regular file readable by its owner only. */
function tarHeader(name: string, size: number): Buffer {
  if (Buffer.byteLength(name) > 100) throw new Error(`Name too long for a backup: ${name}`);
  const header = Buffer.alloc(TAR_BLOCK);
  const octal = (value: number, length: number) => value.toString(8).padStart(length - 1, "0") + "\0";
  header.write(name, 0);
  header.write(octal(0o600, 8), 100);
  header.write(octal(0, 8), 108);
  header.write(octal(0, 8), 116);
  // Eleven octal digits stop at 8 GB; bigger sizes are stored in binary.
  if (size < 8 ** 11) header.write(octal(size, 12), 124);
  else {
    header.writeUInt8(0x80, 124);
    header.writeBigUInt64BE(BigInt(size), 128);
  }
  header.write(octal(Math.floor(Date.now() / 1000), 12), 136);
  header.write("        ", 148);
  header.write("0", 156);
  header.write("ustar\0" + "00", 257);
  const sum = header.reduce((total, byte) => total + byte, 0);
  header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
  return header;
}

// ---- Every day ---------------------------------------------------------------

const HOUR_MS = 60 * 60 * 1000;

export interface BackupSettings {
  automatic: boolean;
  keep: number;
  lastError: string | null;
}

export async function getBackupSettings(): Promise<BackupSettings> {
  const row = await prisma.instanceSettings.findUnique({ where: { id: "default" } });
  return {
    automatic: row?.automaticBackups ?? false,
    keep: row?.automaticBackupsKept ?? 7,
    lastError: row?.lastBackupError ?? null,
  };
}

/** Make the day's automatic backup if it's due, and drop the oldest automatic ones. Never throws. */
export async function runDueBackup(now = Date.now()): Promise<void> {
  try {
    const settings = await getBackupSettings();
    if (!settings.automatic || state.running) return;
    const last = (await listBackups()).find((b) => b.kind === "auto");
    // Checked hourly, so a little under a day keeps it from drifting later.
    if (last && now - Date.parse(last.createdAt) < 23.5 * HOUR_MS) return;

    try {
      await createBackup("auto");
    } catch (error) {
      await reportFailure(error, settings.lastError);
      return;
    }
    if (settings.lastError) {
      await prisma.instanceSettings.update({ where: { id: "default" }, data: { lastBackupError: null } });
    }
    const automatic = (await listBackups()).filter((b) => b.kind === "auto");
    for (const old of automatic.slice(Math.max(1, settings.keep))) await deleteBackupFile(old.name);
  } catch (error) {
    console.error("Failed to run the automatic backup:", error);
  }
}

/** A backup that quietly stopped working is worse than none, so the first failure reaches the administrators' inboxes. */
async function reportFailure(error: unknown, previousError: string | null) {
  console.error("The automatic backup failed:", error);
  const message = error instanceof BackupError ? error.message : "The server log has the details.";
  await prisma.instanceSettings.update({ where: { id: "default" }, data: { lastBackupError: message } });
  if (previousError) return;
  const admins = await prisma.user.findMany({ where: { isInstanceAdmin: true, deactivatedAt: null }, select: { id: true } });
  await createNotifications(
    "system",
    admins.map(({ id }) => ({ userId: id, title: "The automatic backup failed", message, link: "/settings?section=backups" }))
  );
}

/** Called once when the server starts. */
export function startBackupSchedule(): void {
  if (state.timer) return;
  state.timer = setInterval(() => void runDueBackup(), HOUR_MS);
  state.timer.unref();
  // Soon after starting too, for servers that are restarted often.
  setTimeout(() => void runDueBackup(), 60_000).unref();
}
