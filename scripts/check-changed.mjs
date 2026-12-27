import { execFileSync, spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  createSelectionPlanner,
  requiresRubyToolchain,
} from "./ci-selection.mjs";

const USAGE = `Usage: node scripts/check-changed.mjs [--base <ref>] [--dry-run] [--json] [--help]

Inspects local changed files against a base git ref using scripts/ci-selection.mjs
and runs (or prints with --dry-run / --json) the selected Tier 1 checks.
`;

export function parseArgs(argv) {
  const options = { base: undefined, dryRun: false, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      options.dryRun = true;
    } else if (arg === "--json") {
      options.json = true;
    } else if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--base") {
      const value = argv[i + 1];
      if (!value || value.startsWith("-")) {
        throw new Error("Missing value for --base");
      }
      options.base = value;
      i += 1;
    } else if (arg.startsWith("--base=")) {
      const value = arg.slice("--base=".length);
      if (!value) throw new Error("Missing value for --base");
      options.base = value;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

function runGit(cwd, ...args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function refExists(cwd, ref) {
  try {
    runGit(cwd, "rev-parse", "--verify", `${ref}^{commit}`);
    return true;
  } catch {
    return false;
  }
}

export function resolveBaseRef(cwd, explicitBase) {
  if (explicitBase) {
    if (!refExists(cwd, explicitBase)) {
      throw new Error(`base ref unavailable (${explicitBase})`);
    }
    return explicitBase;
  }
  if (refExists(cwd, "origin/main")) return "origin/main";
  if (refExists(cwd, "HEAD")) return "HEAD";
  throw new Error("no resolvable base ref (tried origin/main and HEAD)");
}

export function readLocalDiff(cwd, explicitBase) {
  const base = resolveBaseRef(cwd, explicitBase);
  let diffBase = base;
  try {
    diffBase = runGit(cwd, "merge-base", base, "HEAD").trim() || base;
  } catch {
    diffBase = base;
  }
  const diffOutput = runGit(
    cwd,
    "diff",
    "--name-status",
    "--no-ext-diff",
    "--no-renames",
    "-z",
    diffBase,
    "--",
  );
  const changes = [];
  const seen = new Set();
  if (diffOutput.length > 0) {
    const fields = diffOutput.split("\0");
    if (fields.pop() !== "" || fields.length % 2 !== 0) {
      throw new Error("local diff unavailable");
    }
    for (let i = 0; i < fields.length; i += 2) {
      const status = fields[i];
      const file = fields[i + 1];
      changes.push({ status, file });
      seen.add(file);
    }
  }
  const untrackedOutput = runGit(
    cwd,
    "ls-files",
    "--others",
    "--exclude-standard",
    "-z",
  );
  for (const file of untrackedOutput.split("\0")) {
    if (file && !seen.has(file)) {
      changes.push({ status: "A", file });
      seen.add(file);
    }
  }
  const tracked = new Set(
    runGit(cwd, "ls-files", "-z").split("\0").filter(Boolean),
  );
  return { base, changes, tracked };
}

// Null `files` runs the whole unit suite, which needs Ruby and the add-on.
function planUnitTests(selection, changes, planner) {
  if (requiresRubyToolchain(selection, changes))
    return { files: null, reason: "structural, Ruby or non-TypeScript change" };
  const selected = planner?.unitTests?.(changes);
  return selected?.files?.length
    ? selected
    : {
        files: null,
        reason: selected?.reason ?? "no unit test graph",
      };
}

export function buildLocalPlan(
  selection,
  { base = null, changes = [], planner } = {},
) {
  const lanes = Object.keys(selection.lanes ?? {}).filter(
    (lane) => selection.lanes[lane],
  );
  const changedFiles = changes.map((entry) => entry.file);
  let unitTests = null;
  let commands = [];
  if (selection.checks) {
    unitTests = planUnitTests(selection, changes, planner);
    commands = [
      ["pnpm", "run", "lint"],
      // This also builds the services that unit tests import.
      ["pnpm", "run", "typecheck"],
      unitTests.files
        ? [
            "node",
            "--experimental-strip-types",
            "--import",
            "./tests/helpers/operator-input-fixtures.mjs",
            "--test",
            "--test-concurrency=4",
            ...unitTests.files,
          ]
        : ["pnpm", "run", "test:unit"],
    ];
  }
  return {
    base,
    changedFiles,
    full: selection.full,
    checks: selection.checks,
    requiresRuby: unitTests !== null && unitTests.files === null,
    unitReason: unitTests?.reason ?? null,
    lanes,
    reason: selection.reason,
    commands,
  };
}

export function planLocalChecks({
  cwd = process.cwd(),
  base,
  changes,
  tracked,
  planner,
} = {}) {
  if (changes !== undefined) {
    if (changes.length === 0) {
      return buildLocalPlan(
        { full: false, checks: false, lanes: {}, reason: "no changed files" },
        { base: base ?? null, changes },
      );
    }
    const planChanges = planner ?? createSelectionPlanner(tracked, cwd);
    return buildLocalPlan(planChanges(changes), {
      base: base ?? null,
      changes,
      planner: planChanges,
    });
  }
  try {
    const diff = readLocalDiff(cwd, base);
    if (diff.changes.length === 0) {
      return buildLocalPlan(
        { full: false, checks: false, lanes: {}, reason: "no changed files" },
        { base: diff.base, changes: diff.changes },
      );
    }
    const planChanges = planner ?? createSelectionPlanner(diff.tracked, cwd);
    return buildLocalPlan(planChanges(diff.changes), {
      base: diff.base,
      changes: diff.changes,
      planner: planChanges,
    });
  } catch (error) {
    return buildLocalPlan(
      {
        full: true,
        checks: true,
        lanes: {},
        reason: `selection unavailable (${error.code ?? error.message})`,
      },
      { base: base ?? null, changes: [] },
    );
  }
}

export function formatPlanText(plan) {
  const mode = !plan.checks ? "skip" : plan.full ? "full" : "affected";
  const lines = [
    `Base: ${plan.base ?? "(unspecified)"}`,
    `Changed files (${plan.changedFiles.length}): ${plan.changedFiles.length > 0 ? plan.changedFiles.join(", ") : "none"}`,
    `Selection: ${mode} (${plan.reason})`,
    `Affected lanes: ${plan.lanes.length > 0 ? plan.lanes.join(", ") : "none"}`,
  ];
  if (plan.unitReason) {
    lines.push(
      `Unit tests: ${plan.requiresRuby ? "all" : "affected"} (${plan.unitReason})`,
    );
  }
  if (plan.commands.length === 0) {
    lines.push("Checks: none");
  } else {
    lines.push("Checks:");
    for (const command of plan.commands) {
      lines.push(`  - ${command.join(" ")}`);
    }
  }
  return lines.join("\n") + "\n";
}

export function runCheckChanged(
  argv = process.argv.slice(2),
  {
    cwd = process.cwd(),
    stdout = process.stdout,
    stderr = process.stderr,
    execute = spawnSync,
    changes,
    tracked,
    planner,
  } = {},
) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    stderr.write(`${error.message}\n${USAGE}`);
    return 2;
  }
  if (options.help) {
    stdout.write(USAGE);
    return 0;
  }
  const plan = planLocalChecks({
    cwd,
    base: options.base,
    changes,
    tracked,
    planner,
  });
  if (options.json) {
    stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
    return 0;
  }
  stdout.write(formatPlanText(plan));
  if (options.dryRun || plan.commands.length === 0) {
    return 0;
  }
  for (const [command, ...args] of plan.commands) {
    const result = execute(command, args, {
      cwd,
      stdio: "inherit",
      windowsHide: true,
      shell: process.platform === "win32",
    });
    if (result.error) {
      stderr.write(`${command} failed: ${result.error.message}\n`);
      return 1;
    }
    if (result.status !== 0) {
      return result.status ?? 1;
    }
  }
  return 0;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  process.exitCode = runCheckChanged();
}
