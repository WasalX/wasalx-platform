import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import {
  browserContexts,
  browserShardArguments,
  listedBrowserCases,
} from "../../scripts/release/browser-shards.mjs";
import {
  groupsCaptureFile,
  journeyCapturePaths,
  journeyCaptureProducers,
} from "../e2e/journey-captures.mjs";
import { read } from "../hosted-ci-support.mjs";

export const transitionOperatorSpec = "meta-transition-operator.spec.ts";
export const publicSiteSpecs = new Set([
  "public-site.spec.ts",
  "public-site-surfaces.spec.ts",
]);
export const assertCaptureProducers = (locale, shard, cases) => {
  const active = cases.filter((row) => row.expectedStatus === "passed");
  const missing = journeyCaptureProducers(locale, shard).filter(
    (producer) =>
      !active.some(
        (row) =>
          row.file === producer.file &&
          row.project === producer.project &&
          row.title === producer.title,
      ),
  );
  assert.deepEqual(
    missing,
    [],
    `Captures without active Playwright producers for ${locale} / ${shard}`,
  );
};

// The same Playwright listing as discoverBrowserCases, one locale/role context per process.
const listContextCases = (command, shard, context, compileCache) =>
  new Promise((resolve, reject) => {
    const environment = {
      // A caller's own compile cache wins; otherwise each process reuses the bytecode its predecessors compiled.
      NODE_COMPILE_CACHE: compileCache,
      ...process.env,
      ...command.env,
      WASALX_E2E_LOCALE: context.locale,
      WASALX_E2E_ROLE: context.role,
      WASALX_E2E_SHARD: shard ? `${shard}/3` : undefined,
    };
    execFile(
      process.execPath,
      [
        "node_modules/@playwright/test/cli.js",
        "test",
        "--config",
        "playwright.application.config.ts",
        "--list",
        "--reporter=json",
        ...browserShardArguments(environment),
      ],
      {
        env: environment,
        encoding: "utf8",
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        try {
          const status = error
            ? typeof error.code === "number"
              ? error.code
              : null
            : 0;
          assert.equal(status, 0, `browser discovery failed: ${stderr}`);
          resolve(listedBrowserCases(JSON.parse(stdout), context));
        } catch (failure) {
          reject(failure);
        }
      },
    );
  });

// Lists each { command, shard } request like discoverBrowserCases, in request and context order. One Playwright
// process runs at a time so sibling unit files keep their share of the runner; the processes share a temporary
// compile cache, removed afterwards.
async function discoverBrowserCaseSets(requests) {
  const compileCache = await mkdtemp(join(tmpdir(), "wasalx-tenant-lanes-"));
  try {
    const sets = [];
    for (const { command, shard } of requests) {
      const cases = [];
      for (const context of browserContexts(command)) {
        cases.push(
          ...(await listContextCases(command, shard, context, compileCache)),
        );
      }
      sets.push(cases);
    }
    return sets;
  } finally {
    await rm(compileCache, { recursive: true, force: true });
  }
}

export function groupsCapturePaths(locale) {
  const screens = [
    "group-configuration",
    "group-business-hours",
    "group-history-grants",
    "group-invite",
  ];
  return ["desktop", "mobile-390"].flatMap((viewport) =>
    ["light", "dark"].flatMap((theme) =>
      screens.map(
        (screen) =>
          `output/playwright/journey-captures/${screen}-${viewport}-${theme}-${locale}.png`,
      ),
    ),
  );
}

export async function checkTenantLanes(locale) {
  const { jobs } = parse(await read(".github/workflows/ci.yml"));
  const applicationMatrix = jobs["application-e2e"].strategy.matrix;
  assert.deepEqual(new Set(applicationMatrix.locale), new Set(["ar", "en"]));
  const adminSuites = applicationMatrix.suite.filter(
    (suite) => suite.roles === "tenant_admin,supervisor",
  );
  const argv = ["pnpm", "test:e2e"];
  const env = {
    WASALX_E2E_LOCALES: locale,
    WASALX_E2E_ROLES: "tenant_owner",
    WASALX_E2E_PLATFORM_URL: "",
  };
  const admins = {
    argv,
    env: { ...env, WASALX_E2E_ROLES: "tenant_admin,supervisor" },
  };
  const byId = (a, b) => a.id.localeCompare(b.id, "en");
  const discovered = await discoverBrowserCaseSets([
    ...adminSuites.map(({ shard }) => ({ command: admins, shard })),
    { command: admins },
    {
      command: { argv, env: { ...env, WASALX_E2E_ROLES: "agent,auditor" } },
    },
  ]);
  const agentAndAuditor = discovered.pop();
  const adminCases = discovered.pop();
  const adminParts = discovered.flat().sort(byId);
  assert.deepEqual(
    adminParts,
    adminCases.sort(byId),
    `Administrator and supervisor shards must run every ${locale} case exactly once`,
  );
  assert(
    [...adminParts, ...agentAndAuditor].every(
      (row) =>
        !publicSiteSpecs.has(row.file) && row.file !== transitionOperatorSpec,
    ),
    `Owner and signed-operator specs appeared in a non-owner ${locale} tenant lane`,
  );
  const adminCaptures = journeyCapturePaths(
    locale,
    "tenant-admin",
    adminParts.filter((row) => row.id.startsWith(`${locale}/tenant_admin/`)),
  );
  assert.equal(adminCaptures.length, new Set(adminCaptures).size);
  const groupsPaths = groupsCapturePaths(locale);
  for (const [index, { shard }] of adminSuites.entries()) {
    const groups = discovered[index].filter(
      (row) => row.file === groupsCaptureFile,
    );
    assert(groups.every((row) => row.id.startsWith(`${locale}/tenant_admin/`)));
    assert.deepEqual(
      journeyCapturePaths(locale, "tenant-admin", groups).sort(),
      shard === 3 ? groupsPaths.toSorted() : [],
      `Unexpected ${locale} Groups captures in shard ${shard}/3`,
    );
  }
  assert(!agentAndAuditor.some((row) => row.file === groupsCaptureFile));
  assert.equal(
    new Set(adminCaptures).size,
    50 + groupsPaths.length,
    `Missing ${locale} administrator captures`,
  );
  assert(
    adminCaptures.includes(
      `output/playwright/journey-captures/tenant-quick-jump-desktop-light-${locale}.png`,
    ),
  );
  assert(
    adminCaptures.includes(
      `output/playwright/journey-captures/tenant-quick-jump-desktop-dark-${locale}.png`,
    ),
  );
  assert(
    !adminCaptures.some((path) =>
      path.includes("tenant-quick-jump-mobile-390-"),
    ),
  );
  assert.deepEqual(
    journeyCapturePaths(
      locale,
      "tenant-admin",
      adminParts.filter((row) => row.id.startsWith(`${locale}/supervisor/`)),
    ),
    [],
  );
  assertCaptureProducers(
    locale,
    "tenant-admin",
    adminParts.filter((row) => row.id.startsWith(`${locale}/tenant_admin/`)),
  );
}
