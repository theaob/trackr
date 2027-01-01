#!/usr/bin/env node
/**
 * Put a backup back: its database, attachments and profile pictures replace
 * the current ones, which are moved aside, not deleted.
 *
 * Stop Tamam first. A running server would keep writing to the old database.
 *
 *   npm run restore-backup -- --list
 *   npm run restore-backup -- tamam-20270101-093000-auto.tar.gz
 *   npm run restore-backup -- /somewhere/else/tamam-20270101-093000-manual.tar.gz
 *
 * With Docker Compose:
 *
 *   docker compose stop
 *   docker compose run --rm --entrypoint node tamam scripts/restore-backup.cjs <name>
 *   docker compose start
 *
 * Plain CommonJS with no dependencies, so it also runs in the production
 * image. Unpacking uses the system's tar.
 */
const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");

try {
  // Outside Docker, DATABASE_URL usually lives in .env.
  process.loadEnvFile?.();
} catch {
  // There isn't one.
}

const dataDir = path.resolve(process.env.TAMAM_DATA_DIR || "data");
const backupDir = path.join(dataDir, "backups");

/** Where the database lives. Prisma takes a relative path as relative to the schema. */
function databaseFile() {
  const url = process.env.DATABASE_URL;
  if (!url) return path.join(dataDir, "dev.db");
  const file = url.replace(/^file:/, "").split("?")[0];
  return path.resolve("prisma", file);
}

/** What a backup may contain. Anything else, such as a path leading out of the folder, is refused. */
const EXPECTED = /^(backup\.json|dev\.db|attachments\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+|avatars\/[A-Za-z0-9_-]+\.[a-z]+)$/;

function move(from, to) {
  try {
    fs.renameSync(from, to);
  } catch (error) {
    // Two different disks.
    if (error.code !== "EXDEV") throw error;
    fs.cpSync(from, to, { recursive: true });
    fs.rmSync(from, { recursive: true });
  }
}

function list() {
  const names = fs.existsSync(backupDir) ? fs.readdirSync(backupDir).filter((n) => /^tamam-.*\.tar\.gz$/.test(n)) : [];
  if (names.length === 0) console.log(`No backups in ${backupDir}.`);
  for (const name of names.sort().reverse()) {
    console.log(`${name}  ${(fs.statSync(path.join(backupDir, name)).size / 1e6).toFixed(1)} MB`);
  }
}

function restore(given) {
  const inBackups = path.join(backupDir, path.basename(given));
  const archive = fs.existsSync(given) ? path.resolve(given) : inBackups;
  if (!fs.existsSync(archive)) throw new Error(`No backup at ${given}, nor in ${backupDir}.`);

  const entries = execFileSync("tar", ["-tzf", archive], { encoding: "utf8", maxBuffer: 1 << 30 }).split("\n").filter(Boolean);
  const unexpected = entries.find((entry) => !EXPECTED.test(entry));
  if (unexpected) throw new Error(`This isn't a Tamam backup: it contains "${unexpected}".`);
  if (!entries.includes("dev.db")) throw new Error("This isn't a Tamam backup: it has no database.");

  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
  const unpacked = path.join(dataDir, `.restoring-${stamp}`);
  const aside = path.join(dataDir, `before-restore-${stamp}`);
  const database = databaseFile();
  try {
    // Unpacked in full before anything current is touched.
    fs.mkdirSync(unpacked, { recursive: true, mode: 0o700 });
    execFileSync("tar", ["-xzf", archive, "-C", unpacked, "--no-same-owner"]);
    const info = JSON.parse(fs.readFileSync(path.join(unpacked, "backup.json"), "utf8"));

    fs.mkdirSync(aside, { recursive: true, mode: 0o700 });
    const current = [
      ...["", "-journal", "-wal", "-shm"].map((suffix) => [database + suffix, `dev.db${suffix}`]),
      [path.join(dataDir, "attachments"), "attachments"],
      [path.join(dataDir, "avatars"), "avatars"],
    ];
    for (const [from, name] of current) if (fs.existsSync(from)) move(from, path.join(aside, name));

    fs.mkdirSync(path.dirname(database), { recursive: true });
    move(path.join(unpacked, "dev.db"), database);
    for (const name of ["attachments", "avatars"]) {
      if (fs.existsSync(path.join(unpacked, name))) move(path.join(unpacked, name), path.join(dataDir, name));
    }
    console.log(`Restored the backup from ${info.createdAt}, made by version ${info.version}.`);
    console.log(`What was there before is in ${aside}. Delete it once you're happy with the result.`);
    console.log("Start Tamam again to finish: starting also brings an older database up to date.");
  } finally {
    fs.rmSync(unpacked, { recursive: true, force: true });
  }
}

const args = process.argv.slice(2).filter((a) => a !== "--");
try {
  if (args[0] === "--list" || args[0] === "-l") list();
  else if (args.length !== 1 || args[0].startsWith("-")) {
    console.log("Stop Tamam first, then:\n  npm run restore-backup -- --list\n  npm run restore-backup -- <name or path>");
  } else restore(args[0]);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
