import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { listedBrowserCases } from "../scripts/release/browser-shards.mjs";
import { assertCaptureProducers } from "./helpers/tenant-lanes.mjs";
import { boundedCommand } from "./support/bounded-command.mjs";

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");
const cli = fileURLToPath(
  new URL("../node_modules/@playwright/test/cli.js", import.meta.url),
);
const identityConfig = fileURLToPath(
  new URL("../playwright.identity.config.ts", import.meta.url),
);

let runCounter = 0;

async function runPlaywright(cwd, args, env) {
  const outputDir = join(cwd, `playwright-output-${++runCounter}`);
  return boundedCommand(
    process.execPath,
    [
      cli,
      "test",
      "--config",
      identityConfig,
      "--output",
      outputDir,
      "--reporter=json",
      ...args,
    ],
    {
      cwd,
      env: {
        ...process.env,
        PLAYWRIGHT_JSON_OUTPUT_NAME: undefined,
        PLAYWRIGHT_JSON_OUTPUT_FILE: undefined,
        // Each run starts Playwright twice (runner and worker); share compiled module code across the runs.
        NODE_COMPILE_CACHE: join(cwd, "node-compile-cache"),
        ...env,
      },
    },
  );
}

async function assertSetupFailure(cwd, args, env, diagnostic) {
  const result = await runPlaywright(cwd, args, env);
  assert.equal(result.code, 1, result.output);
  assert(result.stdout.includes(diagnostic), result.output);
  const { stats } = JSON.parse(result.stdout);
  assert.equal(stats.unexpected, 1, result.output);
  assert.equal(stats.skipped, 0, result.output);
}

test("identity fixture setup fails during execution while Playwright can list cases without fixtures", async (t) => {
  assert.doesNotMatch(
    await read("tests/e2e/keycloak-signin.spec.ts"),
    /\btest\s*\.\s*skip\s*\(/u,
    "tests/e2e/keycloak-signin.spec.ts",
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
  const identityCase = [
    "--grep",
    "native sign-in remains usable without appearance JavaScript",
  ];

  const checks = [
    async () => {
      const discovery = await runPlaywright(cwd, ["--list"], identityEnv);
      assert.equal(discovery.code, 0, discovery.output);
      const report = JSON.parse(discovery.stdout);
      const { errors, suites } = report;
      const cases = listedBrowserCases(report, {
        locale: "all",
        role: "identity",
      });
      for (const locale of ["en", "ar"]) {
        assertCaptureProducers(locale, "keycloak-identity", cases);
      }
      assert.deepEqual(errors, []);
      assert(
        suites.some(
          (suite) =>
            suite.file === "keycloak-signin.spec.ts" && suite.specs.length > 0,
        ),
      );
    },
    () =>
      assertSetupFailure(
        cwd,
        identityCase,
        identityEnv,
        "Missing E2E prerequisite: WASALX_AUTH_TEST_ORIGIN.",
      ),
    () =>
      assertSetupFailure(
        cwd,
        identityCase,
        {
          ...identityEnv,
          WASALX_AUTH_TEST_ORIGIN: "https://identity.example.test",
        },
        "Invalid E2E prerequisite: WASALX_AUTH_TEST_ORIGIN must be a loopback HTTP(S) origin.",
      ),
    () =>
      assertSetupFailure(
        cwd,
        identityCase,
        { ...identityEnv, WASALX_AUTH_TEST_ORIGIN: "invalid-url" },
        "Invalid E2E prerequisite: WASALX_AUTH_TEST_ORIGIN must be a loopback HTTP(S) origin.",
      ),
    () =>
      assertSetupFailure(
        cwd,
        identityCase,
        loopbackIdentity,
        "Missing E2E prerequisite: WASALX_AUTH_TEST_FIXTURES.",
      ),
    () =>
      assertSetupFailure(
        cwd,
        [
          "--grep",
          "native password recovery delivers one reset link and signs in",
        ],
        recoveryEnv,
        "Missing E2E prerequisite: WASALX_AUTH_TEST_RECOVERY_MAIL.",
      ),
    () =>
      assertSetupFailure(
        cwd,
        identityCase,
        {
          ...loopbackIdentity,
          WASALX_AUTH_TEST_FIXTURES: join(
            cwd,
            "missing-identity-fixtures.json",
          ),
        },
        "Invalid E2E prerequisite: WASALX_AUTH_TEST_FIXTURES must be a readable file.",
      ),
    () =>
      assertSetupFailure(
        cwd,
        ["--grep", "Arabic password reset delivers one link"],
        {
          ...recoveryEnv,
          WASALX_AUTH_TEST_RECOVERY_MAIL: join(cwd, "missing-journal.jsonl"),
        },
        "Invalid E2E prerequisite: WASALX_AUTH_TEST_RECOVERY_MAIL must be a readable file.",
      ),
  ];

  // At most four Playwright runs at once, each starting as soon as one finishes.
  let next = 0;
  const worker = async () => {
    while (next < checks.length) await checks[next++]();
  };
  await Promise.all(Array.from({ length: 4 }, worker));
});
