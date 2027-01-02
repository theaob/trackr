/**
 * How Tamam opens its database. Shared by the app, the Prisma command line
 * (prisma.config.cjs) and the scripts, so they can't disagree.
 *
 * Plain CommonJS with no build step, so it also runs in the production image.
 */
const path = require("path");
const { PrismaBetterSqlite3 } = require("@prisma/adapter-better-sqlite3");

/** The database's file, from DATABASE_URL. A relative path is relative to the prisma folder, as it always has been. */
function databaseFile() {
  if (!process.env.DATABASE_URL) {
    try {
      // Next reads .env by itself. Nothing else does.
      process.loadEnvFile();
    } catch {
      // There isn't one.
    }
  }
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL isn't set. It says where the database is, such as file:/app/data/dev.db.");
  return path.resolve(/*turbopackIgnore: true*/ process.cwd(), "prisma", url.replace(/^file:/, "").split("?")[0]);
}

/** What PrismaClient connects through. */
function sqliteAdapter() {
  return new PrismaBetterSqlite3(
    // Without the file, say so. SQLite would otherwise make an empty one.
    { url: databaseFile(), fileMustExist: true },
    // Dates have always been stored as milliseconds. The adapter's own default is
    // text, which SQLite would sort and compare wrongly against those.
    { timestampFormat: "unixepoch-ms" }
  );
}

module.exports = { databaseFile, sqliteAdapter };
