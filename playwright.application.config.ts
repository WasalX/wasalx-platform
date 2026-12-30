import { delimiter, dirname, resolve } from "node:path";
import { defineConfig, devices } from "@playwright/test";
import { tenantRoles } from "./packages/core/src/tenant-permissions.ts";

const configuredRole = process.env.WASALX_E2E_ROLE ?? "tenant_owner";
if (!(tenantRoles as readonly string[]).includes(configuredRole)) {
  throw new Error(`WASALX_E2E_ROLE must be one of ${tenantRoles.join(", ")}.`);
}

const role = configuredRole as (typeof tenantRoles)[number];
const language = process.env.WASALX_E2E_LOCALE ?? "en";
if (language !== "en" && language !== "ar") {
  throw new Error("WASALX_E2E_LOCALE must be en or ar.");
}
const port = Number(process.env.WASALX_E2E_PORT ?? "3191");
if (!Number.isSafeInteger(port) || port < 1024 || port > 65_535) {
  throw new Error("WASALX_E2E_PORT must be a non-privileged TCP port.");
}

// An operator run reuses an explicitly authenticated control-plane server.
// It never starts the fixture backend, grants a role, or creates a session.
const platformPage = process.env.WASALX_E2E_PLATFORM_URL;
const platformUrl = platformPage ? new URL(platformPage) : null;
if (
  platformUrl &&
  (platformUrl.username ||
    platformUrl.password ||
    !["http:", "https:"].includes(platformUrl.protocol))
) {
  throw new Error(
    "WASALX_E2E_PLATFORM_URL must be an HTTP(S) page URL without credentials.",
  );
}
const baseURL = platformUrl?.origin ?? `http://localhost:${port}`;
const browserPath = process.env.WASALX_E2E_BROWSER_PATH;
const nodeBin = dirname(process.execPath);
const artifactSuite =
  process.env.WASALX_E2E_LOCALES === "en" ? "application-en" : "application";
const artifactRoot = resolve("output", "playwright", artifactSuite, language);
const subworker = process.env.WASALX_E2E_SUBWORKER_INDEX;
const subworkerSuffix = subworker === undefined ? "" : `-worker-${subworker}`;
const artifactRole =
  subworker === undefined ? role : `${role}/worker-${subworker}`;
const resultsDir = resolve(artifactRoot, "results", artifactRole);

const englishApplicationSpecs = [
  "application.spec.ts",
  "application-meta-access.spec.ts",
  "application-meta-migration.spec.ts",
  "application-connections.spec.ts",
  "application-bot-workflows.spec.ts",
  "application-routing-plugins.spec.ts",
  "application-groups-rules.spec.ts",
  "application-deliveries.spec.ts",
  "application-governance.spec.ts",
  "application-roles.spec.ts",
];

const arabicApplicationSpecs = [
  "arabic.spec.ts",
  "arabic-meta-access.spec.ts",
  "arabic-meta-migration.spec.ts",
  "arabic-routing.spec.ts",
  "arabic-connections.spec.ts",
  "arabic-workflows.spec.ts",
  "arabic-groups-rules.spec.ts",
  "arabic-governance.spec.ts",
];

const tenantSpecs = [
  ...(language === "ar" ? arabicApplicationSpecs : englishApplicationSpecs),
  ...(role === "tenant_owner"
    ? ["public-site.spec.ts", "public-site-surfaces.spec.ts"]
    : []),
  // An admin has every right these specs need; the owner jobs already carry the longest list.
  ...(role === "tenant_owner"
    ? []
    : ["workspace-setup.spec.ts", "message-templates.spec.ts"]),
  ...(["tenant_admin", "auditor"].includes(role) ? ["billing.spec.ts"] : []),
  // Role-independent; the agent job has the spare time that the owner shards lack.
  ...(role === "agent" ? ["public-pages.spec.ts"] : []),
  ...(["tenant_admin", "agent"].includes(role)
    ? ["accessibility.spec.ts"]
    : []),
  "meta-billing-diagnostic.spec.ts",
  "meta-account-policy.spec.ts",
  "meta-account-transition.spec.ts",
  "meta-managed-policy.spec.ts",
  "meta-cost.spec.ts",
  "meta-cost-statements.spec.ts",
  "meta-account-transition-execution.spec.ts",
  "meta-account-transition-execution-followups.spec.ts",
];
const operatorSpecs = [
  "meta-cost-operator.spec.ts",
  "meta-transition-operator.spec.ts",
  "meta-deletion-operator.spec.ts",
  "platform-operations.spec.ts",
  "platform-releases.spec.ts",
  "platform-worker-conflict.spec.ts",
];
const tabletOnly = /(?:^|\s)@tablet-only(?:\s|$)/u;

// Playwright assigns whole spec groups in project order. English owner runs
// start with desktop so the measured large group lands on shard 1. Arabic
// retains the phone-first order that keeps its tablet work balanced.
const firstProject =
  role === "tenant_owner" && process.env.PWTEST_SHARD_WEIGHTS
    ? language === "en"
      ? "desktop"
      : "mobile-390"
    : "desktop";
const tabletProject = {
  name: "tablet-820",
  // Cover shell and inbox layouts, the audit table, group drawer, and Arabic RTL.
  grep: /(?:^|\s)@tablet(?:\s|$)/u,
  use: {
    browserName: "chromium" as const,
    deviceScaleFactor: 1,
    hasTouch: true,
    isMobile: true,
    viewport: { width: 820, height: 1_180 },
  },
};

export default defineConfig({
  testDir: "./tests/e2e",
  testMatch: platformUrl ? operatorSpecs : tenantSpecs,
  outputDir: resultsDir,
  fullyParallel: false,
  forbidOnly: true,
  retries: 0,
  // Each fixture server owns mutable process-global state. Parallelism belongs at the
  // process pool, where every sub-worker gets a separate server and port.
  workers: 1,
  timeout: 45_000,
  expect: { timeout: 10_000 },
  reporter: [
    ["list"],
    [
      "html",
      {
        outputFolder: resolve(artifactRoot, "report", artifactRole),
        open: "never",
      },
    ],
    ["./scripts/release/browser-shard-reporter.mjs"],
    ["json", { outputFile: resolve(resultsDir, "report.json") }],
  ],
  use: {
    baseURL,
    browserName: "chromium",
    colorScheme: "dark",
    contextOptions: { reducedMotion: "reduce" },
    headless: true,
    launchOptions: browserPath ? { executablePath: browserPath } : {},
    locale: language === "ar" ? "ar-SA" : "en-US",
    storageState: platformUrl
      ? process.env.WASALX_E2E_PLATFORM_STORAGE_STATE
      : {
          cookies: [
            {
              name: "wasalx_locale",
              value: language,
              domain: "localhost",
              path: "/",
              expires: -1,
              httpOnly: true,
              secure: false,
              sameSite: "Lax",
            },
          ],
          origins: [],
        },
    screenshot: "only-on-failure",
    timezoneId: "Asia/Riyadh",
    trace:
      platformUrl && process.env.WASALX_E2E_OPERATOR_FAILURE_DIR
        ? {
            mode: "retain-on-failure",
            attachments: false,
            screenshots: false,
            snapshots: false,
            sources: false,
          }
        : "retain-on-failure",
  },
  projects: [
    {
      name: "desktop",
      grepInvert: tabletOnly,
      use: {
        ...devices["Desktop Chrome"],
        viewport: { width: 1_440, height: 1_000 },
      },
    },
    {
      name: "mobile-390",
      grepInvert: /(?:^|\s)@(?:tablet|desktop)-only(?:\s|$)/u,
      use: {
        browserName: "chromium" as const,
        deviceScaleFactor: 1,
        hasTouch: true,
        isMobile: true,
        viewport: { width: 390, height: 844 },
      },
    },
    tabletProject,
  ].sort(
    (left, right) =>
      Number(right.name === firstProject) - Number(left.name === firstProject),
  ),
  webServer: platformUrl
    ? undefined
    : {
        command: `"${process.execPath}" --import ./tests/e2e/team-socket-diagnostics.mjs node_modules/vinext/dist/cli.js start -p ${port} -H localhost`,
        stdout: "pipe",
        env: {
          ...process.env,
          PATH: `${nodeBin}${delimiter}${process.env.PATH ?? ""}`,
          MINIFLARE_REGISTRY_PATH: `.wrangler/e2e-${language}-${role}${subworkerSuffix}-registry`,
          WASALX_E2E_TEAM_SOCKET_PORT: String(port),
          PORTAL_DATA_BACKEND: "fixture",
          PORTAL_COOKIE_SECURE: "false",
          PORTAL_FIXTURE_ROLE: role,
          PORTAL_PUBLIC_ORIGIN: baseURL,
          WRANGLER_LOG_PATH: `.wrangler/e2e-${language}-${role}${subworkerSuffix}.log`,
        },
        reuseExistingServer: process.env.WASALX_E2E_REUSE_SERVER === "1",
        timeout: 120_000,
        url: `${baseURL}/api/health`,
      },
});
