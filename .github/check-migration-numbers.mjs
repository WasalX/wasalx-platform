import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
const migrationFilenamePattern = /^(?:[0-9]{4}|20[0-9]{12})_[a-z0-9_]+\.sql$/u;
const isMigrationFilename = (name) =>
  typeof name === "string" && migrationFilenamePattern.test(name);
const migrationKind = (name) =>
  !isMigrationFilename(name)
    ? null
    : name.startsWith("20")
      ? "timestamp"
      : "legacy";

const migration = /^(services\/[^/]+\/migrations)\/([^/]+)$/u;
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
  const state = execFileSync("git", ["rev-parse", "--is-shallow-repository"], {
    encoding: "utf8",
  }).trim();
  if (state === "true") return true;
  if (state === "false") return false;
  throw new Error(`Unexpected shallow-repository state: ${state}`);
}

function migrationsByDirectory(paths) {
  const directories = new Map();
  for (const path of paths) {
    const match = migration.exec(path);
    if (!match) continue;
    const [, directory, file] = match;
    if (!isMigrationFilename(file)) {
      if (!directories.has(directory))
        directories.set(directory, {
          legacy: new Map(),
          timestamps: [],
          invalid: [],
        });
      directories.get(directory).invalid.push(path);
      continue;
    }
    const kind = migrationKind(file);
    if (!directories.has(directory))
      directories.set(directory, {
        legacy: new Map(),
        timestamps: [],
        invalid: [],
      });
    const bucket = directories.get(directory);
    if (kind === "timestamp") bucket.timestamps.push(path);
    else {
      const number = Number(file.slice(0, 4));
      if (!bucket.legacy.has(number)) bucket.legacy.set(number, []);
      bucket.legacy.get(number).push(path);
    }
  }
  return directories;
}

function migrationsInTree(ref) {
  const args = ["ls-tree", "-r", "--name-only", "-z", ref, "--", "services"];
  return migrationsByDirectory(gitPaths(args));
}

function checkNumbers(candidate, main) {
  const errors = [];
  for (const [directory, candidateBucket] of candidate) {
    const existing = main.get(directory) ?? {
      legacy: new Map(),
      timestamps: [],
      invalid: [],
    };
    for (const path of candidateBucket.invalid)
      errors.push(`${path} has an invalid migration filename.`);
    for (const path of candidateBucket.timestamps) {
      if (
        existing.timestamps.some(
          (other) => other.split("/").at(-1) === path.split("/").at(-1),
        )
      )
        errors.push(`${path} duplicates an existing timestamp migration.`);
    }
    let expected = Math.max(0, ...existing.legacy.keys()) + 1;
    const sorted = [...candidateBucket.legacy.keys()].sort(
      (left, right) => left - right,
    );
    for (const number of sorted) {
      const label = numberLabel(number);
      const paths = candidateBucket.legacy.get(number);
      const seen = [...(existing.legacy.get(number) ?? [])];
      for (const path of paths) {
        for (const other of seen)
          errors.push(
            `${path} and ${other} both use migration number ${label}.`,
          );
        seen.push(path);
      }
      if (number !== expected)
        errors.push(
          `${paths[0]} has migration number ${label}. Expected ${numberLabel(expected)}.`,
        );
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
  } else {
    throw new Error("Expected a pull request base.");
  }
}

if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1])
) {
  runMigrationNumberCheck(...process.argv.slice(2));
}
