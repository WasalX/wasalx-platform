import "../tests/helpers/operator-input-fixtures.mjs";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { matchesGlob, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { unitFiles } from "./test-unit.mjs";
import { validateUnitAddonInputs } from "./fetch-zammad-addon.mjs";

const config = JSON.parse(
  readFileSync(new URL("./hosted-ci-config.json", import.meta.url)),
);
const unitWorkers = 4;
const timingProfileFile = "hosted-ci-timings.json";
const timings = validateTimings(
  JSON.parse(readFileSync(new URL(timingProfileFile, import.meta.url))),
);
// Each unit test fails at twice the slowest measured unit file, before the
// six-minute unit job limit, so a hang names the responsible test.
export const unitTestTimeoutMs = unitTestTimeout(timings);

function assertPlainObject(value, field) {
  assert(
    value !== null && typeof value === "object" && !Array.isArray(value),
    `${field} must be a plain object`,
  );
  const prototype = Object.getPrototypeOf(value);
  assert(
    prototype === Object.prototype || prototype === null,
    `${field} must be a plain object`,
  );
}

function assertPositiveSafeInteger(value, field) {
  assert(
    Number.isSafeInteger(value) && value > 0,
    `${field} must be a positive safe integer`,
  );
}

function validateDurations(durations, field) {
  assertPlainObject(durations, field);
  for (const file of Reflect.ownKeys(durations)) {
    const row = `${field}[${JSON.stringify(String(file))}]`;
    assert(
      typeof file === "string" && file.trim().length > 0,
      `${row} requires a non-empty string key`,
    );
    assertPositiveSafeInteger(
      Object.getOwnPropertyDescriptor(durations, file).value,
      row,
    );
  }
}

function setupWeight(firstShardSetupMs, field) {
  assertPositiveSafeInteger(unitWorkers, "unitWorkers");
  assert(
    Number.isSafeInteger(firstShardSetupMs) && firstShardSetupMs >= 0,
    `${field} must be a non-negative safe integer`,
  );
  const weight = firstShardSetupMs * unitWorkers;
  assert(
    Number.isSafeInteger(weight),
    `${field} times unitWorkers must be a safe integer`,
  );
  return weight;
}

export function validateTimings(profile) {
  assertPlainObject(profile, timingProfileFile);
  const fields = [
    "source",
    "defaultMs",
    "firstShardSetupMs",
    "filesMs",
    "maxSkew",
  ];
  for (const field of Reflect.ownKeys(profile)) {
    assert(
      fields.includes(field),
      `${timingProfileFile} has unknown field ${String(field)}`,
    );
  }
  for (const field of fields) {
    assert(
      Object.hasOwn(profile, field),
      `${timingProfileFile} is missing ${field}`,
    );
  }
  assert(
    typeof profile.source === "string" && profile.source.trim().length > 0,
    `${timingProfileFile}.source must be a non-empty string`,
  );
  assertPositiveSafeInteger(
    profile.defaultMs,
    `${timingProfileFile}.defaultMs`,
  );
  setupWeight(
    profile.firstShardSetupMs,
    `${timingProfileFile}.firstShardSetupMs`,
  );
  validateDurations(profile.filesMs, `${timingProfileFile}.filesMs`);
  assert.equal(profile.maxSkew, 1.5, "Invalid maximum shard skew");
  return profile;
}

export function unitTestTimeout(profile) {
  const slowest = Math.max(
    profile.defaultMs,
    ...Object.values(profile.filesMs),
  );
  return Math.ceil((slowest * 2) / 1000) * 1000;
}

export function checkShardBalance(loads) {
  const sum = loads.reduce((a, b) => a + b, 0n);
  const slowest = loads.reduce((a, b) => (a > b ? a : b), 0n);
  assert(
    sum > 0n &&
      slowest * BigInt(loads.length) * 2n <= sum * BigInt(2 * timings.maxSkew),
    "Rebalance unit plan: shard skew exceeds the maximum",
  );
}

export function shardFiles(
  files,
  shard,
  total,
  durations = timings.filesMs,
  firstShardSetupMs = total === 2 ? timings.firstShardSetupMs : 0,
) {
  assert(Number.isSafeInteger(total) && total > 0, "Invalid shard count");
  assert(
    Number.isSafeInteger(shard) && shard >= 1 && shard <= total,
    "Invalid shard",
  );
  assert(Array.isArray(files), "files must be an array");
  const uniqueFiles = new Set();
  for (const [index, file] of files.entries()) {
    assert(
      typeof file === "string" && file.trim().length > 0,
      `files[${index}] must be a non-empty string`,
    );
    uniqueFiles.add(file);
  }
  const { defaultMs } = timings;
  assertPositiveSafeInteger(defaultMs, "defaultMs");
  const firstShardWeight = setupWeight(firstShardSetupMs, "firstShardSetupMs");
  validateDurations(durations, "durations");
  const weight = (file) =>
    Object.hasOwn(durations, file) ? durations[file] : defaultMs;
  // The first job's serial checks finish before any of its workers can start.
  // Each positive weight can fill at most one more shard. Keep load sums exact.
  const shards = Array.from(
    { length: Math.min(total, uniqueFiles.size + 1) },
    (_, index) => ({
      files: [],
      duration: index === 0 ? BigInt(firstShardWeight) : 0n,
    }),
  );
  for (const file of [...uniqueFiles].sort(
    (a, b) => weight(b) - weight(a) || a.localeCompare(b, "en"),
  )) {
    const next = shards.reduce((lightest, candidate) =>
      candidate.duration < lightest.duration ? candidate : lightest,
    );
    next.files.push(file);
    next.duration += BigInt(weight(file));
  }
  if (
    total === 2 &&
    uniqueFiles.size === unitFiles.length &&
    unitFiles.every((file) => uniqueFiles.has(file))
  )
    checkShardBalance(shards.map((row) => row.duration));
  return shards[shard - 1]?.files ?? [];
}

export function isTestFile(file) {
  return (
    file.startsWith("tests/") &&
    !file.startsWith("tests/zammad-sidebar-component/") &&
    /\.test\.(?:mjs|cjs|js|ts|mts|cts|tsx)$/u.test(file)
  );
}

export function inventory(tracked) {
  return [...new Set([...unitFiles, ...tracked.filter(isTestFile)])].sort();
}

export function collectionFiles(tracked) {
  // Unit shards already prove their imports; collect the additional hosted scope.
  return inventory(tracked).filter(
    (file) =>
      !unitFiles.includes(file) &&
      !config.excludedPatterns.some((pattern) => matchesGlob(file, pattern)),
  );
}

export async function collectFile(file, timeout = 45_000) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  try {
    await promisify(execFile)(
      process.execPath,
      [
        "--experimental-strip-types",
        "--import",
        "./tests/helpers/operator-input-fixtures.mjs",
        "--test",
        "--test-reporter=tap",
        "--experimental-test-isolation=none",
        "--test-name-pattern=(?!)",
        file,
      ],
      {
        env,
        timeout,
        killSignal: "SIGKILL",
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
      },
    );
    return { file, failed: false };
  } catch (error) {
    return {
      file,
      failed: true,
      diagnostic: error.killed
        ? "Collection import timed out"
        : (error.stderr || error.stdout || error.message).slice(-8000),
    };
  }
}

async function main() {
  const [mode, shard, total] = process.argv.slice(2);
  assert(["unit", "collection"].includes(mode), "Expected unit or collection");
  if (mode === "unit") validateUnitAddonInputs();
  const tracked = execFileSync("git", ["ls-files", "-z", "tests"], {
    encoding: "utf8",
  })
    .split("\0")
    .filter(Boolean);
  const files =
    mode === "collection" ? collectionFiles(tracked) : inventory(tracked);
  assert(
    files.every((file) => file.startsWith("tests/") && !file.includes("..")),
  );
  if (mode === "unit") {
    const { files: candidates, reason } =
      process.env.GITHUB_EVENT_NAME === "pull_request" &&
      process.env.CI_FULL_SUITE !== "true"
        ? (await import("./affected-unit-tests.mjs")).selectUnitFiles(unitFiles)
        : { files: unitFiles, reason: "full suite for this event" };
    assert(candidates.length > 0, "Empty unit selection");
    const selected = shardFiles(candidates, Number(shard), Number(total));
    const summary = `Unit shard ${shard}/${total}: ${selected.length} files (${candidates.length} of ${unitFiles.length} selected, ${reason})`;
    console.log(summary);
    if (process.env.GITHUB_STEP_SUMMARY)
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary + "\n");
    if (process.env.NATIVE_UNIT === "1") {
      assert.equal(process.argv.length, 5, "Unexpected unit runner arguments");
      writeFileSync(
        resolve(process.env.RUNNER_TEMP, "assigned.json"),
        JSON.stringify({ candidates, selected }),
      );
      if (!selected.length) {
        const { writeSuite } =
          await import("../.github/ci-evidence/native.mjs");
        writeSuite("unit-files", candidates, [], []);
      }
    }
    if (!selected.length) return;
    const timingReporter = new URL(
      "./hosted-ci-timing-reporter.mjs",
      import.meta.url,
    ).href;
    const reporters = [
      "--test-reporter=spec",
      `--test-reporter=${timingReporter}`,
      "--test-reporter-destination=stdout",
      "--test-reporter-destination=stdout",
    ];
    if (process.env.NATIVE_UNIT === "1") {
      reporters.push(
        `--test-reporter=${new URL("../.github/ci-evidence/unit.mjs", import.meta.url).href}`,
        "--test-reporter-destination=stdout",
      );
    }
    const coverageDir = process.env.WASALX_UNIT_COVERAGE_DIR;
    if (coverageDir) mkdirSync(coverageDir, { recursive: true });
    const coverage = coverageDir
      ? [
          "--experimental-test-coverage",
          "--test-coverage-include=app/**",
          "--test-coverage-include=services/**",
          "--test-coverage-exclude=services/*/dist/packages/**",
          "--test-reporter=lcov",
          `--test-reporter-destination=${resolve(coverageDir, "lcov.info")}`,
          "--test-reporter=./scripts/unit-coverage-reporter.mjs",
          `--test-reporter-destination=${resolve(coverageDir, "unit-coverage.md")}`,
        ]
      : [];
    if (coverageDir && !reporters.length) {
      reporters.push(
        "--test-reporter=spec",
        "--test-reporter-destination=stdout",
      );
    }
    // Only this invocation owns the shard's evidence. Tests can launch nested runners.
    const env = { ...process.env };
    delete env.NATIVE_UNIT;
    delete env.NATIVE_LEG;
    delete env.NATIVE_UNIT_GUARD;
    // Each test file process loads the isolation guard, which records the
    // file's full wall time and drops this variable before any test runs.
    const guard = [];
    if (process.env.NATIVE_UNIT === "1") {
      env.NATIVE_UNIT_GUARD = resolve(
        process.env.RUNNER_TEMP,
        "walltime.jsonl",
      );
      guard.push(
        "--import",
        new URL("../.github/ci-evidence/guard.mjs", import.meta.url).href,
      );
    }
    const result = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "--import",
        "./tests/helpers/operator-input-fixtures.mjs",
        ...guard,
        "--test",
        `--test-concurrency=${unitWorkers}`,
        `--test-timeout=${unitTestTimeoutMs}`,
        ...reporters,
        ...coverage,
        ...selected,
      ],
      {
        env,
        stdio: "inherit",
        windowsHide: true,
      },
    );
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
    return;
  }
  // Import modules while skipping test bodies, matching the existing collection method.
  // The test runner's test timeout does not bound a hanging module import.
  if (files.length === 0) console.log("no additional files to collect");
  const failures = [];
  for (let offset = 0; offset < files.length; offset += 4) {
    const results = await Promise.all(
      files.slice(offset, offset + 4).map((file) => collectFile(file)),
    );
    for (const result of results) {
      console.log(
        `${result.failed ? "COLLECTION FAILURE" : "COLLECTED"}: ${result.file}`,
      );
      if (result.failed) {
        failures.push(result.file);
        console.error(result.diagnostic);
      }
    }
  }
  const lines = [
    "Collection results (unit imports are checked by the unit shards)",
    `Additional files: ${files.length}; errors: ${failures.length}`,
    ...failures.map((file) => `UNEXPECTED FAILURE: ${file}`),
  ];
  console.log(lines.join("\n"));
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join("  \n") + "\n");
  process.exitCode = failures.length ? 1 : 0;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
)
  await main();
