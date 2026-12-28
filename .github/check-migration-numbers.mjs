import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

const migration = /^(services\/[^/]+\/migrations)\/(\d{4})_[a-z0-9_]+\.sql$/u;
const numberLabel = (number) => String(number).padStart(4, "0");

function gitPaths(args) {
  return execFileSync("git", args, { encoding: "utf8" }).split("\0");
}

export function migrationFetchArguments(isShallow) {
  if (typeof isShallow !== "boolean") {
    throw new TypeError("Expected a boolean shallow-repository state.");
  }
  return [
    "fetch",
    "--no-tags",
    ...(isShallow ? ["--depth=1"] : []),
    "--refmap=",
    "origin",
    "refs/heads/main",
  ];
}

function repositoryIsShallow() {
  const state = execFileSync(
    "git",
    ["rev-parse", "--is-shallow-repository"],
    { encoding: "utf8" },
  ).trim();
  if (state === "true") return true;
  if (state === "false") return false;
  throw new Error(`Unexpected shallow-repository state: ${state}`);
}

function migrationsByDirectory(paths) {
  const directories = new Map();
  for (const path of paths) {
    const match = migration.exec(path);
    if (!match) continue;
    const [, directory, prefix] = match;
    const number = Number(prefix);
    if (!directories.has(directory)) directories.set(directory, new Map());
    const numbers = directories.get(directory);
    if (!numbers.has(number)) numbers.set(number, []);
    numbers.get(number).push(path);
  }
  return directories;
}

function migrationsInTree(ref) {
  const args = ["ls-tree", "-r", "--name-only", "-z", ref, "--", "services"];
  return migrationsByDirectory(gitPaths(args));
}

function checkNumbers(candidate, main) {
  const errors = [];
  for (const [directory, numbers] of candidate) {
    const existing = main.get(directory) ?? new Map();
    let expected = Math.max(0, ...existing.keys()) + 1;
    const sorted = [...numbers.keys()].sort((left, right) => left - right);
    for (const number of sorted) {
      const label = numberLabel(number);
      const paths = numbers.get(number);
      const seen = [...(existing.get(number) ?? [])];
      for (const path of paths) {
        for (const other of seen) {
          errors.push(
            `${path} and ${other} both use migration number ${label}.`,
          );
        }
        seen.push(path);
      }
      if (number !== expected) {
        const next = numberLabel(expected);
        errors.push(
          `${paths[0]} has migration number ${label}. Expected ${next}.`,
        );
      }
      expected = Math.max(expected, number + 1);
    }
  }
  if (errors.length > 0) {
    console.error(errors.join("\n"));
    process.exitCode = 1;
  }
}

export function runMigrationNumberCheck(event, base) {
  if (event === "pull_request" && base) {
    const args = [
      "diff",
      "--name-only",
      "-z",
      "--no-ext-diff",
      "--no-renames",
      "--diff-filter=A",
      base,
      "HEAD",
      "--",
      ":(glob)services/*/migrations/*",
    ];
    const added = migrationsByDirectory(gitPaths(args));
    if (added.size > 0) {
      // The PR checkout can predate migrations that have since landed on main.
      const fetchArgs = migrationFetchArguments(repositoryIsShallow());
      execFileSync("git", fetchArgs, {
        stdio: "inherit",
        timeout: 15_000,
      });
      checkNumbers(added, migrationsInTree("FETCH_HEAD"));
    }
  } else if (event === "merge_group") {
    checkNumbers(migrationsInTree("HEAD"), new Map());
  } else {
    throw new Error("Expected a pull request base or a merge group.");
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  runMigrationNumberCheck(...process.argv.slice(2));
}
