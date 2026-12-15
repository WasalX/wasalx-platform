import assert from "node:assert/strict";
import { parse } from "yaml";
import { discoverBrowserCases } from "../../scripts/release/browser-shards.mjs";
import {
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
  const adminParts = adminSuites
    .flatMap(({ shard }) => discoverBrowserCases(admins, shard))
    .sort(byId);
  assert.deepEqual(
    adminParts,
    discoverBrowserCases(admins).sort(byId),
    `Administrator and supervisor shards must run every ${locale} case exactly once`,
  );
  const agentAndAuditor = discoverBrowserCases({
    argv,
    env: { ...env, WASALX_E2E_ROLES: "agent,auditor" },
  });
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
  assert.equal(
    new Set(adminCaptures).size,
    50,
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
