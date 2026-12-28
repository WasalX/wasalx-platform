import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { boundedCommand } from "./support/bounded-command.mjs";

const read = (path) => readFile(new URL(`../${path}`, import.meta.url), "utf8");
const cli = fileURLToPath(
  new URL("../node_modules/@playwright/test/cli.js", import.meta.url),
);
const applicationConfig = fileURLToPath(
  new URL("../playwright.application.config.ts", import.meta.url),
);

async function assertSetupFailure(baseDir, index, args, env, diagnostic) {
  const cwd = join(baseDir, `case-${index}`);
  await mkdir(cwd, { recursive: true });
  const result = await boundedCommand(
    process.execPath,
    [cli, "test", "--config", applicationConfig, "--reporter=json", ...args],
    {
      cwd,
      env: {
        ...process.env,
        PLAYWRIGHT_JSON_OUTPUT_NAME: undefined,
        PLAYWRIGHT_JSON_OUTPUT_FILE: undefined,
        ...env,
      },
    },
  );
  assert.equal(result.code, 1, result.output);
  assert(result.stdout.includes(diagnostic), result.output);
  const { stats } = JSON.parse(result.stdout);
  assert.equal(stats.unexpected, 1, result.output);
  assert.equal(stats.skipped, 0, result.output);
}

test("operator fixture setup fails during execution without skipping cases", async (t) => {
  const operatorSpecs = [
    ["meta-cost-operator", "tablet-820"],
    ["meta-deletion-operator", "tablet-820"],
    ["meta-transition-operator", "tablet-820"],
    [
      "platform-operations",
      "desktop",
      "tenant search retries a failed cursor",
    ],
    ["platform-releases", "desktop"],
    ["platform-worker-conflict", "desktop"],
  ];
  for (const name of [
    "public-site",
    ...operatorSpecs.map(([specName]) => specName),
  ]) {
    const file = `tests/e2e/${name}.spec.ts`;
    assert.doesNotMatch(await read(file), /\btest\s*\.\s*skip\s*\(/u, file);
  }

  const baseDir = await mkdtemp(
    join(tmpdir(), "playwright-operator-prerequisites-"),
  );
  t.after(() => rm(baseDir, { recursive: true, force: true }));

  const operatorEnv = {
    WASALX_E2E_LOCALE: "en",
    WASALX_E2E_ROLE: "tenant_owner",
    WASALX_E2E_PLATFORM_URL: "http://127.0.0.1:5191/platform",
    WASALX_E2E_PLATFORM_STORAGE_STATE: "",
    WASALX_E2E_PLATFORM_TENANT_ID: "",
    WASALX_E2E_REUSE_SERVER: "1",
  };
  // The variadic --project option consumes positional arguments that follow it.
  const operatorCase = (name, project, grep) => [
    `${name}.spec.ts`,
    ...(grep ? ["--grep", grep] : []),
    "--project",
    project,
  ];
  const workerCase = operatorCase("platform-worker-conflict", "desktop");
  const operationsCase = operatorCase(
    "platform-operations",
    "desktop",
    "tenant search retries a failed cursor",
  );
  const storageState = join(baseDir, "state.json");
  await writeFile(storageState, JSON.stringify({ cookies: [], origins: [] }));
  const seededEnv = {
    ...operatorEnv,
    WASALX_E2E_PLATFORM_STORAGE_STATE: storageState,
    WASALX_E2E_PLATFORM_TENANT_NAME: "",
    WASALX_E2E_PLATFORM_WORKER_KEY: "",
  };
  const operationsEnv = {
    ...seededEnv,
    WASALX_E2E_PLATFORM_TENANT_NAME: "Synthetic workspace",
    WASALX_E2E_PLATFORM_WORKER_KEY: "fixture-operations-worker",
  };

  const cases = [
    ...operatorSpecs.map(([name, project, grep]) => [
      operatorCase(name, project, grep),
      operatorEnv,
      "Missing E2E prerequisite: WASALX_E2E_PLATFORM_STORAGE_STATE.",
    ]),
    [
      operatorCase("meta-deletion-operator", "tablet-820"),
      { ...operatorEnv, WASALX_E2E_REUSE_SERVER: "0" },
      "Signed operator E2E requires WASALX_E2E_REUSE_SERVER=1.",
    ],
    [
      workerCase,
      {
        ...operatorEnv,
        WASALX_E2E_PLATFORM_STORAGE_STATE: join(baseDir, "missing-state.json"),
      },
      "Invalid E2E prerequisite: WASALX_E2E_PLATFORM_STORAGE_STATE must be a readable file.",
    ],
    [
      operationsCase,
      seededEnv,
      "Missing E2E prerequisite: WASALX_E2E_PLATFORM_TENANT_NAME.",
    ],
    [
      workerCase,
      seededEnv,
      "Missing E2E prerequisite: WASALX_E2E_PLATFORM_WORKER_KEY.",
    ],
    [
      operationsCase,
      operationsEnv,
      "Missing E2E prerequisite: WASALX_E2E_PLATFORM_TENANT_ID.",
    ],
    [
      operationsCase,
      { ...operationsEnv, WASALX_E2E_PLATFORM_TENANT_ID: "-".repeat(36) },
      "Invalid E2E prerequisite: WASALX_E2E_PLATFORM_TENANT_ID must be a seeded tenant ID.",
    ],
  ];

  for (let offset = 0; offset < cases.length; offset += 4) {
    await Promise.all(
      cases
        .slice(offset, offset + 4)
        .map(([args, env, diagnostic], batchIndex) =>
          assertSetupFailure(
            baseDir,
            offset + batchIndex,
            args,
            env,
            diagnostic,
          ),
        ),
    );
  }
});
