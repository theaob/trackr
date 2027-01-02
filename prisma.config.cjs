const { databaseFile } = require("./scripts/database.cjs");

let url;
try {
  url = `file:${databaseFile()}`;
} catch {
  // Generating the client needs no database.
}

/** @type {import("prisma/config").PrismaConfig} */
module.exports = {
  schema: "prisma/schema.prisma",
  migrations: { seed: "tsx prisma/seed.ts" },
  datasource: { url },
};
