// Explicit simulation mode is outside locale/role loops and browser prerequisites.
if (process.argv.includes("--simulation-manifest")) {
  const index = process.argv.indexOf("--simulation-manifest");
  if (index !== 2 || process.argv.length !== 4)
    throw Error("Usage: --simulation-manifest <file>");
  const { runSimulationManifest } =
    await import("./release/simulation-manifest.mjs");
  try {
    await runSimulationManifest(process.argv[3], {
      collectionStartedAt:
        process.env.WASALX_COLLECTION_STARTED_AT ?? new Date().toISOString(),
    });
  } catch (error) {
    const { createHash } = await import("node:crypto");
    const errorClass =
      typeof error?.name === "string" &&
      /^[A-Za-z][A-Za-z0-9]{0,63}$/u.test(error.name)
        ? error.name
        : "Error";
    process.stderr.write(
      JSON.stringify({
        status: "failed",
        errorClass,
        messageSha256: createHash("sha256")
          .update(String(error?.message ?? error))
          .digest("hex"),
      }) + "\n",
    );
    process.exit(1);
  }
  process.exit(0);
}
import { access, readFile, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { delimiter, dirname } from "node:path";
import {
  browserReportPath,
  browserShard,
  browserShardArguments,
} from "./release/browser-shards.mjs";
browserShard(process.env.WASALX_E2E_SHARD);
const { applicationSpecs } = await import("./application-e2e-specs.mjs");
const { partitionSpecFiles, runRoleSuites, validateRoleSuites } =
  await import("./application-e2e-pool.mjs");
const { chromium } = await import("@playwright/test");

const supportedRoles = [
  "tenant_owner",
  "tenant_admin",
  "supervisor",
  "agent",
  "auditor",
];

const roles = (process.env.WASALX_E2E_ROLES ?? supportedRoles.join(","))
  .split(",")
  .map((role) => role.trim())
  .filter(Boolean);

if (
  !roles.length ||
  new Set(roles).size !== roles.length ||
  roles.some((role) => !supportedRoles.includes(role))
) {
  process.stderr.write(
    `WASALX_E2E_ROLES must contain only: ${supportedRoles.join(", ")}\n`,
  );
  process.exit(2);
}

const supportedLocales = ["en", "ar"];
const locales = (process.env.WASALX_E2E_LOCALES ?? supportedLocales.join(","))
  .split(",")
  .map((locale) => locale.trim())
  .filter(Boolean);
if (
  !locales.length ||
  new Set(locales).size !== locales.length ||
  locales.some((locale) => !supportedLocales.includes(locale))
) {
  process.stderr.write("WASALX_E2E_LOCALES must contain only: en, ar\n");
  process.exit(2);
}

const explicitPath = process.env.WASALX_E2E_BROWSER_PATH;
const basePort = Number(process.env.WASALX_E2E_PORT ?? 3191);
const isolatedFixtures = !process.env.WASALX_E2E_PLATFORM_URL;
// Playwright itself remains serial. A single-role shard can use two independent
// portal processes, each with a disjoint set of spec files and fixture state.
const processWorkers =
  isolatedFixtures && process.env.WASALX_E2E_SHARD && roles.length === 1
    ? 2
    : 1;
validateRoleSuites(locales, roles, basePort, isolatedFixtures, processWorkers);
const candidates = [
  explicitPath,
  chromium.executablePath(),
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
].filter(Boolean);

let browserPath;
for (const candidate of candidates) {
  try {
    await access(candidate);
    browserPath = candidate;
    break;
  } catch {
    // Keep looking. The package path can exist in metadata before the browser
    // download is installed, while a system Chromium may still be available.
  }
}

if (!browserPath) {
  process.stderr.write(
    "Application E2E requires a Chromium-compatible browser. Install Playwright Chromium or set WASALX_E2E_BROWSER_PATH.\n",
  );
  process.exit(1);
}

const nodeBin = dirname(process.execPath);
let failed = false;
const discoveredSpecs = new Map();

const spawnResult = (command, args, options) =>
  new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, options);
    child.on("error", rejectPromise);
    child.on("exit", (code, signal) => resolvePromise({ code, signal }));
  });

const discoverShardSpecs = async (locale, role, port, shardArguments) => {
  const result = await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(
      process.execPath,
      [
        "node_modules/@playwright/test/cli.js",
        "test",
        "--config",
        "playwright.application.config.ts",
        "--list",
        "--reporter=json",
        ...shardArguments,
      ],
      {
        env: {
          ...process.env,
          PATH: `${nodeBin}${delimiter}${process.env.PATH ?? ""}`,
          WASALX_E2E_BROWSER_PATH: browserPath,
          WASALX_E2E_LOCALE: locale,
          WASALX_E2E_ROLE: role,
          WASALX_E2E_PORT: String(port),
          WASALX_E2E_REUSE_SERVER: "0",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", rejectPromise);
    child.on("exit", (code, signal) =>
      resolvePromise({ code, signal, stdout, stderr }),
    );
  });
  if (result.signal || result.code !== 0) {
    throw new Error(
      `Application E2E shard discovery failed for ${locale}/${role}: ${result.stderr.trim()}`,
    );
  }
  let report;
  try {
    report = JSON.parse(result.stdout);
  } catch (error) {
    throw new Error(
      `Application E2E shard discovery returned invalid JSON for ${locale}/${role}`,
      { cause: error },
    );
  }
  const files = new Set();
  const visit = (suite) => {
    for (const spec of suite.specs ?? [])
      if (spec.file) {
        const normalized = spec.file.replaceAll("\\", "/");
        files.add(
          normalized.includes("/tests/e2e/")
            ? normalized.split("/tests/e2e/").at(-1)
            : normalized.replace(/^tests\/e2e\//u, ""),
        );
      }
    for (const child of suite.suites ?? []) visit(child);
  };
  for (const suite of report.suites ?? []) visit(suite);
  const allowed = new Set(applicationSpecs(locale, role));
  const selected = [...files].filter((file) => allowed.has(file));
  if (!selected.length)
    throw new Error(
      `Application E2E shard discovery selected no specs for ${locale}/${role}`,
    );
  return selected;
};

const mergeSubworkerReports = async (locale, role) => {
  if (processWorkers === 1 || !process.env.WASALX_E2E_SHARD) return;
  const canonical = browserReportPath(
    browserShard(process.env.WASALX_E2E_SHARD),
    locale,
    role,
  );
  const reports = await Promise.all(
    Array.from({ length: processWorkers }, async (_, index) =>
      JSON.parse(await readFile(`${canonical}.worker-${index}`, "utf8")),
    ),
  );
  const merged = {
    ...reports[0],
    status: reports.every((report) => report.status === "passed")
      ? "passed"
      : "failed",
    durationMs: reports.reduce((sum, report) => sum + report.durationMs, 0),
    startedAt: reports.map((report) => report.startedAt).sort()[0],
    cases: reports.flatMap((report) => report.cases),
  };
  await writeFile(canonical, JSON.stringify(merged) + "\n");
};

if (process.env.WASALX_E2E_SKIP_BUILD !== "1") {
  process.stdout.write(
    "\n=== Building the production portal for application E2E ===\n",
  );
  const buildResult = await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(
      process.platform === "win32" ? "pnpm.cmd" : "pnpm",
      ["run", "build"],
      {
        env: {
          ...process.env,
          PATH: `${nodeBin}${delimiter}${process.env.PATH ?? ""}`,
          WRANGLER_LOG_PATH: ".wrangler/e2e-build.log",
        },
        stdio: "inherit",
      },
    );
    child.on("error", rejectPromise);
    child.on("exit", (code, signal) => resolvePromise({ code, signal }));
  });
  if (buildResult.signal || buildResult.code !== 0) {
    process.stderr.write(
      "The production portal build required by application E2E failed.\n",
    );
    process.exit(1);
  }
}

await runRoleSuites(
  locales,
  roles,
  basePort,
  async (locale, role, port, workerIndex) => {
    const shardArguments = browserShardArguments({
      ...process.env,
      WASALX_E2E_LOCALE: locale,
      WASALX_E2E_ROLE: role,
    });
    const key = `${locale}/${role}`;
    if (!discoveredSpecs.has(key)) {
      discoveredSpecs.set(
        key,
        processWorkers === 1
          ? Promise.resolve(applicationSpecs(locale, role))
          : discoverShardSpecs(locale, role, port, shardArguments),
      );
    }
    const selectedSpecs = await discoveredSpecs.get(key);
    const specPartitions =
      processWorkers === 1
        ? [selectedSpecs]
        : partitionSpecFiles(selectedSpecs, processWorkers);
    const specArguments = specPartitions[workerIndex].map(
      (spec) => `tests/e2e/${spec}`,
    );
    const selectionArguments = processWorkers === 1 ? shardArguments : [];
    process.stdout.write(
      `\n=== WasalX application E2E · ${locale} · ${role} ===\n`,
    );
    const result = await spawnResult(
      process.execPath,
      [
        "node_modules/@playwright/test/cli.js",
        "test",
        "--config",
        "playwright.application.config.ts",
        ...selectionArguments,
        ...specArguments,
      ],
      {
        env: {
          ...process.env,
          PATH: `${nodeBin}${delimiter}${process.env.PATH ?? ""}`,
          WASALX_E2E_BROWSER_PATH: browserPath,
          WASALX_E2E_LOCALE: locale,
          WASALX_E2E_ROLE: role,
          WASALX_E2E_PORT: String(port),
          WASALX_E2E_SUBWORKER_INDEX:
            processWorkers === 1 ? undefined : String(workerIndex),
          WASALX_E2E_REUSE_SERVER: isolatedFixtures
            ? "0"
            : (process.env.WASALX_E2E_REUSE_SERVER ?? "0"),
        },
        stdio: "inherit",
      },
    );

    if (result.signal || result.code !== 0) {
      failed = true;
      process.stderr.write(
        `Application E2E failed for ${locale}/${role}${result.signal ? ` (${result.signal})` : ""}. Remaining combinations will still run.\n`,
      );
    }
  },
  isolatedFixtures,
  processWorkers,
);

if (processWorkers > 1) {
  for (const locale of locales)
    for (const role of roles) await mergeSubworkerReports(locale, role);
}

process.exit(failed ? 1 : 0);
