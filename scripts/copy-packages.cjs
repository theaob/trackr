#!/usr/bin/env node
/**
 * Copy packages, and everything they depend on, out of node_modules:
 *
 *   node scripts/copy-packages.cjs <folder> <package>...
 *
 * For the Docker image. Next copies what the app itself uses; this is for what
 * runs beside it, such as the Prisma command line that updates the database
 * when the container starts.
 */
const fs = require("fs");
const path = require("path");

const root = path.resolve("node_modules");
const [target, ...wanted] = process.argv.slice(2);
if (!target || wanted.length === 0) throw new Error("Say where to copy to, and which packages.");

/** Where Node would find a package asked for from a folder, or null. */
function find(name, from) {
  for (let dir = from; ; dir = path.dirname(dir)) {
    const found = path.join(dir, "node_modules", name);
    if (fs.existsSync(path.join(found, "package.json"))) return found;
    if (dir === path.dirname(dir)) return null;
  }
}

const seen = new Set();
function visit(name, from, optional) {
  const dir = find(name, from);
  if (!dir) {
    if (optional) return;
    throw new Error(`${name} isn't installed, and ${from} needs it.`);
  }
  if (seen.has(dir)) return;
  seen.add(dir);
  const { dependencies = {}, optionalDependencies = {} } = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
  for (const dep of Object.keys(dependencies)) visit(dep, dir, dep in optionalDependencies);
  for (const dep of Object.keys(optionalDependencies)) visit(dep, dir, true);
}
for (const name of wanted) visit(name, path.dirname(root), false);

for (const dir of seen) fs.cpSync(dir, path.join(target, path.relative(root, dir)), { recursive: true });
console.log(`Copied ${seen.size} packages to ${target}.`);
