import "../tests/helpers/operator-input-fixtures.mjs";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import assert from "node:assert/strict";
import { validateUnitAddonInputs } from "./fetch-zammad-addon.mjs";
import { ciRuntime } from "./release/ci-browser-runtime.mjs";
import { discoverUnitTests } from "./unit-test-discovery.mjs";

export function unitRubyPrerequisite(execute = spawnSync, env = process.env) {
  const binding = env.WASALX_RUBY_BIN;
  const args = binding
    ? [
        "-rminitest",
        "-rrbconfig",
        "-e",
        "puts RUBY_VERSION; print RbConfig.ruby",
      ]
    : ["-rminitest", "-e", "print RUBY_VERSION"];
  const result = execute("ruby", args, { encoding: "utf8", windowsHide: true });
  if (result.error || result.signal || result.status !== 0) {
    throw new Error(
      `Unit prerequisite requires Ruby with minitest on PATH: ${result.error?.code ?? result.signal ?? result.stderr?.trim() ?? result.status}`,
      { cause: result.error },
    );
  }
  const [version, executable, ...extra] = result.stdout.split(/\r?\n/u);
  assert.match(version, /^\d+\.\d+\.\d+$/, "Ruby version readback is invalid");
  assert.equal(extra.length, 0, "Ruby prerequisite readback has extra fields");
  if (binding)
    assert.equal(executable, binding, "Unit Ruby differs from WASALX_RUBY_BIN");
  else assert.equal(executable, undefined, "Ruby version readback is invalid");
  return binding ? `${version} (${executable})` : version;
}

export function unitConcurrency(env = process.env) {
  if (ciRuntime(env) === "native") return 4;
  assert.equal(env.GITHUB_JOB, "repository");
  assert.match(
    env.CI_UNIT_WORKERS_CLOUD ?? "",
    /^[1-9][0-9]*$/u,
    "managed unit workers require the existing platform hint",
  );
  const workers = Number(env.CI_UNIT_WORKERS_CLOUD);
  assert(
    Number.isSafeInteger(workers),
    "managed worker hint must be a safe integer",
  );
  return Math.min(4, workers);
}



export const unitFiles = discoverUnitTests();

export const { unitAllowlist } = JSON.parse(
  readFileSync(new URL("./hosted-ci-config.json", import.meta.url)),
);
const unitRubyOrAddonInput =
  /["'\x60]ruby["'\x60]\s*,\s*(?:\[|["'\x60]-)|\bruby\s+-|\.zammad-addon|zammad-package|build\/zammad|["'\x60][\w./-]+\.rb["'\x60]/u;

export function unitFilesNeedRubyOrAddon(files, cwd = process.cwd()) {
  return files.some((file) => {
    try {
      return unitRubyOrAddonInput.test(readFileSync(join(cwd, file), "utf8"));
    } catch {
      return true;
    }
  });
}
const localUnitFiles = [
  ...unitFiles,
  ...Object.keys(unitAllowlist).filter(
    (file) => unitAllowlist[file].runner === "test:unit",
  ),
];

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    if (unitFilesNeedRubyOrAddon(localUnitFiles)) {
      validateUnitAddonInputs();
      console.log(
        `Unit Ruby prerequisite: ${unitRubyPrerequisite()} (minitest available)`,
      );
    }
    // Bound file workers on the shared runner; suites also spawn Ruby/Python children.
    const result = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "--test",
        `--test-concurrency=${unitConcurrency()}`,
        "--test-reporter=spec",
        `--test-reporter=${new URL("./hosted-ci-timing-reporter.mjs", import.meta.url).href}`,
        "--test-reporter-destination=stdout",
        "--test-reporter-destination=stdout",
        ...localUnitFiles,
      ],
      { stdio: "inherit" },
    );
    if (result.error) console.error(result.error.message);
    process.exitCode = result.status ?? 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
