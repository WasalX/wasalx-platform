import { execFileSync } from "node:child_process";

const migrationPath = /^(services\/[^/]+\/migrations)\/(\d{4})_[a-z0-9_]+\.sql$/u;
const numberLabel = (number) => String(number).padStart(4, "0");

function gitPaths(args) {
  return execFileSync("git", args, { encoding: "utf8" }).split("\0");
}

function migrationsByDirectory(paths) {
  const directories = new Map();
  for (const path of paths) {
    const match = migrationPath.exec(path);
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
  return migrationsByDirectory(gitPaths(["ls-tree", "-r", "--name-only", "-z", ref, "--", "services"]));
}

function checkNumbers(candidate, main) {
  const errors = [];
  for (const [directory, numbers] of candidate) {
    const existing = main.get(directory) ?? new Map();
    let expected = Math.max(0, ...existing.keys()) + 1;
    for (const number of [...numbers.keys()].sort((left, right) => left - right)) {
      const paths = numbers.get(number);
      const seen = [...(existing.get(number) ?? [])];
      for (const path of paths) {
        for (const other of seen) {
          errors.push(`${path} and ${other} both use migration number ${numberLabel(number)}.`);
        }
        seen.push(path);
      }
      if (number !== expected) {
        errors.push(`${paths[0]} has migration number ${numberLabel(number)}. Expected ${numberLabel(expected)}.`);
      }
      expected = Math.max(expected, number + 1);
    }
  }
  if (errors.length > 0) {
    console.error(errors.join("\n"));
    process.exitCode = 1;
  }
}

const [event, base] = process.argv.slice(2);
if (event === "pull_request" && base) {
  const added = migrationsByDirectory(gitPaths([
    "diff", "--name-only", "-z", "--no-ext-diff", "--no-renames", "--diff-filter=A",
    base, "HEAD", "--", ":(glob)services/*/migrations/*",
  ]));
  if (added.size > 0) {
    // The PR checkout can predate migrations that have since landed on main.
    execFileSync("git", ["fetch", "--no-tags", "--depth=1", "origin", "refs/heads/main"], {
      stdio: "inherit",
      timeout: 15_000,
    });
    checkNumbers(added, migrationsInTree("FETCH_HEAD"));
  }
} else if (event === "merge_group") {
  checkNumbers(migrationsInTree("HEAD"), new Map());
} else {
  throw new Error("Migration number check requires a pull request base or a merge group.");
}
