import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { listedBrowserCases } from "../scripts/release/browser-shards.mjs";
import { boundedCommand } from "./support/bounded-command.mjs";
import { identityCapturePaths, identityCaptureProducers } from "./e2e/identity-captures.mjs";

const identitySpec = fileURLToPath(
  new URL("./e2e/keycloak-signin.spec.ts", import.meta.url),
);
const cli = fileURLToPath(
  new URL("../node_modules/@playwright/test/cli.js", import.meta.url),
);
const identityConfig = fileURLToPath(
  new URL("../playwright.identity.config.ts", import.meta.url),
);

async function runPlaywright(cwd, config, args, env) {
  return boundedCommand(
    process.execPath,
    [
      cli,
      "test",
      "--config",
      config,
      "--output",
      join(cwd, "results"),
      "--reporter=json",
      ...args,
    ],
    {
      cwd,
      env: {
        ...process.env,
        PLAYWRIGHT_JSON_OUTPUT_NAME: undefined,
        PLAYWRIGHT_JSON_OUTPUT_FILE: undefined,
        // Discovery, execution and workers share bytecode only for this test.
        NODE_COMPILE_CACHE: join(cwd, "node-compile-cache"),
        ...env,
      },
    },
  );
}

function specsIn(suite) {
  return [...suite.specs, ...(suite.suites ?? []).flatMap(specsIn)];
}

function assertSetupFailures(result, checks) {
  assert.equal(result.code, 1, result.output);
  const { config, errors, stats, suites } = JSON.parse(result.stdout);
  assert.deepEqual(errors, []);
  assert.equal(stats.unexpected, checks.length, result.output);
  assert.equal(stats.skipped, 0, result.output);
  assert.equal(config.projects.length, checks.length);

  const executions = suites
    .flatMap(specsIn)
    .flatMap((spec) => spec.tests.map((execution) => ({ spec, execution })));
  assert.equal(executions.length, checks.length, result.output);
  const workers = new Set();
  for (const [index, [title, inputs, diagnostic]] of checks.entries()) {
    const project = config.projects[index];
    assert.equal(project.name, String(index));
    assert.equal(project.retries, 0);
    assert.deepEqual(project.metadata.inputs, inputs);
    const matches = executions.filter(
      ({ execution }) => execution.projectName === project.name,
    );
    assert.equal(matches.length, 1, title);
    const [{ spec, execution }] = matches;
    assert.equal(resolve(config.rootDir, spec.file), identitySpec);
    assert.equal(spec.title, title);
    assert.equal(execution.expectedStatus, "passed");
    assert.equal(execution.status, "unexpected");
    assert.equal(execution.results.length, 1);
    const [attempt] = execution.results;
    assert.equal(attempt.retry, 0);
    assert.equal(attempt.status, "failed");
    assert.equal(attempt.error.message, `Error: ${diagnostic}`);
    assert(Number.isInteger(attempt.workerIndex) && attempt.workerIndex >= 0);
    workers.add(attempt.workerIndex);
  }
  assert.equal(workers.size, checks.length);
}

async function runFailures(cwd, checks, env) {
  const projects = checks.map(([title, inputs], index) => ({
    name: String(index),
    metadata: { inputs },
    title,
  }));
  // Register the input hook first. Each project has a separate worker and
  // runs the real spec's prerequisite hooks before any browser fixture.
  const entry = "prerequisites.spec.cjs";
  const config = join(cwd, "playwright.config.cjs");
  const playwright = createRequire(import.meta.url).resolve("@playwright/test");
  await writeFile(
    join(cwd, entry),
    `
    const { test } = require(${JSON.stringify(playwright)});
    test.beforeAll(async ({}, info) => {
      Object.assign(process.env, info.project.metadata.inputs);
    });
    require(${JSON.stringify(identitySpec)});
  `,
  );
  await writeFile(
    config,
    `
    const identity = require(${JSON.stringify(identityConfig)}).default;
    const projects = ${JSON.stringify(projects)};
    module.exports = {
      ...identity, testDir: __dirname, testMatch: "${entry}", workers: 4,
      projects: projects.map(({ title, ...project }) => ({ ...project, grep: new RegExp(title) })),
    };
  `,
  );
  return runPlaywright(cwd, config, [], env);
}

test("identity fixture setup fails during execution while Playwright can list cases without fixtures", async (t) => {
  assert.doesNotMatch(
    await readFile(identitySpec, "utf8"),
    /\btest\s*\.\s*skip\s*\(/u,
    identitySpec,
  );

  const cwd = await mkdtemp(
    join(tmpdir(), "playwright-identity-prerequisites-"),
  );
  t.after(() => rm(cwd, { recursive: true, force: true }));

  const identityEnv = {
    WASALX_AUTH_TEST_ORIGIN: "",
    WASALX_AUTH_TEST_FIXTURES: "",
    WASALX_AUTH_TEST_RECOVERY_MAIL: "",
  };
  const identityFixtures = join(cwd, "identity-fixtures.json");
  await writeFile(identityFixtures, "{}");
  const loopbackIdentity = {
    ...identityEnv,
    WASALX_AUTH_TEST_ORIGIN: "http://127.0.0.1:5191",
  };
  const recoveryEnv = {
    ...loopbackIdentity,
    WASALX_AUTH_TEST_FIXTURES: identityFixtures,
  };
  const discovery = await runPlaywright(
    cwd,
    identityConfig,
    ["--list"],
    identityEnv,
  );
  assert.equal(discovery.code, 0, discovery.output);
  const report = JSON.parse(discovery.stdout);
  const { errors, suites } = report;
  assert.deepEqual(errors, []);
  assert(
    suites.some(
      (suite) =>
        suite.file === "keycloak-signin.spec.ts" && suite.specs.length > 0,
    ),
  );
  const cases = listedBrowserCases(report, { locale: "all", role: "identity" });
  for (const locale of ["en", "ar"]) {
    const producers = identityCaptureProducers(locale);
    assert.deepEqual(
      producers.filter((producer) => !cases.some((test) =>
        test.file === producer.file && test.project === producer.project && test.title === producer.title,
      )),
      [],
      `Captures without active Playwright producers for ${locale} / keycloak-identity`,
    );
    const paths = identityCapturePaths(locale);
    assert.equal(paths.length, 16);
    assert.equal(new Set(paths).size, paths.length);
  }

  const identityCase =
    "native sign-in remains usable without appearance JavaScript";
  const checks = [
    [
      identityCase,
      identityEnv,
      "Missing E2E prerequisite: WASALX_AUTH_TEST_ORIGIN.",
    ],
    [
      identityCase,
      {
        ...identityEnv,
        WASALX_AUTH_TEST_ORIGIN: "https://identity.example.test",
      },
      "Invalid E2E prerequisite: WASALX_AUTH_TEST_ORIGIN must be a loopback HTTP(S) origin.",
    ],
    [
      identityCase,
      { ...identityEnv, WASALX_AUTH_TEST_ORIGIN: "invalid-url" },
      "Invalid E2E prerequisite: WASALX_AUTH_TEST_ORIGIN must be a loopback HTTP(S) origin.",
    ],
    [
      identityCase,
      loopbackIdentity,
      "Missing E2E prerequisite: WASALX_AUTH_TEST_FIXTURES.",
    ],
    [
      "native password recovery delivers one reset link and signs in with the new password",
      recoveryEnv,
      "Missing E2E prerequisite: WASALX_AUTH_TEST_RECOVERY_MAIL.",
    ],
    [
      identityCase,
      {
        ...loopbackIdentity,
        WASALX_AUTH_TEST_FIXTURES: join(cwd, "missing-identity-fixtures.json"),
      },
      "Invalid E2E prerequisite: WASALX_AUTH_TEST_FIXTURES must be a readable file.",
    ],
    [
      "Arabic password reset delivers one link and accepts the new password",
      {
        ...recoveryEnv,
        WASALX_AUTH_TEST_RECOVERY_MAIL: join(cwd, "missing-journal.jsonl"),
      },
      "Invalid E2E prerequisite: WASALX_AUTH_TEST_RECOVERY_MAIL must be a readable file.",
    ],
  ];

  const discovered = suites.flatMap(specsIn);
  for (const [title] of checks) {
    assert.equal(
      discovered.filter(
        (spec) =>
          spec.title === title && spec.file === "keycloak-signin.spec.ts",
      ).length,
      1,
      title,
    );
  }
  const result = await runFailures(cwd, checks, identityEnv);
  assertSetupFailures(result, checks);
});

test("identity capture manifest stages all 32 real relative files", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "identity-capture-archive-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const paths = ["en", "ar"].flatMap(identityCapturePaths);
  await mkdir(join(cwd, "output/playwright/journey-captures"), { recursive: true });
  for (const path of paths) await writeFile(join(cwd, path), "synthetic capture");
  await writeFile(join(cwd, "identity-captures.txt"), paths.join("\n") + "\n");
  const output = join(cwd, "github-output");
  const script = fileURLToPath(new URL("../scripts/ci-browser-evidence.py", import.meta.url));
  const stdout = execFileSync(process.platform === "win32" ? "python" : "python3",
    ["-I", "-B", script, "stage", "identity-captures.txt", "--require"], {
      cwd,
      env: { ...process.env, CAPTURE_NAME: "keycloak-identity-captures", GITHUB_OUTPUT: output, RUNNER_TEMP: cwd },
      encoding: "utf8", windowsHide: true,
    });
  assert.match(stdout, /Verified and staged 32 browser captures\./u);
  const archive = (await readFile(output, "utf8")).trim().replace(/^archive=/u, "");
  assert.match(archive, /keycloak-identity-captures\.zip$/u);
  execFileSync(process.platform === "win32" ? "python" : "python3", ["-I", "-B", "-c",
    "import json, sys\nfrom zipfile import ZipFile\nwith ZipFile(sys.argv[1]) as bundle: assert sorted(bundle.namelist()) == sorted(json.loads(sys.argv[2]))",
    archive, JSON.stringify(paths.map(path => path.split("/").at(-1)))], { windowsHide: true });
});
