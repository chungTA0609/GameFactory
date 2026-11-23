import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const targetDirs = process.argv.slice(2);
if (targetDirs.length === 0) {
  process.stderr.write("ERROR: run-tests.mjs requires at least one test directory argument.\n");
  process.exit(1);
}

function collectTestFiles(dirPath) {
  const files = [];
  for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
    const full = join(dirPath, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectTestFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".test.mjs")) {
      files.push(full);
    }
  }
  return files;
}

const allTestFiles = [];
for (const rawDir of targetDirs) {
  const absDir = resolve(process.cwd(), rawDir);
  if (!existsSync(absDir) || !statSync(absDir).isDirectory()) {
    process.stderr.write(`ERROR: Required test directory missing: "${rawDir}" (${absDir}).\n`);
    process.exit(1);
  }
  const found = collectTestFiles(absDir).sort((a, b) => a.localeCompare(b));
  if (found.length === 0) {
    process.stderr.write(`ERROR: Required test directory contains zero *.test.mjs files: "${rawDir}".\n`);
    process.exit(1);
  }
  allTestFiles.push(...found);
}

const result = spawnSync(process.execPath, ["--test", ...allTestFiles], {
  stdio: "inherit",
  cwd: process.cwd()
});

if (result.error) {
  process.stderr.write(`ERROR: Failed to launch node --test: ${result.error.message}\n`);
  process.exit(1);
}

process.exit(result.status ?? 1);
