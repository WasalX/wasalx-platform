import assert from "node:assert/strict";
import { openAccountPage } from "./helpers/account-page.mjs";
import {
  fixtureNetwork,
  fixtureNetworkArgs,
} from "./support/ci-fixture-network.mjs";
import { fixtureImage } from "./support/ci-fixture-image.mjs";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import {
  createServer as createHttpsServer,
  request as httpsRequest,
} from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createNetServer } from "node:net";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  boundedCommand,
  waitForChildExit,
} from "./support/bounded-command.mjs";
import { waitForTenantView } from "./e2e/tenant-view-ready.ts";
import { pollFor } from "./support/poll-for.mjs";
import { assertSignedSliceOneUpload } from "./support/slice-one-signed-upload.mjs";
import { assertSignedDataServices } from "./support/signed-data-services.fixture.mjs";
import { assertSignedMetaCostAccess } from "./support/signed-meta-cost-access.fixture.mjs";
import { assertSignedMetaCostIsolation } from "./support/signed-meta-cost-isolation.fixture.mjs";
import { assertSignedRoutingAndAttribution } from "./support/signed-routing-attribution.mjs";
import { assertSignedTeamBrowserJourneys } from "./support/slice-three-team.fixture.mjs";
import {
  assertSignedMailboxPaging,
  assertSignedMailboxTablet,
} from "./support/slice-six-mailbox.fixture.mjs";
import { assertWorkspacePicker } from "./support/workspace-picker.fixture.mjs";
import { withFixtureTenant } from "./meta-routing-fixture.mjs";
import {
  channelBadgeFor,
  channelText,
  resolveConversationChannel,
} from "../lib/channels-catalog.ts";
import { testTls } from "./helpers/meta-simulation-fixture.mjs";
import { conversationFromTicket } from "../lib/conversation-list.ts";
import { getMessages } from "../lib/i18n/messages/index.ts";
import { formatNumber } from "../lib/i18n/format.ts";
import { languageTag, textDirection } from "../lib/i18n/locales.ts";
import {
  LIST_CURSOR_HEADER,
  MAX_LIST_PAGE_SIZE,
} from "../packages/core/src/list-page.ts";
import { chromium, expect } from "@playwright/test";
import { pressWhenReady } from "./helpers/browser-readiness.mjs";
import { ZammadGroupWorkspaceController } from "../services/control-api/dist/group-workspace.controller.js";
import { assertSignedSessionJourneys } from "./support/slice-three-sessions.fixture.mjs";
import {
  assertSignedReviewLinkDenied,
  assertSignedRollback,
} from "./support/signed-rule-review.fixture.mjs";
import { assertSignedReviewPaging } from "./support/signed-review-paging.fixture.mjs";
import {
  assertSignedReviewSummary,
  readOverviewAttention,
} from "./support/signed-review-summary.fixture.mjs";
import { assertSignedWorkspaceAccessPaging } from "./support/signed-workspace-access-paging.fixture.mjs";
import {
  platformTenantCell,
  platformTenantNavigation,
  tenantName,
} from "./support/signed-platform-fixture.mjs";
import Redis from "ioredis";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { Client } from "pg";

const root = fileURLToPath(new URL("..", import.meta.url));
const notionClientReference = "secret://fixture/notion-client";
const dataServicesTenant = randomUUID();
const tenantA = "10000000-0000-4000-8000-000000000001";
const tenantB = "20000000-0000-4000-8000-000000000002";
const connectionA = "11000000-0000-4000-8000-000000000001";
const connectionB = "22000000-0000-4000-8000-000000000002";

async function retainStreamingSegment(page, shellSelector) {
  await page.evaluate((selector) => {
    const template = document.createElement("div");
    template.hidden = true;
    template.id = "S:99";
    const shell = document.querySelector(selector);
    for (const child of shell.children) {
      template.appendChild(child.cloneNode(true));
    }
    document.body.appendChild(template);
  }, shellSelector);
}

test("Overview attention ignores a retained React streaming segment", async (t) => {
  const browser = await chromium.launch({
    executablePath: await browserPath(),
    headless: true,
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(`
    <div data-application-ready="true">
      <aside><details class="workspace-select"><summary>Switch workspace</summary></details>
        <nav id="primary-navigation"><a href="/app?view=overview" aria-label="Home, 1,234 need attention">Home</a></nav></aside>
      <main id="main-content" data-workspace-view-ready="overview"></main>
      <dialog open aria-label="Number details"><button>Close</button></dialog>
    </div>
  `);
  await retainStreamingSegment(page, '[data-application-ready="true"]');
  assert.equal(await readOverviewAttention(page), 1234);
  const shell = page.locator('[data-application-ready="true"]');
  await expect(shell.locator(".workspace-select summary")).toHaveText(
    "Switch workspace",
  );
  await expect(
    page.getByRole("dialog", { name: "Number details", exact: true }),
  ).toBeVisible();
});

test("Platform locators ignore a retained React streaming segment", async (t) => {
  const browser = await chromium.launch({
    executablePath: await browserPath(),
    headless: true,
  });
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 1280, height: 720 },
  });
  await page.setContent(`
    <div id="platform-shell">
      <aside>
        <span>W</span>
        <nav id="platform-navigation"><a href="#tenants" aria-current="page">Tenants</a></nav>
      </aside>
      <main id="platform-main">
        <header>Platform console</header>
        <section id="tenants">
          <table><tbody><tr><td><b>${tenantName}</b></td></tr></tbody></table>
        </section>
        <section id="capacity"><code>Fixture worker</code></section>
      </main>
    </div>
  `);
  await retainStreamingSegment(page, "#platform-shell");
  await t.test("the workspace cell is visible and unique", async () => {
    await platformTenantCell(page).waitFor();
  });
  await t.test(
    "main and sidebar content exclude the streamed copy",
    async () => {
      const main = page.getByRole("main");
      await expect(main.locator(":scope > header")).toHaveText(
        "Platform console",
      );
      await expect(main.locator("#capacity code")).toHaveCount(1);
      await expect(
        page.getByRole("complementary").getByText("W", { exact: true }),
      ).toBeVisible();
    },
  );
  await t.test(
    "the active navigation link is unique on desktop and phone",
    async () => {
      const link = platformTenantNavigation(page);
      await expect(link).toHaveAttribute("aria-current", "page");
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(link).toBeVisible();
      await expect(link).toHaveAttribute("aria-current", "page");
    },
  );
});

test("readHistory waits for the scroll event before inspecting rows under a fixed clock", async (t) => {
  const browser = await chromium.launch({
    executablePath: await browserPath(),
    headless: true,
  });
  t.after(() => browser.close());
  const page = await browser.newPage({
    viewport: { width: 820, height: 1_180 },
  });
  await page.clock.setFixedTime(new Date("2026-11-28T23:30:00.000Z"));
  await page.setContent(`
    <div id="history" style="height: 400px; overflow-y: auto;">
      <ol id="list" style="margin: 0; padding: 0; list-style: none;"></ol>
    </div>
  `);
  await page.evaluate(() => {
    const region = document.getElementById("history");
    const list = document.getElementById("list");
    const rowHeight = 50;
    const total = 50;
    const renderWindow = () => {
      const start = Math.max(0, Math.floor(region.scrollTop / rowHeight) - 2);
      const end = Math.min(
        total,
        Math.ceil((region.scrollTop + region.clientHeight) / rowHeight) + 2,
      );
      list.replaceChildren();
      if (start > 0) {
        const topSpace = document.createElement("li");
        topSpace.style.height = `${start * rowHeight}px`;
        list.append(topSpace);
      }
      for (let i = start; i < end; i++) {
        const li = document.createElement("li");
        li.dataset.messageId = `m-${i + 1}`;
        li.style.height = `${rowHeight}px`;
        li.textContent = `Slice Six message ${i + 1}`;
        list.append(li);
      }
      if (end < total) {
        const bottomSpace = document.createElement("li");
        bottomSpace.style.height = `${(total - end) * rowHeight}px`;
        list.append(bottomSpace);
      }
    };
    region.scrollTop = total * rowHeight;
    renderWindow();
    region.scrollTop = region.scrollHeight;
    region.addEventListener("scroll", renderWindow, { passive: true });
    // Simulate Playwright's fake-clock rAF timer firing ahead of Chromium's real scroll step.
    window.requestAnimationFrame = (cb) => {
      queueMicrotask(() => cb(performance.now()));
      return 1;
    };
  });
  const read = await readHistory(page.locator("#history"));
  assert.deepEqual(
    read.texts,
    Array.from({ length: 50 }, (_, index) => `Slice Six message ${index + 1}`),
  );
  assert.ok(read.mostInPage < 50);
});

// The first signed parent starts the disposable stores under its own deadline.
// The migrated schema is cloned before either parent seeds or opens a session.
const suffix = `${process.pid}-${Date.now()}`;
const pgName = `wasalx-mt-pg-${suffix}`;
const redisName = `wasalx-mt-redis-${suffix}`;
let stores;

test.after(async () => {
  if (!stores) return;
  const cleanup = await Promise.allSettled(
    [redisName, pgName].map(async (name) => {
      await command("docker", ["rm", "-f", name], true);
      const result = await boundedCommand("docker", [
        "container",
        "inspect",
        name,
      ]);
      assert.ok(
        result.code !== 0 && /no such (object|container)/iu.test(result.output),
        `Owned test container cleanup unverified: ${name}`,
      );
    }),
  );
  const failures = cleanup
    .filter((result) => result.status === "rejected")
    .map((result) => result.reason);
  if (failures.length)
    throw new AggregateError(failures, "Owned test container cleanup failed");
});

async function startTenantStores() {
  const postgresImage = fixtureImage(
    "WASALX_CI_POSTGRES_IMAGE",
    "postgres:17.12-alpine3.23@sha256:57a828ad76b719bbed499fc30f71754bbe37d78c8c4c990a1a2096380b8d7ca5",
  );
  const redisImage = fixtureImage(
    "WASALX_CI_REDIS_IMAGE",
    "redis:8.12.2-alpine@sha256:7c001f908c1ff6b7cb87fabf75dce17abea4de0f4a4a1e26d94a43a7c2a4ddb2",
  );
  const redisWasPresent = await succeeds("docker", [
    "image",
    "inspect",
    redisImage,
  ]);
  if (!redisWasPresent) {
    assert.equal(
      fixtureNetwork(),
      null,
      "preload the pinned Redis image before offline CI",
    );
    await command("docker", ["pull", redisImage]);
  }
  await command("docker", [
    "run",
    "--detach",
    "--rm",
    "--name",
    pgName,
    "--tmpfs",
    "/var/lib/postgresql/data:rw,size=512m",
    "--tmpfs",
    "/tmp:rw,size=64m",
    ...fixtureNetworkArgs(5432, await freePort()),
    "-e",
    "POSTGRES_DB=wasalx",
    "-e",
    "POSTGRES_USER=wasalx",
    "-e",
    "POSTGRES_PASSWORD=wasalx-local-admin",
    ...roleEnvironment().flatMap(([name, value]) => ["-e", `${name}=${value}`]),
    "-v",
    `${root}/infra/docker/postgres/init-app-role.sh:/docker-entrypoint-initdb.d/10-app-role.sh:ro`,
    postgresImage,
    "postgres",
    "-c",
    "fsync=off",
    "-c",
    "synchronous_commit=off",
    "-c",
    "full_page_writes=off",
  ]);
  await command("docker", [
    "run",
    "--detach",
    "--rm",
    "--name",
    redisName,
    "--tmpfs",
    "/data:rw,size=64m",
    ...fixtureNetworkArgs(6379, await freePort()),
    redisImage,
    "redis-server",
    "--appendonly",
    "no",
    "--save",
    "",
  ]);
  const postgresPort = await publishedPort(pgName, 5432);
  const redisPort = await publishedPort(redisName, 6379);

  const adminOrigin = `postgresql://wasalx:wasalx-local-admin@127.0.0.1:${postgresPort}`;
  await waitFor(async () => {
    const client = new Client({ connectionString: `${adminOrigin}/postgres` });
    try {
      await client.connect();
      await client.query("SELECT 1");
      return true;
    } catch {
      return false;
    } finally {
      await client.end().catch(() => undefined);
    }
  }, "PostgreSQL");
  await runProcess(
    process.execPath,
    [
      "services/control-api/dist/cli.js",
      "migrate",
      "--path",
      "services/control-api/migrations",
    ],
    {
      DATABASE_ADMIN_URL: `${adminOrigin}/wasalx`,
    },
  );

  const maintenance = new Client({
    connectionString: `${adminOrigin}/postgres`,
  });
  await maintenance.connect();
  try {
    await maintenance.query("CREATE DATABASE wasalx_sessions TEMPLATE wasalx");
  } finally {
    await maintenance.end();
  }
  return {
    postgresPort,
    redisPort,
    adminOrigin,
    images: { postgresImage, redisImage, redisPulled: !redisWasPresent },
  };
}

async function withSignedTenantFixture(t, { database, redisDb }, run) {
  const started = performance.now();
  stores ??= startTenantStores();
  const { postgresPort, redisPort, adminOrigin, images } = await stores;
  const adminUrl = `${adminOrigin}/${database}`;
  const runtimeRole = (user, password) =>
    `postgresql://${user}:${password}@127.0.0.1:${postgresPort}/${database}`;
  const appUrl = runtimeRole("wasalx_runtime", "wasalx-local-app");
  const redisUrl = `redis://127.0.0.1:${redisPort}/${redisDb}`;
  const resources = {
    browser: undefined,
    control: undefined,
    portal: undefined,
    identity: undefined,
    admin: undefined,
    redis: undefined,
    meta: undefined,
  };
  const failures = [];
  try {
    resources.admin = new Client({ connectionString: adminUrl });
    await resources.admin.connect();
    assert.equal(
      (
        await resources.admin.query(
          "SELECT current_setting('fsync') || '|' || current_setting('synchronous_commit') || '|' || current_setting('full_page_writes') AS settings",
        )
      ).rows[0].settings,
      "off|off|off",
      "Disposable PostgreSQL durability settings must be effective",
    );
    resources.redis = new Redis(redisUrl);
    assert.equal(
      await resources.redis.dbsize(),
      0,
      "Signed journeys require an empty Redis database",
    );
    await seed(resources.admin);

    resources.identity = await IdentityServer.start();
    resources.meta = await startSliceSixMetaProvider();
    const controlPort =
      process.env.WASALX_E2E_CONTROL_PORT ?? (await freePort());
    const portalPort = process.env.WASALX_E2E_PORTAL_PORT ?? (await freePort());
    const controlOrigin = `http://127.0.0.1:${controlPort}`;
    const portalOrigin = `http://127.0.0.1:${portalPort}`;
    resources.control = start(
      "control-api",
      process.execPath,
      [
        "--import",
        "./tests/support/notion-token-provider.fixture.mjs",
        "services/control-api/dist/cli.js",
        "serve",
      ],
      {
        NODE_ENV: "development",
        PORT: String(controlPort),
        DATABASE_URL: appUrl,
        DATABASE_POOL_SIZE: "4",
        WAHA_OPERATOR_DATABASE_URL: appUrl,
        SECRET_CLEANUP_DATABASE_URL: appUrl,
        META_GRAPH_VERSION: "v24.0",
        // Group operations have no recipient; every Graph request here is bound to the loopback provider.
        META_GRAPH_BASE_URL: resources.meta.origin,
        NODE_EXTRA_CA_CERTS: resources.meta.ca,
        WASALX_TEST_RECIPIENT_ALLOWLIST: "*",
        REDIS_URL: redisUrl,
        WORKER_JOB_JWT_SECRET: "test-worker-secret-value-at-least-32-bytes",
        SECRET_SIDECAR_URL: resources.identity.origin,
        SECRET_SIDECAR_TOKEN: "test-read-token",
        SECRET_SIDECAR_WRITE_TOKEN: "test-write-token",
        OIDC_ISSUER: resources.identity.origin,
        OIDC_AUDIENCE: "wasalx-control-api",
        OIDC_JWKS_URI: `${resources.identity.origin}/jwks`,
        CLIENT_ROUTING_EXTERNAL_CONNECTORS_ENABLED: "true",
        PUBLIC_PORTAL_BASE_URL: portalOrigin,
        NOTION_OAUTH_CLIENT_ID: "synthetic-notion-client",
        NOTION_OAUTH_CLIENT_SECRET_REFERENCE: notionClientReference,
        OTEL_SDK_DISABLED: "true",
      },
    );
    await waitHttp(
      `${controlOrigin}/health/ready`,
      "control API",
      resources.control,
    );
    resources.portal = start(
      "portal",
      process.execPath,
      [
        "node_modules/vinext/dist/cli.js",
        "start",
        "--hostname",
        "127.0.0.1",
        "-p",
        String(portalPort),
      ],
      {
        NODE_ENV: "production",
        WASALX_ENVIRONMENT: "local-full",
        PORTAL_DATA_BACKEND: "control-plane",
        CONTROL_API_URL: controlOrigin,
        PORTAL_SESSION_REDIS_URL: redisUrl,
        PORTAL_SESSION_SECRET: "test-portal-session-secret-at-least-32-bytes",
        PORTAL_COOKIE_SECURE: "false",
        PORTAL_PUBLIC_ORIGIN: portalOrigin,
        OIDC_ISSUER: resources.identity.origin,
        OIDC_CLIENT_ID: "wasalx-portal",
        OIDC_AUTHORIZATION_ENDPOINT: `${resources.identity.origin}/authorize`,
        OIDC_TOKEN_ENDPOINT: `${resources.identity.origin}/token`,
        OIDC_END_SESSION_ENDPOINT: `${resources.identity.origin}/protocol/openid-connect/logout`,
        OIDC_JWKS_URI: `${resources.identity.origin}/jwks`,
        OIDC_REDIRECT_URI: `${portalOrigin}/auth/callback`,
        OTEL_SDK_DISABLED: "true",
        WRANGLER_LOG_PATH: `/tmp/wasalx-mt-${suffix}-${database}.log`,
        MINIFLARE_REGISTRY_PATH: `/tmp/wasalx-mt-${suffix}-${database}-registry`,
      },
    );
    await waitHttp(`${portalOrigin}/api/health`, "portal", resources.portal);
    resources.browser = await chromium.launch({
      executablePath: await browserPath(),
      headless: true,
    });

    const ready = performance.now();
    t.diagnostic(
      `Signed tenant fixture ready in ${Math.round(ready - started)} ms`,
    );
    await run({
      resources,
      portalOrigin,
      controlOrigin,
      redisUrl,
      runtimeRole,
      adminUrl,
      appUrl,
      images,
    });
    t.diagnostic(
      `Signed tenant journeys completed in ${Math.round(performance.now() - ready)} ms`,
    );
  } catch (error) {
    failures.push(error);
  } finally {
    await resources.browser?.close().catch(() => undefined);
    await resources.redis?.quit().catch(() => undefined);
    await resources.admin?.end().catch(() => undefined);
    await stop(resources.portal);
    await stop(resources.control);
    await resources.identity?.close().catch(() => undefined);
    await resources.meta?.close().catch((error) => failures.push(error));
  }
  if (failures.length) {
    for (const failure of failures)
      process.stderr.write(`${failure?.stack ?? String(failure)}\n`);
    throw new AggregateError(
      failures,
      "Multitenant test or owned cleanup failed; inspect each cause",
    );
  }
}

test(
  "one OIDC subject switches between isolated tenant sessions fail closed",
  { timeout: 240_000 },
  async (t) => {
    await withSignedTenantFixture(
      t,
      { database: "wasalx_sessions", redisDb: 1 },
      async ({ resources, portalOrigin, controlOrigin, redisUrl, images }) => {
        await t.test(
          "identity fixture returns a generic error when its handler fails",
          async (t) => {
            t.mock.method(resources.identity, "handle", async () => {
              throw new Error("Synthetic identity fixture failure");
            });
            const response = await fetch(
              `${resources.identity.origin}/health`,
              {
                signal: AbortSignal.timeout(5_000),
              },
            );
            assert.equal(response.status, 500);
            assert.equal(await response.text(), "Internal Server Error");
          },
        );
        const context = await resources.browser.newContext();
        const page = await context.newPage();

        await waitForApplication(page, resources, () =>
          page.goto(
            `${portalOrigin}/auth/login?tenant_id=${tenantA}&return_to=/app`,
          ),
        );
        await page
          .getByRole("navigation", { name: "Main navigation" })
          .getByRole("link", { name: /Channels/u })
          .click();
        await assertWorkspace(
          page,
          "Tenant Alpha",
          "ALPHA-ONLY-CONNECTION",
          "BETA-ONLY-CONNECTION",
        );
        await expectCatalogTotals(page, "en", 2);
        const sessionA = await portalSession(
          context,
          resources.redis,
          portalOrigin,
        );
        assert.equal(sessionA.value.tenantId, tenantA);
        const workspacesA = await context.request.get(
          `${portalOrigin}/api/workspaces`,
        );
        assert.equal(workspacesA.status(), 200);
        assert.equal(
          workspacesA.headers()["cache-control"],
          "private, no-store",
        );
        await assertWorkspacePicker(
          t,
          resources.browser,
          context,
          portalOrigin,
          tenantA,
          tenantB,
        );

        await openAccountPage(page);
        await page.setViewportSize({ width: 390, height: 844 });
        const shell = page.locator('[data-application-ready="true"]');
        const workspaceSwitcher = shell.locator(".workspace-switcher");
        const workspaceSwitch =
          workspaceSwitcher.getByLabel("Switch workspace");
        const workspaceDetails = workspaceSwitcher.locator(".workspace-select");
        const betaWorkspace = workspaceDetails.getByRole("button", {
          name: "Tenant Beta",
          exact: true,
        });
        await pressWhenReady(workspaceSwitch, "Enter");
        assert.notEqual(await workspaceDetails.getAttribute("open"), null);
        await page.keyboard.press("Tab");
        await page.waitForFunction(() =>
          document.activeElement?.textContent?.includes("Tenant Beta"),
        );
        assert.equal(
          await betaWorkspace.evaluate(
            (element) => element === document.activeElement,
          ),
          true,
        );
        await page.keyboard.press("Escape");
        assert.equal(await workspaceDetails.getAttribute("open"), null);
        assert.equal(
          await workspaceSwitch.evaluate(
            (element) => element === document.activeElement,
          ),
          true,
        );
        await page.keyboard.press("Enter");
        const workspaceGeometry = await workspaceSwitcher.evaluate(
          (element) => ({
            right: element.getBoundingClientRect().right,
            viewport: document.documentElement.clientWidth,
            scrollWidth: document.documentElement.scrollWidth,
          }),
        );
        assert.ok(workspaceGeometry.right <= workspaceGeometry.viewport);
        assert.equal(workspaceGeometry.scrollWidth, workspaceGeometry.viewport);
        await page.keyboard.press("Tab");
        await page.keyboard.press("Enter");
        await assertWorkspace(
          page,
          "Tenant Beta",
          "BETA-ONLY-CONNECTION",
          "ALPHA-ONLY-CONNECTION",
        );
        await expectCatalogTotals(page, "en", 1);
        const sessionB = await portalSession(
          context,
          resources.redis,
          portalOrigin,
        );
        assert.notEqual(sessionB.id, sessionA.id);
        assert.equal(sessionB.value.tenantId, tenantB);
        assert.equal(
          await resources.redis.exists(`wasalx:portal:session:${sessionA.id}`),
          0,
        );

        await waitForApplication(page, resources, () =>
          page.goto(
            `${portalOrigin}/app?view=connections&connection=${connectionA}`,
          ),
        );
        // The number page is open, so the workspace name is read once it closes.
        await assertWorkspaceNumbers(
          page,
          "BETA-ONLY-CONNECTION",
          "ALPHA-ONLY-CONNECTION",
        );
        const foreignRead = await context.request.get(
          `${portalOrigin}/api/connections/${connectionA}`,
        );
        if (foreignRead.status() !== 404) {
          const direct = await context.request.get(
            `${controlOrigin}/v1/connections/${connectionA}`,
            {
              headers: {
                authorization: `Bearer ${sessionB.value.accessToken}`,
                "x-wasalx-tenant-id": tenantB,
              },
            },
          );
          process.stderr.write(
            `${JSON.stringify({ foreignRead: { status: foreignRead.status(), body: await foreignRead.text() }, direct: { status: direct.status(), body: await direct.text() } })}\n`,
          );
          process.stderr.write(
            `control-api:\n${resources.control.logs()}\nportal:\n${resources.portal.logs()}\n`,
          );
        }
        assert.equal(foreignRead.status(), 404);
        const foreignMutation = await page.evaluate(
          async ({ id, csrf }) => {
            const response = await fetch(`/api/connections/${id}/restart`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-wasalx-csrf": csrf,
                "idempotency-key": crypto.randomUUID(),
              },
              body: "{}",
            });
            return response.status;
          },
          { id: connectionA, csrf: sessionB.value.csrfToken },
        );
        assert.equal(foreignMutation, 404);
        assert.equal(
          (
            await context.request.get(
              `${portalOrigin}/api/connections/${connectionB}`,
            )
          ).status(),
          200,
        );
        const foreignDetail = page.getByRole("dialog", {
          name: "Number details",
        });
        await foreignDetail.getByRole("alert").waitFor();
        await foreignDetail.getByRole("button", { name: "Channels" }).click();
        await foreignDetail.waitFor({ state: "detached" });
        await page.setViewportSize({ width: 1280, height: 720 });
        await openAccountPage(page);
        await assertWorkspaceName(page, "Tenant Beta");

        const authorizationCount = resources.identity.authorizations.length;
        const providerSession =
          resources.identity.authorizations.at(-1).sessionId;
        // Listen before the sign-out click so the fresh login's callback and workspace check are captured.
        await waitForApplication(page, resources, async () => {
          await page.getByRole("button", { name: "Sign out" }).click();
          await waitFor(
            () => resources.identity.logouts.length === 1,
            "identity-provider logout",
          );
        });
        const logoutUrl = resources.identity.logouts[0].url;
        assert.equal(logoutUrl.searchParams.get("client_id"), "wasalx-portal");
        assert.equal(
          logoutUrl.searchParams.get("post_logout_redirect_uri"),
          `${portalOrigin}/app`,
        );
        assert.equal(resources.identity.logouts[0].sessionId, providerSession);
        await waitFor(
          () =>
            resources.redis
              .exists(`wasalx:portal:session:${sessionB.id}`)
              .then((value) => value === 0),
          "logout deletion",
        );
        assert.equal(
          resources.identity.authorizations.length,
          authorizationCount + 1,
        );
        assert.equal(
          resources.identity.authorizations.at(-1).hadSession,
          false,
        );
        assert.notEqual(
          resources.identity.authorizations.at(-1).sessionId,
          providerSession,
        );
        const sessionAfterLogout = await portalSession(
          context,
          resources.redis,
          portalOrigin,
        );
        assert.notEqual(sessionAfterLogout.id, sessionB.id);
        // Close the polling SPA before the controlled token-grant barriers below.
        await page.close();
        await assertBackchannelBoundary(
          resources,
          context,
          sessionAfterLogout,
          portalOrigin,
          {
            NODE_ENV: "production",
            WASALX_ENVIRONMENT: "local-full",
            PORTAL_DATA_BACKEND: "control-plane",
            CONTROL_API_URL: controlOrigin,
            PORTAL_SESSION_REDIS_URL: redisUrl,
            PORTAL_SESSION_SECRET:
              "test-portal-session-secret-at-least-32-bytes",
            PORTAL_COOKIE_SECURE: "false",
            PORTAL_PUBLIC_ORIGIN: "https://portal.wasalx.test",
            OIDC_ISSUER: resources.identity.origin,
            OIDC_CLIENT_ID: "wasalx-portal",
            OIDC_AUTHORIZATION_ENDPOINT: `${resources.identity.origin}/authorize`,
            OIDC_TOKEN_ENDPOINT: `${resources.identity.origin}/token`,
            OIDC_JWKS_URI: `${resources.identity.origin}/jwks`,
            OIDC_REDIRECT_URI: "https://portal.wasalx.test/auth/callback",
          },
        );
        await context.close();
        await assertSignedSessionJourneys(
          t,
          resources,
          portalOrigin,
          tenantA,
          tenantB,
          portalSession,
          (page, action) => waitForApplication(page, resources, action),
        );

        process.stdout.write(
          `${JSON.stringify({ ...images, sessionRotated: true, oldSessionDeleted: true })}\n`,
        );
      },
    );
  },
);

test(
  "signed tenant routes enforce role and workspace boundaries",
  { timeout: 240_000 },
  async (t) => {
    await withSignedTenantFixture(
      t,
      { database: "wasalx", redisDb: 0 },
      async ({
        resources,
        portalOrigin,
        controlOrigin,
        runtimeRole,
        adminUrl,
        appUrl,
      }) => {
        await assertSliceOneRoutes(resources, portalOrigin);
        await assertSignedTeamRoutes(t, resources, portalOrigin);
        await assertSignedTeamBrowserJourneys(
          t,
          resources,
          portalOrigin,
          tenantA,
          "30000000-0000-4000-8000-000000000003",
        );
        await assertSliceFourWorkflowWrites(t, resources, portalOrigin);
        await assertSignedMetaCostAccess(
          t,
          resources,
          portalOrigin,
          controlOrigin,
          {
            portalSession,
            tenantId: tenantB,
            foreignTenantId: tenantA,
            readEffects: () =>
              tenantWriteEvidence(resources.admin, [
                "audit_events",
                "meta_messaging_accounts",
              ]),
          },
        );
        const rolePasswords = Object.fromEntries(roleEnvironment());
        await assertSignedMetaCostIsolation(t, resources, portalOrigin, {
          portalSession,
          tenantId: tenantB,
          scenario: {
            adminUrl,
            appUrl,
            workerConfig: {
              connectionString: runtimeRole(
                "wasalx_connector_worker_runtime",
                rolePasswords.WASALX_CONNECTOR_WORKER_DB_PASSWORD,
              ),
              options: "-c role=wasalx_connector_worker",
            },
            platformOperationsUrl: runtimeRole(
              "wasalx_platform_operations_runtime",
              rolePasswords.WASALX_PLATFORM_OPERATIONS_DB_PASSWORD,
            ),
          },
        });
        await assertSignedSliceSixRoutes(t, resources, portalOrigin);
        await assertSignedReviewSummary(
          t,
          resources,
          portalOrigin,
          tenantA,
          connectionA,
          "30000000-0000-4000-8000-000000000003",
        );
        await assertSignedReviewPaging(
          t,
          resources,
          portalOrigin,
          tenantA,
          connectionA,
        );
        await assertSignedWorkspaceAccessPaging(
          t,
          resources,
          portalOrigin,
          tenantB,
          "30000000-0000-4000-8000-000000000003",
        );
        await assertWorkspacePaging(resources, portalOrigin);
      },
    );
  },
);

const diagnosedPaths = new Set(["/auth/callback", "/api/workspaces"]);
// Query strings can carry OIDC codes or state, so diagnostics print paths and parameter names only.
const safeUrl = (value) => {
  try {
    const url = new URL(value);
    return `${url.origin}${url.pathname}${[...url.searchParams.keys()].map((key) => `[${key}]`).join("")}`;
  } catch {
    return "unparsable";
  }
};
const safeText = (value) =>
  value
    .replace(/https?:\/\/\S+/gu, safeUrl)
    .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/gu, "[jwt]")
    .replace(/\bBearer\s+\S+/giu, "Bearer [redacted]")
    .replace(
      /\b(\w*(?:token|code|secret|cookie|session|password)\w*)("?\s*[:=]\s*"?)[^\s",;&}]+/giu,
      "$1$2[redacted]",
    )
    .slice(0, 300);
for (const leak of [
  "access_token=LEAK",
  "id_token: LEAK",
  '{"refresh_token":"LEAK","code":"LEAK"}',
  "Bearer LEAK",
  "eyJhbGciOi.eyJzdWIiOi.LEAK-sig",
  "http://x/auth/callback?code=LEAK",
  "cookie: wasalx_session=LEAK",
])
  assert.doesNotMatch(
    safeText(leak),
    /LEAK/u,
    "diagnostics must redact credentials",
  );

async function waitForApplication(page, resources, start) {
  const started = Date.now();
  const events = [];
  const consoleErrors = [];
  let transient = false;
  const onResponse = (response) => {
    const { pathname } = new URL(response.url());
    if (!diagnosedPaths.has(pathname)) return;
    transient ||= response.status() >= 500;
    events.push(
      `${response.request().method()} ${pathname} ${response.status()} at +${Date.now() - started}ms`,
    );
  };
  const onFailed = (request) => {
    const { pathname } = new URL(request.url());
    if (!diagnosedPaths.has(pathname)) return;
    transient = true;
    events.push(
      `${request.method()} ${pathname} failed (${request.failure()?.errorText}) at +${Date.now() - started}ms`,
    );
  };
  const onConsole = (message) => {
    if (message.type() === "error")
      consoleErrors.push(safeText(message.text()));
  };
  const report = (extra) =>
    JSON.stringify({
      url: safeUrl(page.url()),
      elapsedMs: Date.now() - started,
      ...extra,
      events,
      consoleErrors,
    });
  page.on("response", onResponse);
  page.on("requestfailed", onFailed);
  page.on("console", onConsole);
  try {
    await start?.();
    await page.waitForSelector('[data-application-ready="true"]');
    // A retry can rescue a transient shell check; print it anyway so the cause stays on record.
    if (transient)
      process.stderr.write(`SHELL_CHECK_TRANSIENT ${report({})}\n`);
  } catch (error) {
    const shell = await page
      .locator("[data-shell-validation]")
      .filter({ visible: true })
      .getAttribute("data-shell-validation", { timeout: 1_000 })
      .catch(() => "absent");
    process.stderr.write(
      `SHELL_READINESS_TIMEOUT ${report({ shellValidation: shell })}\n`,
    );
    process.stderr.write(
      `control-api:\n${resources.control.logs()}\nportal:\n${resources.portal.logs()}\n`,
    );
    throw error;
  } finally {
    page.off("response", onResponse);
    page.off("requestfailed", onFailed);
    page.off("console", onConsole);
  }
}

async function assertWorkspaceNumbers(page, visible, hidden) {
  const connections = await waitForTenantView(page, "connections");
  await assert.doesNotReject(() =>
    connections.getByText(visible, { exact: true }).first().waitFor(),
  );
  assert.equal(await page.getByText(hidden, { exact: true }).count(), 0);
  return connections;
}

async function assertWorkspaceName(page, workspace) {
  const identity = page.locator(
    '[data-application-ready="true"] .workspace-identity',
  );
  await assert.doesNotReject(() =>
    identity.getByText(workspace, { exact: true }).waitFor(),
  );
}

async function assertWorkspace(page, workspace, visible, hidden) {
  const connections = await assertWorkspaceNumbers(page, visible, hidden);
  // On a phone a place with its own button keeps the account on Home, so read the workspace name at desktop width.
  const viewport = page.viewportSize();
  await page.setViewportSize({ width: 1280, height: 720 });
  await openAccountPage(page);
  await assertWorkspaceName(page, workspace);
  await page.goBack();
  await page.setViewportSize(viewport);
  await connections.getByText(visible, { exact: true }).first().waitFor();
}

async function portalSession(context, redis, origin) {
  const cookie = (await context.cookies(origin)).find(
    ({ name }) => name === "wasalx_session",
  );
  assert.ok(cookie?.value);
  const raw = await redis.get(`wasalx:portal:session:${cookie.value}`);
  assert.ok(raw);
  return { id: cookie.value, value: JSON.parse(raw) };
}

async function assertSliceOneRoutes({ admin, browser, redis }, origin) {
  const caseId = randomUUID(),
    olderId = randomUUID();
  const groupId = randomUUID(),
    familyId = randomUUID(),
    ruleId = randomUUID(),
    bindingId = randomUUID();
  const ownerId = "30000000-0000-4000-8000-000000000003";
  await admin.query(
    `INSERT INTO whatsapp_groups (id,tenant_id,connection_id,external_group_id,display_name)
    VALUES ($1,$2,$3,'fixture-0027@example.test','Case fixture group')`,
    [groupId, tenantB, connectionB],
  );
  await admin.query(
    "INSERT INTO rule_families (id,tenant_id,name,created_by) VALUES ($1,$2,'Case fixture rules',$3)",
    [familyId, tenantB, ownerId],
  );
  await admin.query(
    `INSERT INTO rule_sets (id,tenant_id,family_id,name,version,state,revision,snapshot_sha256,created_by)
    VALUES ($1,$2,$3,'Case fixture rules',1,'DRAFT',1,repeat('0',64),$4)`,
    [ruleId, tenantB, familyId, ownerId],
  );
  await admin.query(
    `INSERT INTO group_bindings (id,tenant_id,whatsapp_group_id,rule_set_id,zammad_group_id,
    default_priority,assignment_mode,acknowledgement_template,agent_prefix,retention_days,state)
    VALUES ($1,$2,$3,$4,'2','normal','zammad_auto','Case {{reference}}','Agent:',30,'PAUSED')`,
    [bindingId, tenantB, groupId, ruleId],
  );
  await admin.query(
    `INSERT INTO case_correlations (id,tenant_id,group_binding_id,normalized_reference,
    zammad_ticket_id,zammad_ticket_number,state,version,updated_at)
    VALUES ($1,$3,$4,'QA-NEW','42','1042','OPEN',2,'2026-11-28T23:30:00Z'),
           ($2,$3,$4,'QA-OLDER','41','1041','OPEN',1,'2026-11-28T23:00:00Z')`,
    [caseId, olderId, tenantB, bindingId],
  );

  const cases = "/api/cases";
  const openCase = `${cases}/${caseId}/open`;
  const detach = `${cases}/${caseId}/detach`;
  const detachBody = { expectedVersion: 1, confirmation: "START_NEW_CASE" };
  const routing = "/api/client-routing";
  const appPath = (path) => `${origin}${path}`;
  for (const role of ["tenant_owner", "supervisor", "agent", "auditor"]) {
    assert.equal(
      (
        await admin.query(
          "UPDATE tenant_memberships SET role=$1 WHERE tenant_id=$2 AND user_id=$3",
          [role, tenantB, ownerId],
        )
      ).rowCount,
      1,
    );
    for (const locale of ["en", "ar"]) {
      const context = await browser.newContext();
      try {
        await context.addCookies([
          { name: "wasalx_locale", value: locale, url: origin },
        ]);
        const login = await context.request.get(
          appPath(`/auth/login?tenant_id=${tenantB}&return_to=/app`),
        );
        assert.equal(
          login.status(),
          200,
          `${locale} ${role} synthetic OIDC sign-in`,
        );
        assert.match(
          await login.text(),
          new RegExp(`<html[^>]*lang="${locale}"`, "u"),
        );
        const { value: session } = await portalSession(context, redis, origin);
        assert.equal(session.tenantId, tenantB);
        assert.equal(session.role, role);
        const get = (path) =>
          context.request.get(appPath(path), { maxRedirects: 0 });
        const post = (path, data = {}) =>
          context.request.post(appPath(path), {
            headers: {
              origin,
              "content-type": "application/json",
              "x-wasalx-csrf": session.csrfToken,
              "idempotency-key": randomUUID(),
            },
            data,
          });
        const denied = async (response, path, permission) => {
          assert.equal(response.status(), 403, `${locale} ${role} ${path}`);
          assert.deepEqual(await response.json(), {
            error: `Role ${role} lacks ${permission}`,
          });
        };
        if (role === "tenant_owner") {
          const malformed = await post("/api/inbox", '{"operation":');
          assert.equal(malformed.status(), 400);
          assert.deepEqual(await malformed.json(), {
            error: "Invalid workspace request",
          });
          assert.equal(
            (
              await post("/api/inbox", { operation: "LIST", input: [] })
            ).status(),
            400,
          );
          const list = await get(`${cases}?limit=1`);
          assert.equal(list.status(), 200);
          assert.deepEqual(
            (await list.json()).map(({ id }) => id),
            [caseId],
          );
          const older = await get(`${cases}?limit=1&before=${caseId}`);
          assert.equal(older.status(), 200);
          assert.deepEqual(
            (await older.json()).map(({ id }) => id),
            [olderId],
          );
          const end = await get(`${cases}?limit=200&before=${olderId}`);
          assert.equal(end.status(), 200);
          assert.deepEqual(await end.json(), []);
          assert.equal((await get(`${cases}?limit=201`)).status(), 400);
          const opened = await get(openCase);
          assert.equal(opened.status(), 303);
          assert.equal(
            opened.headers().location,
            appPath("/app?view=inbox&ticket=1042"),
          );
          const stale = await post(detach, detachBody);
          assert.equal(stale.status(), 409);
          if (locale === "en") {
            await assertConnectionLifecycleRace(admin, context, origin);
            await assertConnectionPagination(admin, context, origin);
          } else {
            await readPagedConnection(context, origin, locale);
          }
          continue;
        }

        if (role === "supervisor") {
          const page = await context.newPage();
          for (const viewport of [
            { width: 1440, height: 1000 },
            { width: 390, height: 844 },
          ]) {
            await page.setViewportSize(viewport);
            const destination = await page.goto(appPath(openCase), {
              waitUntil: "domcontentloaded",
            });
            assert.equal(destination?.status(), 200);
            const redirect = await destination
              .request()
              .redirectedFrom()
              ?.response();
            assert.equal(redirect?.url(), appPath(openCase));
            assert.equal(redirect?.status(), 303);
            assert.equal(page.url(), appPath("/app?view=inbox&ticket=1042"));
            await page
              .getByRole("heading", {
                level: 1,
                name: locale === "ar" ? "الوارد" : "Inbox",
                exact: true,
              })
              .waitFor();
          }
          await page.close();
        }

        const mailboxSaveInput = {
          mailbox_id: "11",
          operation_id: randomUUID(),
          expected_version: "1",
        };
        if (role !== "auditor") {
          const mailboxSave = await post("/api/inbox", {
            operation: "MAILBOX_SAVE",
            input: mailboxSaveInput,
          });
          assert.equal(
            mailboxSave.status(),
            403,
            `${locale} ${role} Inbox MAILBOX_SAVE`,
          );
          assert.match(
            (await mailboxSave.json()).error,
            /Customer email administration is unavailable/u,
          );
        }

        assert.equal((await get(`${routing}/catalog?limit=25`)).status(), 200);
        const connection = `/api/connections/${connectionB}`;
        const readable = await get(connection);
        assert.equal(readable.status(), 200);
        assert.equal((await readable.json()).id, connectionB);
        for (const [path, permission, data] of [
          [
            "/api/connections",
            "connection:write",
            {
              provider: "WAHA",
              name: "Denied linked device",
              engine: "GOWS",
              disclosureAccepted: true,
              disclosureVersion: "2026-08-09",
            },
          ],
          [`${connection}/restart`, "connection:write", {}],
          [
            `${connection}/disconnect`,
            "connection:disconnect",
            { confirmation: "DISCONNECT" },
          ],
          [
            "/api/connections",
            "connection:write",
            {
              provider: "META",
              name: "Denied official number",
              accessToken: "synthetic-meta-credential",
              phoneNumberId: "12025550150",
              wabaId: "12025550151",
            },
          ],
          [
            `${routing}/integrations/credential`,
            "bot:write",
            {
              provider: "ZOHO",
              displayName: "Denied data service",
              authScheme: "BEARER",
              credential: "synthetic-data-credential",
              integrationId: null,
              expectedRevision: null,
            },
          ],
          [`${routing}/integrations/notion/start`, "bot:write", {}],
        ]) {
          const before = await connectionWriteEvidence(admin);
          const response = await post(path, data);
          const after = await connectionWriteEvidence(admin);
          await denied(response, path, permission);
          assert.deepEqual(
            after,
            before,
            `${locale} ${role} ${path} wrote tenant state`,
          );
        }
        const signup = "/api/connections/meta/signup/attempts";
        const beforeSignup = await connectionWriteEvidence(admin);
        const signupResponse = await post(signup, {
          name: "Denied Meta signup",
          payerMode: "CUSTOMER",
          idempotencyKey: randomUUID(),
        });
        const afterSignup = await connectionWriteEvidence(admin);
        assert.equal(
          signupResponse.status(),
          403,
          `${locale} ${role} ${signup}`,
        );
        assert.deepEqual(
          afterSignup,
          beforeSignup,
          `${locale} ${role} ${signup} wrote tenant state`,
        );
        for (const path of [
          routing,
          `${routing}/${caseId}/activate`,
          `${routing}/sources/directory/sync`,
          `${routing}/${caseId}/sources/directory/qualify`,
          `${routing}/integrations/${caseId}/test`,
        ]) {
          await denied(await post(path), path, "bot:write");
        }
        if (role === "agent") {
          await denied(await get(cases), cases, "case:read");
          await denied(await get(openCase), openCase, "case:read");
        }
        if (role === "agent" || role === "auditor") {
          await denied(await post(detach, detachBody), detach, "case:detach");
        }
        if (role === "auditor") {
          const list = await get(cases);
          assert.equal(list.status(), 200);
          assert.ok((await list.json()).some(({ id }) => id === caseId));
          await denied(await get(openCase), openCase, "ticket:read");
          for (const [operation, input] of [
            ["LIST", { limit: 50 }],
            ["SHOW", { ticket_id: "42" }],
            ["ARTICLES", { ticket_id: "42" }],
            ["ARTICLE_CONTENT", { ticket_id: "42", article_id: "1" }],
            [
              "REPLY",
              {
                ticket_id: "42",
                operation_id: randomUUID(),
                body: "Synthetic reply",
                internal: true,
              },
            ],
            ["MAILBOX_SAVE", mailboxSaveInput],
          ]) {
            await denied(
              await post("/api/inbox", { operation, input }),
              `Inbox ${operation}`,
              "ticket:read",
            );
          }
          await denied(
            await post("/api/inbox/attachment", {
              ticket_id: "42",
              article_id: "1",
              attachment_id: "1",
            }),
            "Inbox attachment",
            "ticket:read",
          );
          const upload = "/api/inbox/upload";
          await denied(
            await context.request.post(appPath(upload), {
              headers: { origin, "x-wasalx-csrf": session.csrfToken },
              multipart: {
                operation: "TICKET_UPLOAD",
                input: JSON.stringify({
                  ticket_id: "42",
                  upload_cache_id: randomUUID(),
                }),
                file: {
                  name: "fixture.txt",
                  mimeType: "text/plain",
                  buffer: Buffer.from("Synthetic attachment"),
                },
              },
            }),
            upload,
            "ticket:write",
          );
          const command = `/api/bot-flows/conversations/${caseId}/command`;
          await denied(
            await post(command, { command: "CLOSE", expectedRevision: 1 }),
            command,
            "bot:operate",
          );
          const events = "/api/bot-flows/ticket-events";
          await denied(
            await post(events, { event: "reference_received" }),
            events,
            "bot:write",
          );
        }
      } finally {
        await context.close();
      }
    }
  }
}

async function assertSignedTeamRoutes(t, { admin, browser, redis }, origin) {
  const actor = "30000000-0000-4000-8000-000000000003";
  await t.test(
    "signed Team read follows both cursors beyond 200 rows to the final page",
    async () => {
      const updatedAt = "2026-11-28T00:30:00.000Z";
      const expiresAt = "2026-12-05T00:15:00.000Z";
      await admin.query(`
      INSERT INTO users (oidc_subject,email,display_name)
      SELECT 'team-page-'||n,'team-page-'||n||'@example.test','Team page '||lpad(n::text,3,'0')
        FROM generate_series(1,201) AS sequence(n)
    `);
      await admin.query(
        `
      INSERT INTO tenant_memberships (tenant_id,user_id,role,updated_at)
      SELECT $1,id,'agent',$2::timestamptz FROM users WHERE oidc_subject LIKE 'team-page-%'
    `,
        [tenantA, updatedAt],
      );
      await admin.query(
        `
      INSERT INTO tenant_invitations
        (id,tenant_id,email,role,token_hash,expires_at,invited_by,create_idempotency_key,create_request_sha256,created_at)
      SELECT ('23000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,$1,
             'paged-invite-'||n||'@example.test','agent',lpad(n::text,64,'0'),$2::timestamptz,$3,
             'team-page-'||n,lpad(n::text,64,'0'),$4::timestamptz
        FROM generate_series(1,201) AS sequence(n)
    `,
        [tenantA, expiresAt, actor, updatedAt],
      );
      const context = await browser.newContext();
      try {
        const login = await context.request.get(
          `${origin}/auth/login?tenant_id=${tenantA}&return_to=/app`,
        );
        assert.equal(login.status(), 200);
        const { value: session } = await portalSession(context, redis, origin);
        assert.equal(session.tenantId, tenantA);
        assert.equal(session.role, "tenant_owner");

        const response = await context.request.get(`${origin}/api/team`);
        assert.equal(response.status(), 200);
        const { members, invitations } = await response.json();
        assert.deepEqual(
          members.map(({ email }) => email),
          [
            "owner@example.test",
            ...Array.from(
              { length: 201 },
              (_, index) => `team-page-${index + 1}@example.test`,
            ),
          ],
        );
        assert.deepEqual(
          invitations.map(({ email }) => email),
          Array.from(
            { length: 201 },
            (_, index) => `paged-invite-${201 - index}@example.test`,
          ),
        );
        assert.equal(members.at(-1).updated_at, updatedAt);
        assert.equal(invitations.at(-1).expires_at, expiresAt);
      } finally {
        await context.close();
      }
    },
  );

  const {
    rows: [owner],
  } = await admin.query(
    "SELECT id,user_id,version FROM tenant_memberships WHERE tenant_id=$1 AND role='tenant_owner'",
    [tenantB],
  );
  const memberUser = randomUUID();
  await admin.query(
    "INSERT INTO users (id,oidc_subject,email,display_name) VALUES ($1,'team-member','team-member@example.test','Team Fixture Member')",
    [memberUser],
  );
  const {
    rows: [member],
  } = await admin.query(
    "INSERT INTO tenant_memberships (tenant_id,user_id,role) VALUES ($1,$2,'agent') RETURNING id,version",
    [tenantB, memberUser],
  );
  const { rows: pending } = await admin.query(
    `
    INSERT INTO tenant_invitations
      (tenant_id,email,role,token_hash,expires_at,invited_by,create_idempotency_key,create_request_sha256)
    VALUES ($1,'pending-owner@example.test','tenant_owner',$2,now()+interval '1 day',$4,'team-owner',$2),
           ($1,'pending-agent@example.test','agent',$3,now()+interval '1 day',$4,'team-agent',$3)
    RETURNING id,role,version
  `,
    [
      tenantB,
      createHash("sha256").update("pending-team-owner").digest("hex"),
      createHash("sha256").update("pending-team-agent").digest("hex"),
      owner.user_id,
    ],
  );
  const tables = [
    "tenant_memberships",
    "tenant_invitations",
    "tenant_invitation_email_outbox",
    "tenant_settings",
    "native_membership_projections",
    "audit_events",
  ];
  const readEffects = async () =>
    (
      await admin.query(
        `SELECT ${tables
          .map(
            (table) =>
              `(SELECT md5(COALESCE(jsonb_agg(to_jsonb(effect) ORDER BY to_jsonb(effect)), '[]')::text)
        FROM ${table} effect WHERE tenant_id=$1) AS ${table}`,
          )
          .join(",")}`,
        [tenantB],
      )
    ).rows[0];

  for (const role of ["tenant_admin", "supervisor", "agent", "auditor"]) {
    await t.test(
      `signed Team writes denied to ${role} leave tenant state unchanged`,
      async (subtest) => {
        assert.equal(
          (
            await admin.query(
              "UPDATE tenant_memberships SET role=$1 WHERE tenant_id=$2 AND user_id=$3",
              [role, tenantB, actor],
            )
          ).rowCount,
          1,
        );
        const context = await browser.newContext();
        try {
          const login = await context.request.get(
            `${origin}/auth/login?tenant_id=${tenantB}&return_to=/app`,
          );
          assert.equal(login.status(), 200);
          const { value: session } = await portalSession(
            context,
            redis,
            origin,
          );
          assert.equal(session.tenantId, tenantB);
          assert.equal(session.role, role);

          const adminRole = role === "tenant_admin";
          const target = adminRole ? owner : member;
          const invite = pending.find(
            ({ role }) => role === (adminRole ? "tenant_owner" : "agent"),
          );
          const invitations = "/api/team/invitations";
          const targetPath = `/api/team/members/${target.id}`;
          const access = "/api/team/workspace-access";
          const workspaceDenial =
            "Only a workspace owner can link native accounts";
          const ownerDenial =
            "Tenant administrators cannot change owner access";
          const writes = [
            [
              "POST",
              invitations,
              "team:invite",
              {
                email: "denied-invite@example.test",
                role: invite.role,
                expiresInDays: 7,
              },
              "Tenant administrators cannot invite owners",
            ],
            [
              "POST",
              `${invitations}/${invite.id}/resend`,
              "team:invite",
              { expiresInDays: 7 },
              "Tenant administrators cannot manage owner invitations",
            ],
            [
              "POST",
              `${invitations}/${invite.id}/revoke`,
              "team:invite",
              { expectedVersion: Number(invite.version) },
              "Tenant administrators cannot manage owner invitations",
            ],
            [
              "PATCH",
              targetPath,
              "team:write",
              {
                role: "supervisor",
                state: "SUSPENDED",
                expectedVersion: Number(target.version),
              },
              ownerDenial,
            ],
            [
              "DELETE",
              targetPath,
              "team:write",
              { expectedVersion: Number(target.version) },
              ownerDenial,
            ],
            [
              "POST",
              access,
              "team:write",
              { action: "enable" },
              workspaceDenial,
            ],
            [
              "POST",
              access,
              "team:write",
              {
                action: "reconcile",
                userId: memberUser,
                expectedRevision: 1,
                prerequisiteChange: "Fixture prerequisite changed",
              },
              workspaceDenial,
            ],
          ];
          if (adminRole) {
            writes.push([
              "PATCH",
              `/api/team/members/${member.id}`,
              "team:write",
              {
                role: "tenant_owner",
                state: "ACTIVE",
                expectedVersion: Number(member.version),
              },
              ownerDenial,
            ]);
          }
          const write = (method, path, data) =>
            context.request.fetch(`${origin}${path}`, {
              method,
              data,
              headers: {
                origin,
                "content-type": "application/json",
                "x-wasalx-csrf": session.csrfToken,
                "idempotency-key": randomUUID(),
              },
            });
          const before = await readEffects();
          if (role === "agent") {
            const team = await context.request.get(origin + "/api/team");
            assert.equal(team.status(), 403);
            assert.deepEqual(
              await readEffects(),
              before,
              "Denied Team access wrote tenant records or audit",
            );
          }
          for (const [method, path, permission, data, adminError] of writes) {
            const response = await write(method, path, data);
            const label = `${role} ${method} ${path}`;
            assert.equal(response.status(), 403, label);
            assert.equal(
              (await response.json()).error,
              adminRole ? adminError : `Role ${role} lacks ${permission}`,
              label,
            );
            assert.deepEqual(
              await readEffects(),
              before,
              `${label} wrote tenant state`,
            );
          }
          if (adminRole) {
            await subtest.test(
              "signed invitation validation identifies over-length email and unknown role",
              async () => {
                const longEmail = `${"a".repeat(64)}@${Array(4).fill("b".repeat(63)).join(".")}.test`;
                for (const [field, data, message, code] of [
                  [
                    "email",
                    { email: longEmail, role: "agent" },
                    "A valid invitation email is required",
                    "INVITATION_EMAIL_INVALID",
                  ],
                  [
                    "role",
                    {
                      email: "invalid-role@example.test",
                      role: "unknown_role",
                    },
                    "Workspace role is invalid",
                    "WORKSPACE_ROLE_INVALID",
                  ],
                ]) {
                  const response = await write("POST", invitations, {
                    ...data,
                    expiresInDays: 7,
                  });
                  assert.equal(response.status(), 400, field);
                  assert.deepEqual(
                    await response.json(),
                    { error: message, code },
                    field,
                  );
                  assert.deepEqual(
                    await readEffects(),
                    before,
                    `Rejected ${field} wrote tenant state`,
                  );
                }
              },
            );
          }
        } finally {
          await context.close();
        }
      },
    );
  }
}

async function assertSliceFourWorkflowWrites(
  t,
  { admin, browser, redis, identity },
  origin,
) {
  const actor = "30000000-0000-4000-8000-000000000003";
  const familyId = randomUUID();
  const flowId = randomUUID();
  const assignmentId = randomUUID();
  const deliveryId = randomUUID();
  const conversationId = randomUUID();
  const zammadInstanceId = "32000000-0000-4000-8000-000000000002";
  const definition = {
    schemaVersion: 1,
    name: "Signed workflow coverage",
    start: "done",
    maxSteps: 5,
    nodes: [{ id: "done", type: "end" }],
  };

  await withConnectionFixtureTenant(admin, async (client) => {
    await client.query(
      "UPDATE zammad_instances SET base_url=$1 WHERE tenant_id=$2 AND id=$3",
      [identity.origin, tenantB, zammadInstanceId],
    );
    await client.query(
      "INSERT INTO bot_flow_families (id,tenant_id,name,created_by) VALUES ($1,$2,$3,$4)",
      [familyId, tenantB, definition.name, actor],
    );
    await client.query(
      `
      INSERT INTO bot_flow_versions (id,tenant_id,family_id,version,state,definition,snapshot_sha256,created_by,activated_by,activated_at)
      VALUES ($1,$2,$3,1,'ACTIVE',$4,repeat('a',64),$5,$5,'2026-11-28T22:00:00Z')
    `,
      [flowId, tenantB, familyId, definition, actor],
    );
    await client.query(
      `
      INSERT INTO bot_assignments (id,tenant_id,connection_id,flow_family_id,flow_version_id,zammad_group_id,state,created_by,updated_by)
      VALUES ($1,$2,$3,$4,$5,'2','ACTIVE',$6,$6)
    `,
      [assignmentId, tenantB, connectionB, familyId, flowId, actor],
    );
    await client.query(
      `
      INSERT INTO bot_conversations
        (id,tenant_id,assignment_id,connection_id,flow_version_id,external_chat_id,state,current_node_id,normalized_reference,last_activity_at)
      VALUES ($1,$2,$3,$4,$5,'1001@example.test','HUMAN','done','BOT-000000008131','2026-11-28T23:00:00Z')
    `,
      [conversationId, tenantB, assignmentId, connectionB, flowId],
    );
  });

  const withRole = async (role, run, tenantId = tenantB) => {
    assert.equal(
      (
        await admin.query(
          "UPDATE tenant_memberships SET role=$1 WHERE tenant_id=$2 AND user_id=$3",
          [role, tenantId, actor],
        )
      ).rowCount,
      1,
    );
    const context = await browser.newContext();
    try {
      const login = await context.request.get(
        `${origin}/auth/login?tenant_id=${tenantId}&return_to=/app`,
      );
      assert.equal(login.status(), 200);
      const { value: session } = await portalSession(context, redis, origin);
      assert.equal(session.tenantId, tenantId);
      assert.equal(session.role, role);
      await run({
        context,
        get: (path) =>
          context.request.get(`${origin}${path}`, { maxRedirects: 0 }),
        post: (path, data, headers = {}) =>
          context.request.post(`${origin}${path}`, {
            headers: {
              origin,
              "content-type": "application/json",
              "x-wasalx-csrf": session.csrfToken,
              "idempotency-key": randomUUID(),
              ...headers,
            },
            data,
          }),
      });
    } finally {
      await context.close();
    }
  };

  const rollbackTenant = randomUUID();
  await withSignedWorkflowTenant(
    admin,
    actor,
    rollbackTenant,
    "Signed rule rollback",
    (readTenant) =>
      assertSignedRollback(t, {
        withRole: (role, run) => withRole(role, run, rollbackTenant),
        readTenant,
        origin,
        tenantId: rollbackTenant,
        actor,
      }),
  );

  await t.test(
    "slice 4 signed client-routing activation admits one contender and rejects the stale revision",
    async () => {
      await withRole("tenant_admin", async ({ get, post }) => {
        const path = "/api/client-routing";
        const created = await post(path, {
          schemaVersion: 1,
          name: "Signed manual routing",
          supportGroupIds: ["2"],
          fallback: { zammadGroupId: "2" },
          sources: [
            {
              id: "manual",
              name: "Manual",
              kind: "MANUAL",
              syncMode: "MANUAL",
              fieldMapping: {},
            },
          ],
          clients: [],
        });
        assert.equal(created.status(), 201, await created.text());
        const draft = await created.json();
        assert.equal(draft.state, "DRAFT");
        const precondition = {
          expectedRevision: draft.revision,
          expectedActiveRoutingVersionId: null,
        };
        const keys = [randomUUID(), randomUUID()];
        const results = await Promise.all(
          keys.map((key) =>
            post(`${path}/${draft.id}/activate`, precondition, {
              "idempotency-key": key,
            }),
          ),
        );
        assert.deepEqual(
          results.map((response) => response.status()).sort(),
          [200, 409],
          (await Promise.all(results.map((response) => response.text()))).join(
            "\n",
          ),
        );
        const winner = await results
          .find((response) => response.status() === 200)
          .json();
        assert.equal(winner.routingVersionId, draft.id);
        assert.equal(winner.revision, draft.revision + 1);
        const current = await get(`${path}/${draft.id}`);
        assert.equal(current.status(), 200);
        const active = await current.json();
        assert.equal(active.state, "ACTIVE");
        assert.equal(Number(active.revision), winner.revision);
        const { rows } = await withConnectionFixtureTenant(admin, (client) =>
          client.query(
            `
        SELECT target_id FROM audit_events
        WHERE tenant_id=$1 AND action='client_routing.activated'
      `,
            [tenantB],
          ),
        );
        assert.deepEqual(rows, [{ target_id: draft.id }]);
      });
    },
  );

  await t.test(
    "signed portal adds and rotates an HTTP JSON routing credential with runtime database privileges",
    async () => {
      const {
        rows: [privileges],
      } = await admin.query(`
      SELECT pg_has_role('wasalx_runtime','wasalx_app','USAGE') AS app_access,
        has_any_column_privilege('wasalx_runtime','client_routing_integrations','UPDATE') AS can_update
    `);
      assert.deepEqual(privileges, { app_access: true, can_update: false });

      await withRole("tenant_admin", async ({ get, post }) => {
        const path = "/api/client-routing";
        const input = {
          provider: "HTTP_JSON",
          displayName: "Signed directory",
          authScheme: "HMAC",
        };
        const originalKey = randomUUID();
        const rotatedKey = randomUUID();
        const added = await post(`${path}/integrations/credential`, {
          ...input,
          credential: originalKey,
        });
        assert.equal(added.status(), 201, "adding a routing credential");
        const original = await added.json();
        const replaced = await post(`${path}/integrations/credential`, {
          ...input,
          credential: rotatedKey,
          integrationId: original.integrationId,
          expectedRevision: original.revision,
        });
        assert.equal(replaced.status(), 201, "rotating a routing credential");
        const rotated = await replaced.json();
        assert.notEqual(rotated.integrationId, original.integrationId);
        assert.ok(
          identity.routingSecrets.get(original.bindingReference) ===
            originalKey,
        );
        assert.ok(
          identity.routingSecrets.get(rotated.bindingReference) === rotatedKey,
        );

        const listed = await get(`${path}/integrations`);
        assert.equal(listed.status(), 200);
        const connected = (await listed.json()).find(
          ({ id }) => id === rotated.integrationId,
        );
        assert.equal(connected?.state, "CONNECTED");
        assert.equal(Number(connected.revision), rotated.revision);
        assert.equal(connected.binding_reference, rotated.bindingReference);

        const { rows: audits } = await withConnectionFixtureTenant(
          admin,
          (client) =>
            client.query(
              `
        SELECT actor_id,action,target_id,new_value->>'replaces_integration_id' AS replaced_id
        FROM audit_events
        WHERE tenant_id=$1 AND target_type='client_routing_integration' AND target_id=ANY($2::text[])
        ORDER BY action
      `,
              [tenantB, [original.integrationId, rotated.integrationId]],
            ),
        );
        assert.deepEqual(audits, [
          {
            actor_id: actor,
            action: "client_routing.integration_connected",
            target_id: original.integrationId,
            replaced_id: null,
          },
          {
            actor_id: actor,
            action: "client_routing.integration_rotated",
            target_id: rotated.integrationId,
            replaced_id: original.integrationId,
          },
        ]);

        const draft = await post(path, {
          schemaVersion: 1,
          name: "Signed external routing",
          supportGroupIds: ["2"],
          fallback: { zammadGroupId: "2" },
          clients: [],
          sources: [
            {
              id: "directory",
              name: input.displayName,
              kind: "HTTP_JSON",
              syncMode: "SCHEDULED",
              secretReference: rotated.bindingReference,
              endpointUrl: "https://directory.example.test/clients",
              scheduleMinutes: 60,
              fieldMapping: {},
            },
          ],
        });
        assert.equal(
          draft.status(),
          201,
          "saving routing with the rotated credential",
        );
        assert.equal((await draft.json()).state, "DRAFT");
      });
    },
  );

  await t.test(
    "signed portal activates HTTP JSON routing with runtime database privileges",
    async () => {
      await withRole("tenant_admin", async ({ get, post }) => {
        const path = "/api/client-routing";
        const integrationId = randomUUID();
        const secretReference = `secret://tenants/${tenantB}/routing/integrations/${integrationId}`;
        const definition = {
          schemaVersion: 1,
          name: "Signed HTTP JSON activation",
          supportGroupIds: ["2"],
          fallback: { zammadGroupId: "2" },
          clients: [],
          sources: [
            {
              id: "activation-directory",
              name: "Activation directory",
              kind: "HTTP_JSON",
              syncMode: "SCHEDULED",
              secretReference,
              endpointUrl: "https://directory.example.test/clients",
              scheduleMinutes: 60,
              fieldMapping: {},
            },
          ],
        };
        // Both credential setup and draft save take the affected locks. Seed them so activation reaches its own lock.
        const { draft, activeId } = await withConnectionFixtureTenant(
          admin,
          async (client) => {
            await client.query(
              `
          INSERT INTO client_routing_integrations
            (id,tenant_id,provider,display_name,secret_reference,state,created_by,auth_scheme)
          VALUES ($1,$2,'HTTP_JSON',$3,$4,'CONNECTED',$5,'HMAC')
        `,
              [
                integrationId,
                tenantB,
                definition.sources[0].name,
                secretReference,
                actor,
              ],
            );
            const {
              rows: [draft],
            } = await client.query(
              "SELECT id,revision::integer AS revision FROM app.create_client_routing_version($1,$2)",
              [definition, actor],
            );
            const {
              rows: [active],
            } = await client.query(
              "SELECT id FROM client_routing_versions WHERE tenant_id=$1 AND state='ACTIVE'",
              [tenantB],
            );
            return { draft, activeId: active?.id ?? null };
          },
        );
        const activation = await post(`${path}/${draft.id}/activate`, {
          expectedRevision: draft.revision,
          expectedActiveRoutingVersionId: activeId,
        });
        assert.equal(
          activation.status(),
          200,
          "activating routing with a seeded HTTP JSON binding",
        );
        const active = await get(`${path}/${draft.id}`);
        assert.equal(active.status(), 200);
        const { state, revision } = await active.json();
        assert.equal(state, "ACTIVE");
        assert.equal(Number(revision), draft.revision + 1);
      });
    },
  );

  await withSignedWorkflowTenant(
    admin,
    actor,
    dataServicesTenant,
    "Signed data services",
    (readTenant) =>
      assertSignedDataServices(t, {
        withRole: (role, run) => withRole(role, run, dataServicesTenant),
        readTenant,
        origin,
        tenantId: dataServicesTenant,
        actor,
      }),
  );

  await t.test(
    "slice 4 signed delivery open redirects the operator to the linked ticket without writing",
    async () => {
      await withConnectionFixtureTenant(admin, async (client) => {
        await client.query(
          `
        UPDATE bot_conversations
        SET zammad_ticket_id='382', zammad_ticket_number='10382'
        WHERE tenant_id=$1 AND id=$2
      `,
          [tenantB, conversationId],
        );
        await client.query(
          `
        INSERT INTO delivery_outbox
          (id,tenant_id,connection_id,bot_conversation_id,external_chat_id,zammad_ticket_id,zammad_article_id,
           message_body,content_type,idempotency_key,state,delivery_origin,direct_origin)
        VALUES ($1,$2,$3,$4,'1001@example.test','382','9082','Synthetic delivery','text/plain',$1::uuid::text,'SENT','TICKET','BOT')
      `,
          [deliveryId, tenantB, connectionB, conversationId],
        );
      });
      await withRole("agent", async ({ get }) => {
        const before = await tenantWriteEvidence(admin, [
          "delivery_outbox",
          "audit_events",
        ]);
        const response = await get(`/api/deliveries/${deliveryId}/open`);
        assert.equal(response.status(), 303, await response.text());
        assert.equal(
          response.headers().location,
          `${origin}/app?view=inbox&ticket=10382`,
        );
        assert.deepEqual(
          await tenantWriteEvidence(admin, ["delivery_outbox", "audit_events"]),
          before,
        );
      });
    },
  );

  const path = "/api/bot-flows";
  const actionKey = "qa.lookup";
  const command = (id) => `${path}/conversations/${id}/command`;
  const close = { action: "CLOSE", expectedFencingToken: 0 };
  const bytes = Buffer.from("%PDF-1.7\nSynthetic media\n");
  const uploads = {
    "content-type": "application/pdf",
    "x-file-name": "fixture.pdf",
    "x-content-sha256": createHash("sha256").update(bytes).digest("hex"),
  };
  const checks = [
    [path, definition],
    [`${path}/${flowId}/clone`, { expectedRevision: 1, definition }],
    [
      `${path}/${flowId}/activate`,
      { expectedRevision: 1, expectedActiveFlowVersionId: flowId },
    ],
    [
      `${path}/assignments`,
      { connectionId: connectionB, flowVersionId: flowId, zammadGroupId: "2" },
    ],
    [
      `${path}/assignments/${assignmentId}/state`,
      { state: "PAUSED", expectedRevision: 1 },
    ],
    [
      `${path}/assignments/${assignmentId}/attribution`,
      {
        agentPrefix: "Support:",
        agentIdentityPlacement: "HEADER",
        expectedRevision: 1,
      },
    ],
    [`${path}/ticket-events`, { event: "reference_received" }],
    [`${path}/media-assets`, bytes, uploads],
    [
      `${path}/actions`,
      {
        actionKey,
        name: "Signed action",
        kind: "HTTP_JSON",
        endpointUrl: "https://example.test/lookup",
        httpMethod: "GET",
        authScheme: "NONE",
        state: "PAUSED",
      },
    ],
    [
      `${path}/actions/credential`,
      { actionKey, credential: "synthetic-action-token" },
    ],
    [
      `${path}/actions/${actionKey}/qualifications`,
      { expectedRevision: 1, input: {} },
    ],
    [
      `${path}/actions/${actionKey}/revisions/1/restore`,
      { expectedRevision: 1 },
    ],
  ];
  const readEffects = () =>
    tenantWriteEvidence(admin, [
      "bot_flow_families",
      "bot_flow_versions",
      "bot_assignments",
      "bot_conversations",
      "bot_conversation_events",
      "bot_flow_operations",
      "bot_media_assets",
      "bot_action_definitions",
      "bot_action_revisions",
      "bot_action_credential_stages",
      "bot_action_jobs",
      "ticket_event_bindings",
      "audit_events",
    ]);
  for (const role of ["supervisor", "agent", "auditor"]) {
    await t.test(
      `slice 4 signed workflow denials leave no durable effects for ${role}`,
      async (roleTest) => {
        await withRole(role, async ({ context, get, post }) => {
          const before = await readEffects();
          for (const [target, input, headers, permission = "bot:write"] of [
            ...checks,
            ...(role === "auditor"
              ? [[command(conversationId), close, {}, "bot:operate"]]
              : []),
          ]) {
            const denied = await post(target, input, headers);
            assert.equal(denied.status(), 403, `${role} ${target}`);
            assert.deepEqual(
              await denied.json(),
              { error: `Role ${role} lacks ${permission}` },
              target,
            );
          }
          const metaThread = await post(
            `${path}/conversations/${conversationId}/meta-thread-control`,
            {},
          );
          assert.equal(metaThread.status(), 403);
          assert.deepEqual(await readEffects(), before);
          if (role === "agent") {
            await assertSignedReviewLinkDenied(roleTest, {
              context,
              get,
              readTenant: (run) => withConnectionFixtureTenant(admin, run),
              origin,
              tenantId: tenantB,
              deliveryId,
              connectionId: connectionB,
            });
          }
        });
      },
    );
  }
  await assertSignedRoutingAndAttribution(t, {
    withRole,
    readTenant: (run) => withConnectionFixtureTenant(admin, run),
    origin,
    tenantId: tenantB,
    assignmentId,
    actor,
  });
}

const sliceSixInstance = "32000000-0000-4000-8000-000000000002";

const sliceSixMeta = {
  connectionId: "85000000-0000-4000-8000-000000000001",
  groupId: "85000000-0000-4000-8000-0000000000ab",
  phoneId: "12025550142",
  externalGroupId: "12025550143",
  token: "synthetic-slice-six-meta-credential",
  oldLink: "https://chat.whatsapp.com/SliceSixOldInvite",
  newLink: "https://chat.whatsapp.com/SliceSixNewInvite",
};

async function startSliceSixMetaProvider() {
  const tls = await testTls("127.0.0.1");
  const directory = await mkdtemp(join(tmpdir(), "wasalx-slice-six-"));
  const ca = join(directory, "ca.crt");
  const calls = [];
  let inviteLink = sliceSixMeta.oldLink;
  const revokedLinks = new Set();
  let eligibilityStatus = 200;
  let rotations = 0;
  let omitResetLink = false;
  const server = createHttpsServer(
    { key: tls.key, cert: tls.cert },
    async (request, response) => {
      try {
        const parsedUrl = new URL(request.url, "https://127.0.0.1");
        const path = parsedUrl.pathname;
        if (request.method === "GET" && path === "/invite-recipient") {
          const link = parsedUrl.searchParams.get("link") ?? "";
          if (link === inviteLink) return json(response, 200, { active: true });
          if (revokedLinks.has(link))
            return json(response, 410, { active: false });
          return json(response, 404, { active: false });
        }
        const payload = await body(request);
        assert.equal(
          request.headers.authorization,
          "Bearer " + sliceSixMeta.token,
        );
        calls.push([
          request.method,
          path,
          payload ? JSON.parse(payload) : null,
        ]);
        if (path === "/v24.0/" + sliceSixMeta.phoneId + "/groups") {
          if (eligibilityStatus !== 200)
            return json(response, eligibilityStatus, {});
          return json(
            response,
            200,
            request.method === "GET"
              ? { data: [] }
              : { request_id: "slice-six-create" },
          );
        }
        if (
          path ===
          "/v24.0/" + sliceSixMeta.externalGroupId + "/invite_link"
        ) {
          if (request.method === "POST") {
            revokedLinks.add(inviteLink);
            rotations += 1;
            inviteLink =
              rotations === 1
                ? sliceSixMeta.newLink
                : sliceSixMeta.newLink + rotations;
            if (omitResetLink) return json(response, 202, {});
          }
          return json(response, 200, { invite_link: inviteLink });
        }
        return json(response, 404, {});
      } catch {
        return json(response, 500, {});
      }
    },
  );
  const close = async () => {
    if (server.listening) {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    }
    await rm(directory, { recursive: true, force: true });
  };
  try {
    await writeFile(ca, tls.ca, { mode: 0o600, flag: "wx" });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return {
      origin: "https://127.0.0.1:" + server.address().port,
      ca,
      calls,
      close,
      checkRecipientLink: (link) =>
        new Promise((resolve, reject) => {
          const req = httpsRequest(
            "https://127.0.0.1:" +
              server.address().port +
              "/invite-recipient?link=" +
              encodeURIComponent(link),
            { ca: tls.ca },
            (res) => {
              res.resume();
              resolve(res.statusCode);
            },
          );
          req.on("error", reject);
          req.end();
        }),
      setEligibilityStatus: (status) => {
        eligibilityStatus = status;
      },
      omitLinkOnReset: () => {
        omitResetLink = true;
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

async function assertSignedGroupProvider(
  context,
  admin,
  meta,
  origin,
  csrfToken,
) {
  const collection =
    "/api/connections/" + sliceSixMeta.connectionId + "/meta/groups";
  const link = collection + "/" + sliceSixMeta.groupId + "/invite-link";
  const firstProviderCall = meta.calls.length;
  const page = await context.newPage();
  try {
    await page.goto(origin + "/app");
    // Invite management is an API surface. Use browser-origin requests through the signed portal session.
    const request = (path, input) =>
      page.evaluate(
        async ({ path, input, csrf, key }) => {
          const response = await fetch(
            path,
            input === undefined
              ? {}
              : {
                  method: "POST",
                  headers: {
                    "content-type": "application/json",
                    "x-wasalx-csrf": csrf,
                    "idempotency-key": key,
                  },
                  body: JSON.stringify(input),
                },
          );
          return {
            status: response.status,
            cache: response.headers.get("cache-control"),
            body: await response.json(),
          };
        },
        { path, input, csrf: csrfToken, key: randomUUID() },
      );

    const initial = await request(link);
    assert.equal(
      initial.status,
      200,
      "initial invite read: " +
        (initial.body.error ?? "ok") +
        " (provider requests: " +
        meta.calls.length +
        ")",
    );
    assert.deepEqual(initial.body, { inviteLink: sliceSixMeta.oldLink });
    assert.match(initial.cache, /no-store/u);

    const created = await request(collection, {
      subject: "Slice Six Official Group",
      joinApprovalMode: "approval_required",
    });
    assert.equal(created.status, 202);
    assert.equal(created.body.requestId, "slice-six-create");
    assert.equal(created.body.duplicate, false);

    const reset = await request(link + "/reset", {});
    assert.equal(
      reset.status,
      200,
      "reset invite: " + (reset.body.error ?? "ok"),
    );
    assert.equal(reset.body.inviteLink, sliceSixMeta.newLink);
    assert.equal(reset.body.duplicate, false);
    assert.match(reset.cache, /no-store/u);
    assert.deepEqual((await request(link)).body, {
      inviteLink: sliceSixMeta.newLink,
    });
    assert.deepEqual(meta.calls.slice(firstProviderCall), [
      ["GET", "/v24.0/" + sliceSixMeta.phoneId + "/groups", null],
      ["GET", "/v24.0/" + sliceSixMeta.externalGroupId + "/invite_link", null],
      ["GET", "/v24.0/" + sliceSixMeta.phoneId + "/groups", null],
      [
        "POST",
        "/v24.0/" + sliceSixMeta.phoneId + "/groups",
        {
          messaging_product: "whatsapp",
          subject: "Slice Six Official Group",
          join_approval_mode: "approval_required",
        },
      ],
      ["GET", "/v24.0/" + sliceSixMeta.phoneId + "/groups", null],
      [
        "POST",
        "/v24.0/" + sliceSixMeta.externalGroupId + "/invite_link",
        { messaging_product: "whatsapp" },
      ],
      ["GET", "/v24.0/" + sliceSixMeta.phoneId + "/groups", null],
      ["GET", "/v24.0/" + sliceSixMeta.externalGroupId + "/invite_link", null],
    ]);
    const { rows } = await withConnectionFixtureTenant(admin, (client) =>
      client.query(
        `
      SELECT id,action_type,state FROM meta_group_actions WHERE tenant_id=$1 AND connection_id=$2 ORDER BY action_type
    `,
        [tenantB, sliceSixMeta.connectionId],
      ),
    );
    assert.deepEqual(rows, [
      {
        id: created.body.actionId,
        action_type: "CREATE_GROUP",
        state: "SUCCEEDED",
      },
      {
        id: reset.body.actionId,
        action_type: "RESET_INVITE_LINK",
        state: "SUCCEEDED",
      },
    ]);
  } finally {
    await page.close();
  }
}

async function assertSignedSliceSixRoutes(
  t,
  { admin, browser, identity, meta, redis },
  origin,
) {
  const actor = "30000000-0000-4000-8000-000000000003";
  const groups = "/api/groups";
  const profile = "/api/settings";
  const defaults = "/api/group-workspace/settings";
  const groupId = "83000000-0000-4000-8000-000000000201";
  const binding = groups + "/" + groupId + "/binding";
  const grants = "/api/group-workspace/groups/" + groupId + "/grants";
  const grantId = randomUUID();
  const reset =
    "/api/connections/" +
    sliceSixMeta.connectionId +
    "/meta/groups/" +
    sliceSixMeta.groupId +
    "/invite-link/reset";
  const invite = groups + "/" + sliceSixMeta.groupId + "/invite-link";
  const inbox = "/api/inbox";
  const groupUpload = inbox + "/group-upload";
  const historyGroup = "83000000-0000-4000-8000-000000000202";
  const historyConnection = "83000000-0000-4000-8000-000000000203";
  const {
    rows: [{ id: ruleSetId }],
  } = await withConnectionFixtureTenant(admin, async (client) => {
    await client.query(
      `
      INSERT INTO whatsapp_groups (id,tenant_id,connection_id,external_group_id,display_name)
      SELECT ('83000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,$1,$2,
             'slice-six-'||n||'@example.test','Slice Six Page '||lpad(n::text,3,'0')
      FROM generate_series(1,201) AS sequence(n)
    `,
      [tenantB, connectionB],
    );
    await client.query(
      `
      INSERT INTO group_workspace_grants (id,tenant_id,whatsapp_group_id,subject_type,subject_external_id,created_by)
      VALUES ($1,$2,$3,'USER','42',$4)
    `,
      [grantId, tenantB, groupId, actor],
    );

    await client.query(
      "UPDATE tenant_settings SET group_workspace_enabled=true,native_membership_sync_enabled=true WHERE tenant_id=$1",
      [tenantB],
    );
    await client.query(
      "UPDATE zammad_instances SET base_url=$3 WHERE tenant_id=$1 AND id=$2",
      [tenantB, sliceSixInstance, identity.origin],
    );
    await client.query(
      `
      INSERT INTO connections (id,tenant_id,name,provider,engine,state,secret_reference)
      VALUES ($1,$2,'Slice Six History Connection','WAHA','GOWS','WORKING','secret://fixture/history')
    `,
      [historyConnection, tenantB],
    );
    await client.query(
      `
      INSERT INTO provider_sessions (tenant_id,connection_id,opaque_session_id,state,session_storage_reference,ownership_state)
      VALUES ($1,$2,'slice-six-history','WORKING','session://slice-six-history','ACTIVE')
    `,
      [tenantB, historyConnection],
    );
    await client.query(
      `
      INSERT INTO whatsapp_groups (id,tenant_id,connection_id,external_group_id,display_name)
      VALUES ($1,$2,$3,'120363000000201@g.us','Slice Six History')
    `,
      [historyGroup, tenantB, historyConnection],
    );
    await client.query(
      `
      INSERT INTO group_workspace_settings (tenant_id,whatsapp_group_id,capture_enabled,enabled_at,retention_days,visibility,updated_by)
      VALUES ($1,$2,true,'2026-11-28T00:00:00Z',90,'RESTRICTED',$3)
    `,
      [tenantB, historyGroup, actor],
    );
    await client.query(
      `
      INSERT INTO event_inbox (id,tenant_id,connection_id,provider,provider_event_id,event_type,payload,payload_sha256,status)
      SELECT ('83100000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid, $1, $2, 'WAHA', 'slice-six-history-'||n,
             'message.any', '{}', lpad(n::text,64,'0'), 'PROCESSED'
      FROM generate_series(1,201) AS sequence(n)
    `,
      [tenantB, historyConnection],
    );
    await client.query(
      `
      INSERT INTO normalized_messages (id,tenant_id,event_inbox_id,connection_id,external_message_id,external_group_id,
        external_participant_id,message_text,provider_timestamp,provider_metadata,processing_status,history_captured_at)
      SELECT event.id,$1,event.id,$2,event.provider_event_id,'120363000000201@g.us','12025550120@c.us','Slice Six message '||n,
        '2026-11-28T23:30:00Z'::timestamptz-(201-n)*interval '1 second','{}','COMPLETE','2026-11-28T23:30:00Z'
      FROM generate_series(1,201) AS sequence(n)
      JOIN event_inbox event ON event.tenant_id=$1 AND event.connection_id=$2 AND event.provider_event_id='slice-six-history-'||n
    `,
      [tenantB, historyConnection],
    );

    const metaRef =
      "secret://" +
      tenantB +
      "/connections/" +
      sliceSixMeta.connectionId +
      "/meta";
    await client.query(
      `
      INSERT INTO connections (id,tenant_id,name,provider,engine,state,secret_reference,disclosure_version)
      VALUES ($1,$2,'Slice Six Official','META','CLOUD_API','WORKING',$3,'2026-08-09')
    `,
      [sliceSixMeta.connectionId, tenantB, metaRef],
    );
    await client.query(
      `
      INSERT INTO provider_sessions (tenant_id,connection_id,opaque_session_id,state,session_storage_reference,ownership_state)
      VALUES ($1,$2,$3,'WORKING','meta-cloud://slice-six','ACTIVE')
    `,
      [tenantB, sliceSixMeta.connectionId, sliceSixMeta.phoneId],
    );
    await client.query(
      `
      INSERT INTO whatsapp_groups (id,tenant_id,connection_id,external_group_id,display_name)
      VALUES ($1,$2,$3,$4,'Existing official group')
    `,
      [
        sliceSixMeta.groupId,
        tenantB,
        sliceSixMeta.connectionId,
        sliceSixMeta.externalGroupId,
      ],
    );
    return client.query(
      "SELECT id FROM rule_sets WHERE tenant_id=$1 AND name='Case fixture rules'",
      [tenantB],
    );
  });

  for (const role of [
    "tenant_owner",
    "tenant_admin",
    "supervisor",
    "agent",
    "auditor",
  ]) {
    await t.test(
      "slice 6 signed groups and settings for " + role,
      async (roleTest) => {
        await withConnectionFixtureTenant(admin, async (client) => {
          const updated = await client.query(
            "UPDATE tenant_memberships SET role=$1 WHERE tenant_id=$2 AND user_id=$3",
            [role, tenantB, actor],
          );
          assert.equal(updated.rowCount, 1);
          if (role !== "auditor") {
            const projection = await client.query(
              `
            UPDATE native_membership_projections
            SET zammad_instance_id=$3,native_user_id='42',applied_revision=revision,sync_state='READY'
            WHERE tenant_id=$1 AND user_id=$2 AND role=$4
          `,
              [tenantB, actor, sliceSixInstance, role],
            );
            assert.equal(projection.rowCount, 1);
          }
        });
        const context = await browser.newContext({
          locale: "en",
          timezoneId: "America/New_York",
        });
        try {
          const login = await context.request.get(
            origin + "/auth/login?tenant_id=" + tenantB + "&return_to=/app",
          );
          assert.equal(login.status(), 200);
          assert.equal(login.url(), origin + "/app");
          const { value: session } = await portalSession(
            context,
            redis,
            origin,
          );
          assert.equal(session.tenantId, tenantB);
          assert.equal(session.role, role);

          const headers = { origin, "x-wasalx-csrf": session.csrfToken };
          const get = (path) =>
            context.request.get(origin + path, { maxRedirects: 0 });
          const write = (method, path, data) =>
            context.request.fetch(origin + path, {
              method,
              data,
              headers: {
                ...headers,
                "content-type": "application/json",
                "idempotency-key": randomUUID(),
              },
            });
          const read = async (path) => {
            const response = await get(path);
            assert.equal(response.status(), 200, path);
            return response.json();
          };
          const deny = async (response, path, permission) => {
            assert.equal(response.status(), 403, path);
            assert.deepEqual(
              await response.json(),
              { error: `Role ${role} lacks ${permission}` },
              path,
            );
          };

          if (role === "tenant_owner") {
            assert.deepEqual(await read(invite + "/capability"), {
              supported: true,
              eligible: true,
            });
          }
          if (role !== "tenant_owner" && role !== "tenant_admin") {
            const before = meta.calls.length;
            await deny(
              await get(invite + "/capability"),
              invite + "/capability",
              "group:write",
            );
            await deny(await get(invite), invite, "group:write");
            await deny(
              await write("POST", invite + "/reset", {}),
              invite + "/reset",
              "group:write",
            );
            await deny(
              await get(reset.slice(0, -"/reset".length)),
              reset,
              "group:write",
            );
            assert.equal(meta.calls.length, before);
          }

          if (role === "tenant_owner") {
            await assertSignedMailboxPaging(roleTest, {
              browser,
              context,
              identity,
              origin,
            });
            const before = await read(defaults);
            const input = {
              enabled: before.group_workspace_enabled,
              visibility: before.group_history_default_visibility,
              retentionDays:
                before.group_history_default_retention_days === 41 ? 42 : 41,
              expectedVersion: before.version,
            };
            const accepted = await write("PUT", defaults, input);
            assert.equal(accepted.status(), 200);
            const saved = {
              group_workspace_enabled: input.enabled,
              group_history_default_retention_days: input.retentionDays,
              group_history_default_visibility: input.visibility,
              version: before.version + 1,
            };
            assert.deepEqual(await accepted.json(), {
              ...saved,
              duplicate: false,
            });
            const stale = await write("PUT", defaults, {
              ...input,
              retentionDays: 43,
            });
            assert.equal(stale.status(), 409);
            assert.match((await stale.json()).error, /settings changed/u);
            for (const retentionDays of [0, 3651]) {
              const rejected = await write("PUT", defaults, {
                ...input,
                retentionDays,
                expectedVersion: saved.version,
              });
              assert.equal(
                rejected.status(),
                400,
                "retentionDays=" + retentionDays,
              );
              assert.match(
                (await rejected.json()).error,
                /retentionDays is invalid/u,
              );
            }
            assert.deepEqual(await read(defaults), saved);
          }

          if (role === "agent") {
            await assertSignedSliceOneUpload(roleTest, {
              context,
              identity,
              origin,
              session,
              instanceId: sliceSixInstance,
            });
          }
          if (role !== "auditor") {
            await assertSignedGroupHistory({
              admin,
              browser,
              context,
              identity,
              role,
              roleTest,
              write,
              groupId: historyGroup,
              actor,
              origin,
            });
          }
          if (role === "tenant_owner") {
            await assertSignedOwnerPhone(roleTest, {
              browser,
              context,
              identity,
              origin,
              read,
              write,
              defaults,
            });
            for (const locale of ["en", "ar"]) {
              await roleTest.test(
                `${locale} 820px: signed owner saves settings and mailbox and rejects stale writes`,
                () =>
                  withSignedTablet(
                    { browser, context, origin, locale },
                    async (page, copy) => {
                      await assertSignedTabletSettings(page, copy, {
                        origin,
                        defaults,
                        read,
                        write,
                      });
                      await assertSignedMailboxTablet(page, copy, {
                        identity,
                        origin,
                        headers,
                      });
                    },
                  ),
              );
            }
            return;
          }

          const effects = () =>
            tenantWriteEvidence(admin, [
              "tenant_settings",
              "group_bindings",
              "group_workspace_grants",
              "meta_group_actions",
              "audit_events",
            ]);
          const before = await effects();
          for (const path of [profile, defaults]) {
            await deny(
              await write("PUT", path, { expectedVersion: 1 }),
              path,
              "settings:write",
            );
            if (role === "agent")
              await deny(await get(path), path, "settings:read");
          }
          if (role !== "tenant_admin") {
            for (const [method, path, data] of [
              ["POST", grants, { subjectType: "TEAM", subjectExternalId: "2" }],
              ["DELETE", grants + "/" + grantId, undefined],
              [
                "POST",
                groups + "/" + groupId + "/toggle",
                { enabled: false, expectedRevision: 1 },
              ],
              [
                "POST",
                groups + "/bulk-toggle",
                {
                  enabled: false,
                  ids: [groupId],
                  expectedRevisions: { [groupId]: 1 },
                },
              ],
              ["POST", reset, {}],
            ]) {
              await deny(await write(method, path, data), path, "group:write");
            }
          }
          if (role === "auditor") {
            for (const locale of ["en", "ar"]) {
              await roleTest.test(
                `${locale} 390px: auditor cannot open or read Group Inbox`,
                async () => {
                  const phone = await browser.newContext({
                    locale: languageTag(locale),
                    viewport: { width: 390, height: 844 },
                    isMobile: true,
                    hasTouch: true,
                    storageState: await context.storageState(),
                  });
                  try {
                    await phone.addCookies([
                      { name: "wasalx_locale", value: locale, url: origin },
                    ]);
                    const page = await phone.newPage();
                    await page.clock.setFixedTime(
                      new Date("2026-11-28T23:30:00.000Z"),
                    );
                    await page.goto(
                      origin +
                        "/app?view=inbox&workspace=groups&group=" +
                        historyGroup,
                    );
                    await expect(page.locator("html")).toHaveAttribute(
                      "lang",
                      locale,
                    );
                    await expect(
                      page.locator('[data-application-ready="true"]'),
                    ).toBeVisible();
                    await expect(page).toHaveURL(origin + "/app");
                    await expect(
                      page.getByRole("heading", {
                        name: getMessages(locale)["shell.place.home"],
                        exact: true,
                      }),
                    ).toBeVisible();
                    const response = await phone.request.post(origin + inbox, {
                      headers,
                      data: {
                        operation: "GROUP_MESSAGES",
                        input: { group_id: historyGroup },
                      },
                    });
                    await deny(response, "GROUP_MESSAGES", "ticket:read");
                  } finally {
                    await phone.close();
                  }
                },
              );
            }
            for (const locale of ["en", "ar"]) {
              await roleTest.test(
                `${locale} 820px: auditor cannot open or read Group Inbox`,
                () =>
                  withSignedTablet(
                    { browser, context, origin, locale },
                    async (page, copy) => {
                      await page.goto(
                        origin +
                          "/app?view=inbox&workspace=groups&group=" +
                          historyGroup,
                      );
                      await expect(page).toHaveURL(origin + "/app");
                      const overview = await waitForTenantView(
                        page,
                        "overview",
                      );
                      await expect(
                        overview.getByRole("heading", {
                          name: copy["shell.place.home"],
                          exact: true,
                        }),
                      ).toBeVisible();
                      const response = await page.request.post(origin + inbox, {
                        headers,
                        data: {
                          operation: "GROUP_MESSAGES",
                          input: { group_id: historyGroup },
                        },
                      });
                      await deny(response, "GROUP_MESSAGES", "ticket:read");
                    },
                  ),
              );
            }
            const target = { group_id: groupId };
            const message = { ...target, message_id: randomUUID() };
            const action = { ...message, request_token: randomUUID() };
            const receipt = {
              ...target,
              operation_id: randomUUID(),
              kind: "SEND",
              action: "LOOKUP",
            };
            for (const [operation, input] of [
              ["GROUP_CHECK", target],
              ["GROUP_LIST", { scope: "ALL" }],
              ["GROUP_SHOW", target],
              ["GROUP_MESSAGES", target],
              ["GROUP_CONTEXT", message],
              ["GROUP_PARTICIPANTS", { ...target, query: "" }],
              ["GROUP_TICKETS", { ...target, state: "ALL" }],
              ["GROUP_TEAMS", {}],
              ["GROUP_READ", message],
              [
                "GROUP_SEND",
                {
                  ...target,
                  request_token: randomUUID(),
                  message: "Denied group message",
                },
              ],
              ["GROUP_REACTION", { ...action, emoji: "👍" }],
              [
                "GROUP_CREATE_TICKET",
                {
                  ...action,
                  title: "Denied group ticket",
                  target_group_id: "42",
                },
              ],
              ["GROUP_LINK_TICKET", { ...action, ticket_number: "1042" }],
              [
                "GROUP_REPAIR_TICKET_LINK",
                { ...message, operation_id: randomUUID(), kind: "LINK" },
              ],
              ["GROUP_RECEIPT", receipt],
              [
                "GROUP_TICKET_RECEIPT",
                { ...receipt, ...message, kind: "LINK" },
              ],
              [
                "GROUP_REMOVE_UPLOAD",
                {
                  ...target,
                  upload_cache_id: randomUUID(),
                  upload_store_id: "42",
                },
              ],
            ]) {
              await deny(
                await write("POST", inbox, { operation, input }),
                operation,
                "ticket:read",
              );
            }
            await deny(
              await write("POST", inbox + "/group-media", {
                group_id: groupId,
                message_id: randomUUID(),
              }),
              "GROUP_MEDIA",
              "ticket:read",
            );
            await deny(
              await context.request.post(origin + groupUpload, {
                headers,
                multipart: {
                  group_id: groupId,
                  upload_cache_id: randomUUID(),
                  files: {
                    name: "fixture.txt",
                    mimeType: "text/plain",
                    buffer: Buffer.from("Synthetic attachment"),
                  },
                },
              }),
              "GROUP_UPLOAD",
              "ticket:write",
            );
          }
          assert.deepEqual(
            await effects(),
            before,
            role + " denial wrote tenant state",
          );

          if (role === "tenant_admin") {
            const path = groups + "?q=Slice+Six+Page";
            const first = await read(path + "&limit=200");
            assert.deepEqual(
              first.map(({ display_name }) => display_name),
              Array.from(
                { length: 200 },
                (_, index) =>
                  "Slice Six Page " + String(index + 1).padStart(3, "0"),
              ),
            );
            const next = await read(
              path + "&limit=200&after=" + first.at(-1).id,
            );
            assert.deepEqual(
              next.map(({ id, display_name }) => [id, display_name]),
              [[groupId, "Slice Six Page 201"]],
            );
            assert.deepEqual(
              await read(path + "&limit=200&after=" + groupId),
              [],
            );
            assert.equal((await get(path + "&limit=201")).status(), 400);
            assert.equal(
              (await get(groups + "?q=" + "x".repeat(161))).status(),
              400,
            );

            const readback = await read(binding);
            const input = {
              ruleSetId,
              zammadGroupId: "2",
              acknowledgementTemplate: "Case {{reference}}",
              agentPrefix: "Agent:",
              state: "DRAFT",
              expectedRevision: Number(readback.binding_revision ?? 0),
            };
            const names = [
              "Slice Six saved binding",
              "Slice Six competing binding",
            ];
            const results = await Promise.all(
              names.map((displayName) =>
                write("PUT", binding, { ...input, displayName }),
              ),
            );
            assert.deepEqual(
              results.map((result) => result.status()).sort(),
              [200, 409],
            );
            const winner = results.findIndex(
              (result) => result.status() === 200,
            );
            const saved = await read(binding);
            assert.equal(
              Number(saved.binding_revision),
              input.expectedRevision + 1,
            );
            assert.equal(saved.display_name, names[winner]);
            assert.equal(
              (await results[winner].json()).revision,
              input.expectedRevision + 1,
            );
            assert.match(
              (await results[1 - winner].json()).error,
              /configuration changed/u,
            );
            await roleTest.test(
              "signed tenant administrator cannot write mailbox settings",
              async () => {
                const deniedMailbox = await write("POST", inbox, {
                  operation: "MAILBOX_SAVE",
                  input: {
                    mailbox_id: "42",
                    expected_version: "1",
                    operation_id: randomUUID(),
                  },
                });
                assert.equal(deniedMailbox.status(), 403);
                assert.match(
                  (await deniedMailbox.json()).error,
                  /Customer email administration is unavailable/u,
                );
              },
            );
            for (const locale of ["en", "ar"]) {
              await roleTest.test(
                `${locale} 820px: signed tenant administrator cannot save settings or mailboxes`,
                () =>
                  withSignedTablet(
                    { browser, context, origin, locale },
                    async (page, copy) => {
                      const before = await read(defaults);
                      await page.goto(
                        origin + "/app?view=settings&tab=groupHistory",
                      );
                      const settings = await waitForTenantView(
                        page,
                        "settings",
                      );
                      const panel = settings.locator("#settings-panel");
                      // The saved value is readable; the editor and its save button are not offered.
                      await expect(
                        panel.getByRole("term").filter({
                          hasText:
                            copy["tenant.settings.sections.groupHistory"],
                        }),
                      ).toBeVisible();
                      await expect(
                        panel.locator("#group-history-default-retention"),
                      ).toHaveCount(0);
                      for (const key of [
                        "security.privacy.edit",
                        "tenant.settings.actions.save",
                      ])
                        await expect(
                          panel.getByRole("button", {
                            name: copy[key],
                            exact: true,
                          }),
                        ).toHaveCount(0);
                      const deniedSettings = await page.request.put(
                        origin + defaults,
                        {
                          headers: {
                            ...headers,
                            "idempotency-key": randomUUID(),
                          },
                          data: {
                            enabled: before.group_workspace_enabled,
                            visibility: before.group_history_default_visibility,
                            retentionDays:
                              before.group_history_default_retention_days + 1,
                            expectedVersion: before.version,
                          },
                        },
                      );
                      await deny(deniedSettings, defaults, "settings:write");
                      assert.deepEqual(await read(defaults), before);
                      const deniedMailbox = await page.request.post(
                        origin + inbox,
                        {
                          headers,
                          data: {
                            operation: "MAILBOX_SAVE",
                            input: {
                              mailbox_id: "11",
                              expected_version: "1",
                              operation_id: randomUUID(),
                            },
                          },
                        },
                      );
                      assert.equal(deniedMailbox.status(), 403);
                      assert.equal(
                        (await deniedMailbox.json()).error,
                        "Customer email administration is unavailable",
                      );
                    },
                  ),
              );
            }
            await assertSignedGroupProvider(
              context,
              admin,
              meta,
              origin,
              session.csrfToken,
            );
            await roleTest.test(
              "signed group invite capability, read and idempotent rotation",
              async (inviteTest) => {
                const unsupported =
                  groups + "/" + historyGroup + "/invite-link";
                const before = meta.calls.length;
                assert.deepEqual(await read(unsupported + "/capability"), {
                  supported: false,
                  eligible: false,
                });
                assert.equal((await get(unsupported)).status(), 409);
                assert.equal(
                  (await write("POST", unsupported + "/reset", {})).status(),
                  409,
                );
                assert.equal(
                  (await get(groups + "/invalid/invite-link")).status(),
                  400,
                );
                assert.equal(
                  (
                    await context.request.post(origin + invite + "/reset", {
                      data: {},
                      headers: {
                        ...headers,
                        "content-type": "application/json",
                      },
                    })
                  ).status(),
                  400,
                );
                assert.equal(meta.calls.length, before);
                const foreign = await browser.newContext();
                try {
                  const login = await foreign.request.get(
                    origin +
                      "/auth/login?tenant_id=" +
                      tenantA +
                      "&return_to=/app",
                  );
                  assert.equal(login.status(), 200);
                  for (const suffix of ["", "/capability"]) {
                    assert.equal(
                      (
                        await foreign.request.get(origin + invite + suffix)
                      ).status(),
                      404,
                    );
                  }
                } finally {
                  await foreign.close();
                }
                assert.equal(meta.calls.length, before);

                assert.deepEqual(await read(invite + "/capability"), {
                  supported: true,
                  eligible: true,
                });
                const current = await get(invite);
                assert.equal(current.status(), 200);
                assert.match(current.headers()["cache-control"], /no-store/u);
                const { inviteLink: first } = await current.json();
                assert.ok(
                  typeof first === "string" && first === sliceSixMeta.newLink,
                  "read returns the current link",
                );
                assert.equal(await meta.checkRecipientLink(first), 200);

                const key = randomUUID();
                const rotate = (operationKey = key, path = invite + "/reset") =>
                  context.request.post(origin + path, {
                    data: {},
                    headers: {
                      ...headers,
                      "content-type": "application/json",
                      "idempotency-key": operationKey,
                    },
                  });
                const response = await rotate();
                assert.equal(response.status(), 200);
                assert.match(response.headers()["cache-control"], /no-store/u);
                const rotated = await response.json();
                assert.ok(
                  typeof rotated.inviteLink === "string" &&
                    rotated.inviteLink !== first,
                  "reset returns a changed link",
                );
                assert.equal(rotated.duplicate, false);
                assert.equal(await meta.checkRecipientLink(first), 410);
                assert.equal(
                  await meta.checkRecipientLink(rotated.inviteLink),
                  200,
                );
                await inviteTest.test(
                  "the bound group receipt survives mixed-case replays through both routes",
                  async () => {
                    const alternate = sliceSixMeta.groupId.replace("ab", "Ab");
                    for (const path of [invite + "/reset", reset]) {
                      const replayResponse = await rotate(
                        key,
                        path.replace(sliceSixMeta.groupId, alternate),
                      );
                      assert.equal(replayResponse.status(), 200);
                      const replay = await replayResponse.json();
                      assert.equal(replay.actionId, rotated.actionId);
                      assert.equal(replay.duplicate, true);
                      assert.ok(
                        replay.inviteLink === rotated.inviteLink,
                        "replay returns the current link",
                      );
                    }
                  },
                );
                const providerResets = () =>
                  meta.calls.filter(
                    ([method, path]) =>
                      method === "POST" && path.endsWith("/invite_link"),
                  ).length;
                assert.equal(
                  providerResets(),
                  2,
                  "one reset through each API surface",
                );

                meta.setEligibilityStatus(403);
                try {
                  assert.deepEqual(await read(invite + "/capability"), {
                    supported: true,
                    eligible: false,
                  });
                  assert.equal((await get(invite)).status(), 409);
                  assert.equal((await rotate()).status(), 409);
                  assert.equal(
                    (await write("POST", invite + "/reset", {})).status(),
                    409,
                  );
                  assert.equal(providerResets(), 2);
                  assert.equal(
                    meta.calls.at(-1)[1].endsWith("/groups"),
                    true,
                    "an ineligible connection stops before invite dispatch",
                  );
                } finally {
                  meta.setEligibilityStatus(200);
                }

                for (const [upstream, status] of [
                  [403, 409],
                  [503, 503],
                ]) {
                  await inviteTest.test(
                    `invite reads and successful reset replays stop after provider eligibility ${upstream}`,
                    async () => {
                      const from = meta.calls.length;
                      meta.setEligibilityStatus(upstream);
                      try {
                        for (const path of [invite + "/reset", reset]) {
                          const responses = [
                            await get(path.slice(0, -"/reset".length)),
                            await rotate(key, path),
                            await rotate(randomUUID(), path),
                          ];
                          for (const rejected of responses) {
                            assert.equal(rejected.status(), status);
                            assert.equal(
                              Object.hasOwn(
                                await rejected.json(),
                                "inviteLink",
                              ),
                              false,
                            );
                          }
                        }
                        assert.equal(
                          meta.calls
                            .slice(from)
                            .some(([, path]) => path.endsWith("/invite_link")),
                          false,
                        );
                      } finally {
                        meta.setEligibilityStatus(200);
                      }
                    },
                  );
                }

                meta.omitLinkOnReset();
                const uncertainKey = randomUUID();
                const uncertain = await rotate(uncertainKey);
                assert.equal(uncertain.status(), 503);
                assert.equal(
                  Object.hasOwn(await uncertain.json(), "inviteLink"),
                  false,
                );
                const uncertainReplay = await rotate(uncertainKey);
                assert.equal(uncertainReplay.status(), 409);
                assert.equal(
                  Object.hasOwn(await uncertainReplay.json(), "inviteLink"),
                  false,
                );
                assert.equal(
                  providerResets(),
                  3,
                  "replaying an uncertain reset never dispatches another mutation",
                );
                const reconciled = await read(invite);
                assert.ok(
                  typeof reconciled.inviteLink === "string" &&
                    reconciled.inviteLink !== rotated.inviteLink,
                  "a fresh read reconciles the current link after an uncertain reset",
                );
              },
            );
          }

          if (role === "agent") {
            const malformed = await context.request.post(origin + groupUpload, {
              headers,
              multipart: { group_id: groupId, upload_cache_id: randomUUID() },
            });
            assert.equal(malformed.status(), 400);
            assert.deepEqual(await malformed.json(), {
              error: "Choose one supported file up to 50 MB",
            });
          }
        } finally {
          await context.close();
        }
      },
    );
  }
}

async function withSignedTablet({ browser, context, origin, locale }, run) {
  const viewport = { width: 820, height: 1_180 };
  const localized = await browser.newContext({
    viewport,
    locale: languageTag(locale),
    timezoneId: "America/New_York",
    isMobile: true,
    hasTouch: true,
    storageState: await context.storageState(),
  });
  try {
    await localized.addCookies([
      { name: "wasalx_locale", value: locale, url: origin },
    ]);
    const page = await localized.newPage();
    await page.clock.setFixedTime(new Date("2026-11-28T23:30:00.000Z"));
    await run(page, getMessages(locale));
    await expect(page.locator("html")).toHaveAttribute("lang", locale);
    await expect(page.locator("html")).toHaveAttribute(
      "dir",
      textDirection(locale),
    );
  } finally {
    await localized.close();
  }
}

async function assertSignedTabletSettings(
  page,
  copy,
  { origin, defaults, read, write },
) {
  const before = await read(defaults);
  const days = before.group_history_default_retention_days === 48 ? 49 : 48;
  await page.goto(origin + "/app?view=settings&tab=groupHistory");
  const settings = await waitForTenantView(page, "settings");
  const panel = settings.locator("#settings-panel");
  const edit = panel.getByRole("button", {
    name: copy["security.privacy.edit"],
    exact: true,
  });
  await edit.click();
  const retention = panel.locator("#group-history-default-retention");
  await expect(retention).toHaveValue(
    String(before.group_history_default_retention_days),
  );
  await retention.fill(String(days));
  const [accepted] = await Promise.all([
    page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === defaults &&
        response.request().method() === "PUT",
    ),
    panel
      .getByRole("button", {
        name: copy["tenant.settings.actions.save"],
        exact: true,
      })
      .click(),
  ]);
  assert.equal(accepted.status(), 200);
  const input = accepted.request().postDataJSON();
  assert.equal(input.expectedVersion, before.version);
  await expect(
    panel.getByText(copy["tenant.settings.groupHistory.saved"], {
      exact: true,
    }),
  ).toBeVisible();
  const stale = await write("PUT", defaults, {
    ...input,
    retentionDays: days + 1,
  });
  assert.equal(stale.status(), 409);
  assert.match((await stale.json()).error, /settings changed/u);
  assert.deepEqual(await read(defaults), {
    ...before,
    version: before.version + 1,
    group_history_default_retention_days: days,
  });
  await page.reload();
  await waitForTenantView(page, "settings");
  await edit.click();
  await expect(retention).toHaveValue(String(days));
}

async function assertSignedOwnerPhone(
  t,
  { browser, context, identity, origin, read, write, defaults },
) {
  const instant = "2026-11-28T23:30:00.000Z";
  const previews = [
    { channel: "X", id: "43", metadata: { channel: "X" } },
    { channel: "TIKTOK", id: "44", metadata: { provider: "tiktok" } },
    { channel: "SLACK", id: "45", metadata: { provider: "slack" } },
    { channel: "TELEGRAM", id: "46", metadata: { channel: "TELEGRAM" } },
    { channel: "WEB_CHAT", id: "47", metadata: { channel: "WEB_CHAT" } },
    { channel: "SMS", id: "48", metadata: { provider: "twilio-sms" } },
  ];
  const openPhone = async (locale, run) => {
    const phone = await browser.newContext({
      locale: languageTag(locale),
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      storageState: await context.storageState(),
    });
    try {
      await phone.addCookies([
        { name: "wasalx_locale", value: locale, url: origin },
      ]);
      const page = await phone.newPage();
      await page.clock.setFixedTime(new Date(instant));
      await run(page, getMessages(locale));
    } finally {
      await phone.close();
    }
  };

  for (const locale of ["en", "ar"]) {
    await t.test(`${locale} 390px: filter channels and read routed email`, () =>
      openPhone(locale, async (page, copy) => {
        // Mirrors the post-delivery native SHOW/ARTICLES contract from mailbox-admin-native.rb.
        const team = { id: "2", name: "Synthetic customer support" };
        const ticket = {
          id: "42",
          number: "1042",
          title: "Synthetic inbox receiving-team proof",
          customer: "Synthetic customer",
          team: team.name,
          team_id: team.id,
          owner_id: "1",
          owner: null,
          updated_at: instant,
          closed: false,
          state: "open",
          channel: "email",
        };
        const email = conversationFromTicket(ticket);
        const items = [
          email,
          ...previews.map(({ id, metadata }) => ({
            ...email,
            kind: "other",
            id,
            ticket_number: `10${id}`,
            title: `Synthetic message ${id}`,
            ...metadata,
          })),
        ];
        const body = "A request received by the selected team.";
        const article = {
          id: "1",
          body,
          body_complete: true,
          body_sha256: createHash("sha256").update(body).digest("hex"),
          total_characters: body.length,
          internal: false,
          author: ticket.customer,
          sender: "Customer",
          created_at: instant,
          attachments: [],
        };
        identity.workspace = ({ operation, input }) => {
          switch (operation) {
            case "CHECK":
              return { allowed: true };
            case "CONVERSATION_LIST": {
              const matches = items.filter(
                (item) =>
                  !input.channel ||
                  resolveConversationChannel(item) === input.channel,
              );
              return {
                items: matches,
                next_cursor: null,
                counts: { all: matches.length, waiting: 0, mine: 0 },
              };
            }
            case "WAITING_SUMMARY":
              return { teams: [], longest: [] };
            case "CONVERSATION_START_OPTIONS":
              return { connections: [] };
            case "SAVED_REPLY_LIST":
            case "TAG_LIST":
              return { items: [], next_cursor: null, can_manage: false };
            case "FIELD_LIST":
              return { items: [], can_manage: false };
            case "CONVERSATION_FIELDS_SHOW":
              return { values: {} };
            case "LIST":
              return {
                items:
                  !input.ticket_number || input.ticket_number === ticket.number
                    ? [ticket]
                    : [],
                next_cursor: null,
              };
            case "SHOW":
              assert.equal(input.ticket_id, ticket.id);
              return {
                ...ticket,
                teams: [team],
                owners: [],
                states: [{ id: "2", name: "open", closed: false }],
                owner_team_id: team.id,
                can_update: true,
                can_reply: false,
                upload_constraints: {
                  accepted: null,
                  maximum_file_bytes: 1024,
                  maximum_files: 2,
                  maximum_total_bytes: 2048,
                },
              };
            case "ARTICLES":
              assert.equal(input.ticket_id, ticket.id);
              return { items: [article], next_cursor: null };
            case "CREATE_OPTIONS":
              return {
                can_create: false,
                groups: [],
                owners: [],
                states: [],
                customers: [],
                channels: { note: false, email: false },
              };
            default:
              assert.fail("Unexpected signed read: " + operation);
          }
        };
        try {
          await page.goto(origin + "/app?view=inbox");
          await expect(page.locator("html")).toHaveAttribute("lang", locale);
          await expect(page.locator("html")).toHaveAttribute(
            "dir",
            textDirection(locale),
          );
          const inbox = await waitForTenantView(page, "inbox");
          const list = inbox.getByRole("complementary", {
            name: copy["inboxList.list"],
            exact: true,
          });
          const conversations = list.locator("[data-conversation]");
          await expect(conversations).toHaveCount(items.length);
          await list.locator('[aria-controls~="inbox-filters"]').click();
          const filter = list.getByRole("combobox", {
            name: channelText[locale]("inboxList.channel"),
            exact: true,
          });
          for (const { channel, id } of previews) {
            const label = channelText[locale](`channels.type.${channel}`);
            await filter.selectOption({ label });
            await expect(filter).toHaveValue(channel);
            await expect(page).toHaveURL(
              new RegExp(`[?&]filter=channel-${channel}(&|$)`, "u"),
            );
            await expect(conversations).toHaveCount(1);
            await expect(conversations).toHaveAttribute(
              "data-conversation",
              `case:${id}`,
            );
            await expect(
              conversations.locator(`[data-channel="${channel}"]`),
            ).toHaveAttribute("title", label);
            await expect(conversations).toHaveAccessibleName(
              new RegExp(label, "u"),
            );
            // Switch directly from X to TikTok, then exercise clearing each filter.
            if (channel === "X") continue;
            await list
              .getByRole("button", { name: copy["inboxList.clearFilters"] })
              .click();
            await expect(filter).toHaveValue("");
            await expect(page).not.toHaveURL(/[?&]filter=/u);
            await expect(conversations).toHaveCount(items.length);
          }
          const row = inbox
            .getByRole("button")
            .filter({ hasText: ticket.title });
          await row.click();
          await expect(
            inbox.getByRole("heading", { name: ticket.customer, exact: true }),
          ).toBeVisible();
          await expect(inbox.getByText(body)).toBeVisible();
          await inbox
            .getByRole("button", {
              name: copy["conversationPieces.header.details"],
              exact: true,
            })
            .click();
          const details = page.getByRole("dialog", {
            name: copy["details.title"],
            exact: true,
          });
          await expect(
            details.getByRole("combobox", {
              name: copy["details.team"],
              exact: true,
            }),
          ).toHaveValue(team.id);
        } finally {
          identity.workspace = undefined;
        }
      }),
    );
  }

  const openChannels = async (page, locale) => {
    await page.goto(origin + "/app?view=connections");
    await expect(page.locator("html")).toHaveAttribute("lang", locale);
    await expect(page.locator("html")).toHaveAttribute(
      "dir",
      textDirection(locale),
    );
    return waitForTenantView(page, "connections");
  };

  for (const [locale, label] of [
    ["en", "Help desk not checked recently · 6 hours ago"],
    ["ar", "لم يُفحص نظام الدعم مؤخرًا · قبل ٦ ساعات"],
  ]) {
    // Clicking catalog filters scrolls past the title. Check its status in a fresh phone session.
    await t.test(
      `${locale} 390px: channel previews have no actions and respect catalog filters`,
      () =>
        openPhone(locale, async (page) => {
          const workspace = await openChannels(page, locale);
          const catalog = workspace.getByRole("region", {
            name: channelText[locale]("channels.catalog.title"),
          });
          await expect(catalog.getByRole("list")).toBeVisible();
          expect(
            await catalog.evaluate(
              (element) => element.scrollWidth <= element.clientWidth,
            ),
          ).toBe(true);
          for (const { channel } of previews) {
            const { provider, nameKey } = channelBadgeFor(channel);
            const preview = workspace.locator(
              `[data-catalog-provider="${provider}"]`,
            );
            await expect(
              preview.getByText(channelText[locale](nameKey), { exact: true }),
            ).toBeVisible();
            await expect(preview).toContainText(
              channelText[locale]("channels.catalog.status.unconfigured"),
            );
            await expect(preview.getByRole("button")).toHaveCount(0);
            await expect(preview.getByRole("link")).toHaveCount(0);
          }
          const filters = workspace.getByRole("group", {
            name: channelText[locale]("channels.catalog.filterLabel"),
          });
          for (const value of ["available", "connected"]) {
            const button = filters.getByRole("button", {
              name: channelText[locale](`channels.catalog.filter.${value}`),
            });
            await button.click();
            await expect(button).toHaveAttribute("aria-pressed", "true");
            for (const { channel } of previews) {
              const { provider } = channelBadgeFor(channel);
              await expect(
                workspace.locator(`[data-catalog-provider="${provider}"]`),
              ).toHaveCount(0);
            }
          }
        }),
    );

    // The fixture portal always shows its sample label here, so only a signed workspace proves this tag.
    await t.test(
      `${locale}: an old help desk check is neutral beside the title`,
      () =>
        openPhone(locale, async (page, copy) => {
          const zammad = {
            state: "WORKING",
            last_healthy_at: "2026-11-28T17:30:00.000Z",
            check_interval_seconds: 600,
            stale_after_seconds: 1_800,
            stale: true,
          };
          await page.route("**/api/dashboard", async (route) => {
            const response = await route.fetch();
            const body = await response.json();
            body.data.health = { ...body.data.health, status: "operational" };
            body.data.health.zammad = zammad;
            await route.fulfill({ response, json: body });
          });
          const refresh = () =>
            page.evaluate(() =>
              document.dispatchEvent(new Event("visibilitychange")),
            );
          await openChannels(page, locale);
          await refresh();
          const tag = page
            .getByRole("main")
            .locator("[data-hue]")
            .filter({ hasText: label });
          for (const width of [390, 1440]) {
            await page.setViewportSize({ width, height: 844 });
            await expect(tag).toHaveAttribute("data-hue", "gray");
            await expect(tag).toBeInViewport({ ratio: 1 });
          }
          zammad.state = "DEGRADED";
          await refresh();
          await expect(
            page
              .getByRole("main")
              .locator("[data-hue=coral]")
              .filter({ hasText: copy["tenant.environment.liveAttention"] }),
          ).toBeVisible();
          await expect(tag).toHaveCount(0);
        }),
    );
  }

  await t.test(
    "ar 390px: owner sees a signed stale settings write rejected",
    () =>
      openPhone("ar", async (page, copy) => {
        const before = await read(defaults);
        await page.goto(origin + "/app?view=settings&tab=groupHistory");
        await expect(page.locator("html")).toHaveAttribute("lang", "ar");
        await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
        const panel = page.locator("#settings-panel");
        await panel
          .getByRole("button", {
            name: copy["security.privacy.edit"],
            exact: true,
          })
          .click();
        const retention = panel.locator("#group-history-default-retention");
        await expect(retention).toHaveValue(
          String(before.group_history_default_retention_days),
        );
        const draftDays =
          before.group_history_default_retention_days === 44 ? 46 : 44;
        const savedDays =
          before.group_history_default_retention_days === 45 ? 47 : 45;
        await retention.fill(String(draftDays));

        const accepted = await write("PUT", defaults, {
          enabled: before.group_workspace_enabled,
          visibility: before.group_history_default_visibility,
          retentionDays: savedDays,
          expectedVersion: before.version,
        });
        assert.equal(accepted.status(), 200);
        const save = page.waitForResponse(
          (response) =>
            new URL(response.url()).pathname === defaults &&
            response.request().method() === "PUT",
        );
        await panel
          .getByRole("button", {
            name: copy["tenant.settings.actions.save"],
            exact: true,
          })
          .click();
        const stale = await save;
        assert.equal(stale.status(), 409);
        assert.equal(
          stale.request().postDataJSON().expectedVersion,
          before.version,
        );
        assert.match((await stale.json()).error, /settings changed/u);
        await expect(panel.getByRole("alert")).toContainText(
          copy["common.errors.conflict"],
        );
        await expect(retention).toHaveValue(String(draftDays));
        await expect(
          panel.getByText(copy["tenant.settings.groupHistory.saved"], {
            exact: true,
          }),
        ).toHaveCount(0);
        assert.deepEqual(await read(defaults), {
          ...before,
          version: before.version + 1,
          group_history_default_retention_days: savedDays,
        });
      }),
  );
}

async function assertSignedGroupHistory({
  admin,
  browser,
  context,
  identity,
  role,
  roleTest,
  write,
  groupId,
  actor,
  origin,
}) {
  const groupAdmin = role === "tenant_owner" || role === "tenant_admin";
  const inbox = (operation, input = {}) =>
    write("POST", "/api/inbox", { operation, input });
  const claims = {
    tenantId: tenantB,
    instanceId: sliceSixInstance,
    userId: "42",
    groupIds: [],
    groupAdmin,
  };
  let previousQuery = Promise.resolve();
  const withTenant = (scope, run) => {
    assert.equal(scope, tenantB);
    const query = previousQuery.then(() =>
      withConnectionFixtureTenant(admin, async (client) => {
        await client.query("SET LOCAL ROLE wasalx_app");
        return run(client);
      }),
    );
    previousQuery = query.then(
      () => undefined,
      () => undefined,
    );
    return query;
  };
  const groups = new ZammadGroupWorkspaceController(
    {
      withTenant,
      rows: (scope, sql, params) =>
        withTenant(
          scope,
          async (client) => (await client.query(sql, params)).rows,
        ),
    },
    { verify: async () => claims },
    { wake: async () => assert.fail("A revoked send woke delivery") },
  );
  identity.workspace = async ({ operation, input }) => {
    switch (operation) {
      case "GROUP_LIST":
        return groups.groups(
          "fixture",
          undefined,
          input.after,
          input.limit,
          input.scope,
          input.selected,
        );
      case "CONVERSATION_LIST": {
        // The list a person sees is the real access decision of the group workspace.
        const page = await groups.groups(
          "fixture",
          undefined,
          input.after,
          "50",
          "ALL",
        );
        const items = page.items
          .filter((item) => !input.query || item.name.includes(input.query))
          .map((item) => ({
            kind: "group",
            id: item.id,
            ticket_number: null,
            title: item.name,
            name: item.name,
            preview: null,
            last_sender: "customer",
            last_at: "2026-11-28T23:30:00.000Z",
            waiting_since: null,
            unread: item.unread_count,
            state: null,
            closed: false,
            team: null,
            team_id: null,
            owner: null,
            owner_id: null,
            mine: item.access_scope === "MY",
            bot: false,
            tags: [],
            connection_id: null,
            connection_name: null,
            delivery_failed: false,
          }));
        return {
          items,
          next_cursor: null,
          counts: {
            all: items.length,
            waiting: 0,
            mine: items.filter((item) => item.mine).length,
          },
        };
      }
      case "GROUP_PARTICIPANTS":
        return [];
      case "GROUP_SHOW": {
        const page = await groups.groups(
          "fixture",
          undefined,
          undefined,
          "1",
          "ALL",
          input.group_id,
        );
        assert.equal(page.items[0]?.id, input.group_id);
        return page.items[0];
      }
      case "GROUP_MESSAGES": {
        assert.ok(
          Object.keys(input).every((key) =>
            ["group_id", "before"].includes(key),
          ),
        );
        const rows = await groups.messages(
          "fixture",
          input.group_id,
          input.before,
          "51",
        );
        const items = rows.slice(0, 50);
        return {
          items,
          next_cursor: rows.length > 50 ? items.at(-1).id : null,
        };
      }
      case "GROUP_TICKETS":
        return { items: [], next_cursor: null };
      case "GROUP_CHECK":
        return { allowed: true };
      case "GROUP_READ":
        return groups.markRead("fixture", input.group_id, {
          messageId: input.message_id,
        });
      case "GROUP_SEND":
        return groups.send(
          "fixture",
          "group-workspace:42:" + input.request_token,
          input.group_id,
          { message: input.message, agentDisplayName: "Synthetic Agent" },
        );
      default:
        assert.fail("Unexpected native group operation: " + operation);
    }
  };
  let grant;
  try {
    for (const locale of ["en", "ar"]) {
      await roleTest.test(
        `${locale} 390px: ${role} sees assigned history through message 201`,
        async () => {
          const copy = getMessages(locale);
          const phone = await browser.newContext({
            locale: languageTag(locale),
            timezoneId: "America/New_York",
            viewport: { width: 390, height: 844 },
            isMobile: true,
            hasTouch: true,
            storageState: await context.storageState(),
          });
          let mobileGrant;
          try {
            await phone.addCookies([
              { name: "wasalx_locale", value: locale, url: origin },
            ]);
            const page = await phone.newPage();
            page.setDefaultTimeout(8_000);
            const instant = "2026-11-28T23:30:00.000Z";
            await page.clock.setFixedTime(new Date(instant));
            const inboxUrl = origin + "/app?view=inbox&workspace=groups";
            const conversations = page.waitForResponse(
              (response) =>
                new URL(response.url()).pathname === "/api/inbox" &&
                response.request().postDataJSON()?.operation ===
                  "CONVERSATION_LIST",
            );
            await page.goto(inboxUrl);
            await expect(page.locator("html")).toHaveAttribute("lang", locale);
            const inbox = await waitForTenantView(page, "inbox");
            const zero = await conversations;
            assert.equal(zero.status(), 200);
            assert.deepEqual(
              (await zero.json()).items.map(({ id, mine }) => [id, mine]),
              groupAdmin ? [[groupId, false]] : [],
            );
            const group = page.locator(
              `[data-conversation="group:${groupId}"]`,
            );
            if (groupAdmin) {
              await expect(group).toContainText("Slice Six History");
              await expect(group).not.toContainText(copy["inboxList.yours"]);
            } else {
              await expect(
                inbox.getByText(copy["inboxList.empty"], { exact: true }),
              ).toBeVisible();
              await expect(group).toHaveCount(0);
            }

            ({
              rows: [mobileGrant],
            } = await withTenant(tenantB, (client) =>
              client.query(
                `
            INSERT INTO group_workspace_grants (tenant_id,whatsapp_group_id,subject_type,subject_external_id,created_by)
            VALUES ($1,$2,'USER','42',$3) RETURNING id
          `,
                [tenantB, groupId, actor],
              ),
            ));
            await page.reload();
            await expect(group).toContainText(copy["inboxList.yours"]);
            await group.click();
            const history = page.getByRole("region", {
              name: copy["groups.history"],
            });
            const messages = history.locator("[data-message-id]");
            const older = history.getByRole("button", {
              name: copy["groups.older"],
              exact: true,
            });
            const message = (number) =>
              history.getByText(`Slice Six message ${number}`, { exact: true });
            // Only the rows near the screen are in the page, whatever was loaded.
            const assertBounded = async () =>
              assert.ok((await messages.count()) < 50);
            await expect(message(201)).toBeInViewport();
            await assertBounded();
            let oldest = 152;
            for (const size of [50, 50, 50, 1]) {
              const [response] = await Promise.all([
                page.waitForResponse((result) => {
                  if (new URL(result.url()).pathname !== "/api/inbox")
                    return false;
                  const { operation, input } = result.request().postDataJSON();
                  return (
                    operation === "GROUP_MESSAGES" && Boolean(input.before)
                  );
                }),
                older.click(),
              ]);
              assert.equal((await response.json()).items.length, size);
              // The earlier messages stand above the one being read, which keeps its place.
              await expect(message(oldest - 1)).toBeAttached();
              await expect(message(oldest)).toBeInViewport();
              await assertBounded();
              oldest -= size;
            }
            assert.equal(oldest, 1);
            await expect(older).toHaveCount(0);
            const read = await readHistory(history);
            assert.deepEqual(
              read.texts,
              Array.from(
                { length: 201 },
                (_, index) => "Slice Six message " + (index + 1),
              ),
            );
            assert.ok(read.mostInPage < 50);
            await expect(message(201)).toBeInViewport();
            const latest = messages.last().locator("time");
            await expect(latest).toHaveAttribute("datetime", instant);
            await expect(latest).toHaveAttribute(
              "title",
              new Intl.DateTimeFormat(languageTag(locale), {
                dateStyle: "medium",
                timeStyle: "short",
                timeZone: "America/New_York",
              }).format(new Date(instant)),
            );
            await expect(latest).toHaveText(
              new Intl.DateTimeFormat(languageTag(locale), {
                timeStyle: "short",
                timeZone: "America/New_York",
              }).format(new Date(instant)),
            );
          } finally {
            await phone.close();
            if (mobileGrant)
              await withTenant(tenantB, (client) =>
                client.query(
                  "DELETE FROM group_workspace_grants WHERE tenant_id=$1 AND id=$2",
                  [tenantB, mobileGrant.id],
                ),
              );
          }
        },
      );
    }
    const zero = await inbox("GROUP_LIST", { scope: "ALL" });
    assert.equal(zero.status(), 200);
    assert.deepEqual(
      (await zero.json()).items.map(({ id, access_scope }) => [
        id,
        access_scope,
      ]),
      groupAdmin ? [[groupId, "UNASSIGNED"]] : [],
      role + " with zero grants",
    );

    ({
      rows: [grant],
    } = await withConnectionFixtureTenant(admin, (client) =>
      client.query(
        `
      INSERT INTO group_workspace_grants (tenant_id,whatsapp_group_id,subject_type,subject_external_id,created_by)
      VALUES ($1,$2,'USER','42',$3) RETURNING id
    `,
        [tenantB, groupId, actor],
      ),
    ));
    const granted = await inbox("GROUP_LIST", { scope: "ALL" });
    assert.equal(granted.status(), 200);
    assert.deepEqual(
      (await granted.json()).items.map(({ id, access_scope }) => [
        id,
        access_scope,
      ]),
      [[groupId, "MY"]],
    );

    if (role === "agent") {
      for (const locale of ["en", "ar"]) {
        await roleTest.test(
          `${locale} 820px: agent reads assigned Group Inbox history`,
          () =>
            withSignedTablet(
              { browser, context, origin, locale },
              async (page, copy) => {
                await page.goto(origin + "/app?view=inbox&workspace=groups");
                const inbox = await waitForTenantView(page, "inbox");
                const group = inbox.locator(
                  `[data-conversation="group:${groupId}"]`,
                );
                await expect(group).toContainText("Slice Six History");
                await expect(group).toContainText(copy["inboxList.yours"]);
                const [response] = await Promise.all([
                  page.waitForResponse((result) => {
                    if (
                      new URL(result.url()).pathname !== "/api/inbox" ||
                      result.request().method() !== "POST"
                    )
                      return false;
                    const { operation, input } = result
                      .request()
                      .postDataJSON();
                    return (
                      operation === "GROUP_MESSAGES" &&
                      input.group_id === groupId
                    );
                  }),
                  group.click(),
                ]);
                assert.equal(response.status(), 200);
                const { items, next_cursor } = await response.json();
                assert.equal(items.length, 50);
                assert.equal(items[0].message_text, "Slice Six message 201");
                assert.equal(next_cursor, items.at(-1).id);
                const history = inbox.getByRole("region", {
                  name: copy["groups.history"],
                  exact: true,
                });
                const message = ({ message_text }) =>
                  history.getByText(message_text, { exact: true });
                assert.equal(
                  items.at(-1).message_text,
                  "Slice Six message 152",
                );
                await expect(message(items[0])).toBeInViewport();
                const read = await readHistory(history);
                assert.deepEqual(
                  read.texts,
                  items.map(({ message_text }) => message_text).reverse(),
                );
                assert.ok(read.mostInPage < 50);
                await expect(message(items[0])).toBeInViewport();
                await history.evaluate((region) => region.scrollTo(0, 0));
                await expect(message(items.at(-1))).toBeInViewport();
                await expect(
                  history.getByRole("button", {
                    name: copy["groups.older"],
                    exact: true,
                  }),
                ).toBeInViewport();
              },
            ),
        );
      }
    }

    const texts = [];
    let before;
    for (const count of [50, 50, 50, 50, 1]) {
      const result = await inbox("GROUP_MESSAGES", {
        group_id: groupId,
        ...(before ? { before } : {}),
      });
      assert.equal(result.status(), 200, role + " history page");
      const { items, next_cursor } = await result.json();
      assert.equal(items.length, count);
      texts.push(...items.map(({ message_text }) => message_text));
      assert.equal(next_cursor, count < 50 ? null : items.at(-1).id);
      before = next_cursor;
    }
    assert.deepEqual(
      texts,
      Array.from(
        { length: 201 },
        (_, index) => "Slice Six message " + (201 - index),
      ),
    );

    if (role === "tenant_admin") {
      const page = await context.newPage();
      try {
        const displayed = new Intl.DateTimeFormat("en", {
          dateStyle: "medium",
          timeStyle: "short",
          timeZone: "America/New_York",
        }).format(new Date("2026-11-28T23:30:00.000Z"));
        await page.goto(
          origin + "/app?view=inbox&workspace=groups&group=" + groupId,
        );
        const message = page
          .getByRole("region", { name: "Messages", exact: true })
          .locator("[data-message-id]")
          .filter({ hasText: "Slice Six message 201" });
        await expect(message.locator("time")).toHaveAttribute(
          "datetime",
          "2026-11-28T23:30:00.000Z",
        );
        await expect(message.locator("time")).toHaveAttribute(
          "title",
          displayed,
        );
      } finally {
        await page.close();
      }
    }

    if (role === "agent") {
      const readEffects = () =>
        tenantWriteEvidence(admin, [
          "delivery_outbox",
          "group_workspace_operation_receipts",
        ]);
      const before = await readEffects();
      const prepared = {
        group_id: groupId,
        request_token: randomUUID(),
        message: "Prepared before revocation",
      };
      const removed = await withConnectionFixtureTenant(admin, (client) =>
        client.query(
          "DELETE FROM group_workspace_grants WHERE tenant_id=$1 AND id=$2",
          [tenantB, grant.id],
        ),
      );
      assert.equal(removed.rowCount, 1);
      grant = undefined;
      const stale = await inbox("GROUP_SEND", prepared);
      assert.equal(stale.status(), 403);
      assert.deepEqual(await stale.json(), {
        error: "Group access is unavailable",
        code: "GROUP_ACCESS_DENIED",
        group_id: groupId,
      });
      assert.deepEqual(await readEffects(), before);
    }
  } finally {
    identity.workspace = undefined;
    await previousQuery;
    if (grant)
      await withConnectionFixtureTenant(admin, (client) =>
        client.query(
          "DELETE FROM group_workspace_grants WHERE tenant_id=$1 AND id=$2",
          [tenantB, grant.id],
        ),
      );
  }
}

async function withSignedWorkflowTenant(admin, actor, tenantId, name, run) {
  const readTenant = (work) =>
    withConnectionFixtureTenant(admin, work, tenantId);
  await readTenant(async (client) => {
    await client.query(
      "INSERT INTO tenants (id,name,slug,state) VALUES ($1,$2,$3,'ACTIVE')",
      [tenantId, name, "signed-workflow-" + tenantId],
    );
    await client.query(
      "INSERT INTO tenant_memberships (tenant_id,user_id,role) VALUES ($1,$2,'tenant_admin')",
      [tenantId, actor],
    );
  });
  try {
    await run(readTenant);
  } finally {
    await readTenant((client) =>
      client.query(
        "DELETE FROM tenant_memberships WHERE tenant_id=$1 AND user_id=$2",
        [tenantId, actor],
      ),
    );
  }
}

async function withConnectionFixtureTenant(admin, run, tenantId = tenantB) {
  await admin.query("BEGIN");
  try {
    await admin.query("SELECT set_config('app.tenant_id', $1, true)", [
      tenantId,
    ]);
    const result = await run(admin);
    await admin.query("COMMIT");
    return result;
  } catch (error) {
    await admin.query("ROLLBACK");
    throw error;
  }
}

async function connectionWriteEvidence(admin) {
  const tables = [
    "connections",
    "provider_sessions",
    "webhook_routes",
    "connection_operations",
    "connection_auth_actions",
    "meta_signup_attempts",
    "client_routing_integrations",
    "client_routing_oauth_states",
    "client_routing_sync_jobs",
    "consent_records",
    "audit_events",
  ];
  return tenantWriteEvidence(admin, tables);
}

async function tenantWriteEvidence(admin, tables) {
  const {
    rows: [evidence],
  } = await withConnectionFixtureTenant(admin, (client) =>
    client.query(
      `SELECT ${tables
        .map(
          (table) =>
            `(SELECT md5(COALESCE(jsonb_agg(to_jsonb(effect) ORDER BY to_jsonb(effect)::text), '[]')::text)
          FROM ${table} effect WHERE tenant_id=$1) AS ${table}`,
        )
        .join(",")}`,
      [tenantB],
    ),
  );
  return evidence;
}

async function assertConnectionPagination(admin, context, origin) {
  await withConnectionFixtureTenant(admin, (client) =>
    client.query(
      `
    INSERT INTO connections (id,tenant_id,name,provider,engine,state,secret_reference,created_at)
    SELECT ('23000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid, $1,
           'Paged connection '||n, 'WAHA', 'GOWS', 'PAUSED', 'secret://fixture/waha',
           statement_timestamp()-interval '1 day'
      FROM generate_series(1,201) AS sequence(n)
  `,
      [tenantB],
    ),
  );
  await readPagedConnection(context, origin, "en");
}

/**
 * Reads a group history as a person does, from its first loaded message to its last, less than one screen at a time.
 * Returns the messages in the order they came on screen, and the most rows that were in the page at once.
 */
function readHistory(history) {
  return history.evaluate(async (region) => {
    const painted = () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      );
    // page.clock.setFixedTime replaces requestAnimationFrame with a timer that can fire
    // before Chromium dispatches the scroll event for a programmatic scrollTop jump.
    const moveTo = async (target) => {
      const before = region.scrollTop;
      let onScroll;
      const scrolled = new Promise((resolve) => {
        onScroll = resolve;
      });
      region.addEventListener("scroll", onScroll, { once: true });
      region.scrollTop = target;
      if (region.scrollTop === before) {
        region.removeEventListener("scroll", onScroll);
        return;
      }
      await scrolled;
    };
    const seen = new Map();
    let mostInPage = 0;
    await moveTo(0);
    for (;;) {
      await painted();
      const { top, bottom } = region.getBoundingClientRect();
      const rows = [...region.querySelectorAll("[data-message-id]")];
      mostInPage = Math.max(mostInPage, rows.length);
      const onScreen = rows.filter((row) => {
        const place = row.getBoundingClientRect();
        return place.bottom > top && place.top < bottom;
      });
      if (!onScreen.length)
        throw new Error(`The history is empty at ${region.scrollTop}`);
      for (const row of onScreen)
        seen.set(
          row.dataset.messageId,
          /Slice Six message \d+/u.exec(row.innerText)?.[0],
        );
      const from = region.scrollTop;
      if (from + region.clientHeight >= region.scrollHeight - 1)
        return { texts: [...seen.values()], mostInPage };
      await moveTo(from + region.clientHeight * 0.8);
      if (region.scrollTop <= from)
        throw new Error(`The history does not scroll past ${from}`);
    }
  });
}

// These fixtures have no verified working session, even on rows with a heartbeat.
async function expectCatalogTotals(page, locale, configured) {
  const row = page.locator('[data-catalog-provider="waha"]');
  const counts = channelText[locale]("channels.catalog.counts", {
    count: formatNumber(0, locale),
    total: formatNumber(configured, locale),
  });
  const ratio = row.getByTitle(counts, { exact: true });
  await expect(ratio).toBeVisible();
  await expect(ratio.locator("bdi")).toHaveText(
    `${formatNumber(0, locale)} / ${formatNumber(configured, locale)}`,
  );
  await expect(row).toContainText(
    channelText[locale]("channels.catalog.status.configured"),
  );
}

async function readPagedConnection(context, origin, locale) {
  const copy = getMessages(locale);
  const finalConnectionId = "23000000-0000-4000-8000-000000000001";
  const finalConnectionName = "Paged connection 1";
  const page = await context.newPage();
  try {
    await page.goto(`${origin}/app?view=connections`);
    await expect(page.locator("html")).toHaveAttribute("lang", locale);
    await expect(page.locator("html")).toHaveAttribute(
      "dir",
      textDirection(locale),
    );
    const workspace = await waitForTenantView(page, "connections");
    const catalog = workspace.getByRole("region", {
      name: copy["tenant.connections.messagingTitle"],
      exact: true,
    });
    const actions = catalog.locator("[data-connection-action]");
    await expect(actions).toHaveCount(MAX_LIST_PAGE_SIZE);
    await expectCatalogTotals(page, locale, 202);
    const search = catalog.getByRole("textbox", {
      name: copy["tenant.connections.search"],
    });
    await search.fill("BETA-ONLY-CONNECTION");
    await expect(actions).toHaveCount(1);
    await expectCatalogTotals(page, locale, 202);
    await search.clear();
    await expect(actions).toHaveCount(MAX_LIST_PAGE_SIZE);
    const finalName = catalog.getByText(finalConnectionName, { exact: true });
    await expect(finalName).toHaveCount(0);
    const cursor = await actions.last().getAttribute("data-connection-action");
    assert.ok(cursor);
    const more = catalog.getByRole("button", {
      name: copy["tenant.connections.loadMore"],
      exact: true,
    });
    const [continuation] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.request().method() === "GET" &&
          new URL(response.url()).pathname === "/api/connections",
      ),
      more.click(),
    ]);
    assert.equal(
      new URL(continuation.url()).searchParams.get("cursor"),
      cursor,
    );
    assert.equal(continuation.status(), 200);
    assert.equal(continuation.headers()[LIST_CURSOR_HEADER], undefined);
    await finalName.waitFor();
    await expectCatalogTotals(page, locale, 202);
    await expect(more).toHaveCount(0);
    const names = await catalog
      .locator("[data-connection-action] > bdi")
      .allTextContents();
    assert.deepEqual(names, [
      "BETA-ONLY-CONNECTION",
      ...Array.from(
        { length: 201 },
        (_, index) => `Paged connection ${201 - index}`,
      ),
    ]);

    const row = catalog
      .getByRole("listitem")
      .filter({ has: page.getByText(finalConnectionName, { exact: true }) });
    await row
      .getByRole("button", {
        name: copy["tenant.connections.viewNamed"].replace(
          "{name}",
          finalConnectionName,
        ),
        exact: true,
      })
      .click();
    await page.waitForURL(
      `**/app?view=connections&connection=${finalConnectionId}`,
    );
    const dialog = page.getByRole("dialog", {
      name: copy["tenant.connection.detailsLabel"],
      exact: true,
    });
    await expect(
      dialog.getByRole("heading", { name: finalConnectionName, exact: true }),
    ).toBeVisible();
    const readback = await context.request.get(
      `${origin}/api/connections/${finalConnectionId}`,
    );
    assert.equal(readback.status(), 200);
    const { id, name, state } = await readback.json();
    assert.deepEqual(
      { id, name, state },
      { id: finalConnectionId, name: finalConnectionName, state: "PAUSED" },
    );
  } finally {
    await page.close();
  }
}

async function assertConnectionLifecycleRace(admin, context, origin) {
  await withConnectionFixtureTenant(admin, async (client) => {
    await client.query(
      "UPDATE connections SET state='PAUSED' WHERE tenant_id=$1 AND id=$2",
      [tenantB, connectionB],
    );
    await client.query(
      `
      INSERT INTO webhook_routes (tenant_id,connection_id,provider,route_token_sha256,hmac_secret_reference)
      VALUES ($1,$2,'WAHA',repeat('f',64),'secret://'||$1::uuid::text||'/connections/'||$2::uuid::text||'/webhook')
    `,
      [tenantB, connectionB],
    );
  });

  const pages = await Promise.all([context.newPage(), context.newPage()]);
  const bothSubmitted = Promise.withResolvers();
  const submitted = [];
  const detailPath = `/api/connections/${connectionB}`;
  try {
    const contenders = await Promise.all(
      pages.map(async (page, index) => {
        const action = index === 0 ? "start" : "restart";
        const path = `${detailPath}/${action}`;
        await page.clock.install();
        await page.route(`**${path}`, async (route) => {
          assert.equal(route.request().method(), "POST");
          submitted.push(route.request().headers()["idempotency-key"]);
          if (submitted.length === pages.length) bothSubmitted.resolve();
          await bothSubmitted.promise;
          await route.continue();
        });
        await page.goto(
          `${origin}/app?view=connections&connection=${connectionB}`,
        );
        const dialog = page.getByRole("dialog", { name: "Number details" });
        await dialog
          .getByRole("heading", { name: "Number paused", exact: true })
          .waitFor();
        const button = dialog.getByRole("button", {
          name: index === 0 ? "Start" : "Reconnect",
          exact: true,
        });
        return { page, dialog, path, action, button };
      }),
    );
    const results = await Promise.all(
      contenders.map(async (contender) => {
        const [response] = await Promise.all([
          contender.page.waitForResponse(
            (response) => new URL(response.url()).pathname === contender.path,
          ),
          contender.button.click(),
        ]);
        return { ...contender, response };
      }),
    );
    assert.deepEqual(
      results.map(({ response }) => response.status()).sort(),
      [202, 409],
    );
    const winner = results.find(({ response }) => response.status() === 202);
    const loser = results.find(({ response }) => response.status() === 409);
    const accepted = await winner.response.json();
    assert.equal(accepted.duplicate, false);
    await loser.dialog
      .getByRole("alert")
      .getByText("This change is not confirmed", { exact: true })
      .waitFor();
    await loser.page.bringToFront();
    await loser.page.clock.fastForward(30_100);
    await loser.dialog
      .getByRole("heading", { name: "Connecting to WhatsApp", exact: true })
      .waitFor();
    const winnerAction = winner.action === "start" ? "Start" : "Reconnect";
    await loser.dialog
      .locator(".connection-detail-operation")
      .getByText(winnerAction, { exact: true })
      .waitFor();
    // The action is gone, or stays but cannot be pressed, while the winner runs.
    assert.equal(
      (await loser.button.count()) === 0 || (await loser.button.isDisabled()),
      true,
    );
    assert.equal(submitted.length, 2);
    assert.ok(submitted.every(Boolean) && new Set(submitted).size === 2);
    const { rows } = await withConnectionFixtureTenant(admin, (client) =>
      client.query(
        `
      SELECT id,operation_type,state,
             (SELECT count(*)::int FROM audit_events
               WHERE tenant_id=$1 AND target_type='connection' AND target_id=$2::uuid::text
                 AND new_value->>'operation_id'=operation.id::text) AS audited
        FROM connection_operations operation WHERE tenant_id=$1 AND connection_id=$2
    `,
        [tenantB, connectionB],
      ),
    );
    assert.deepEqual(rows, [
      {
        id: accepted.operation.id,
        operation_type: winner.action.toUpperCase(),
        state: "QUEUED",
        audited: 1,
      },
    ]);
  } finally {
    bothSubmitted.resolve();
    await Promise.all(pages.map((page) => page.close()));
  }
}

async function assertWorkspacePaging(resources, origin) {
  const { admin, browser } = resources;
  const context = await browser.newContext();
  try {
    const tenantIds = Array.from({ length: 101 }, () => randomUUID()).sort();
    const backupOwner = randomUUID();
    const userId = "30000000-0000-4000-8000-000000000003";
    await admin.query(
      `INSERT INTO tenants (id,name,slug,state)
       SELECT id,'Paging workspace','paging-'||id,'ACTIVE'
       FROM unnest($1::uuid[]) AS fixture(id)`,
      [tenantIds],
    );
    await admin.query(
      `INSERT INTO users (id,oidc_subject,email,display_name)
       VALUES ($1,'paging-backup-owner','paging-owner@example.test','Paging owner')`,
      [backupOwner],
    );
    for (const tenantId of [...tenantIds, tenantA]) {
      await withFixtureTenant(admin, tenantId, () =>
        admin.query(
          "INSERT INTO tenant_memberships (tenant_id,user_id,role) VALUES ($1,$2,$3)",
          tenantId === tenantA
            ? [tenantId, backupOwner, "tenant_owner"]
            : [tenantId, userId, "auditor"],
        ),
      );
    }

    const page = await context.newPage();
    await waitForApplication(page, resources, () =>
      page.goto(`${origin}/auth/login?tenant_id=${tenantA}&return_to=/app`),
    );
    await page.close();
    assert.equal(
      (await portalSession(context, resources.redis, origin)).value.tenantId,
      tenantA,
    );

    const read = async (cursor, status = 200) => {
      const url = new URL("/api/workspaces", origin);
      if (cursor) url.searchParams.set("cursor", cursor);
      const response = await context.request.get(url.toString());
      assert.equal(response.status(), status);
      assert.equal(response.headers()["cache-control"], "private, no-store");
      const body = await response.text();
      assert.ok(Buffer.byteLength(body) <= 256 * 1024);
      return {
        workspaces: JSON.parse(body).data,
        next: response.headers()["x-next-cursor"],
      };
    };

    const first = await read();
    assert.deepEqual(
      first.workspaces
        .filter((item) => item.current)
        .map(({ id, role }) => ({ id, role })),
      [{ id: tenantA, role: "tenant_owner" }],
    );
    assert.ok(first.next);
    const rest = await read(first.next);
    assert.equal(rest.next, undefined);
    assert.ok(rest.workspaces.every((item) => !item.current));
    assert.deepEqual(
      [...first.workspaces, ...rest.workspaces].map((item) => item.id),
      [tenantA, ...tenantIds, tenantB],
    );

    const lateTenant = tenantIds.at(-1);
    await withFixtureTenant(admin, lateTenant, () =>
      admin.query(
        "DELETE FROM tenant_memberships WHERE tenant_id=$1 AND user_id=$2",
        [lateTenant, userId],
      ),
    );
    const visible = await read(first.next);
    assert.deepEqual(
      visible.workspaces.map((item) => item.id),
      rest.workspaces.map((item) => item.id).filter((id) => id !== lateTenant),
    );

    const boundary = first.workspaces.at(-1).id;
    await withFixtureTenant(admin, boundary, () =>
      admin.query(
        "DELETE FROM tenant_memberships WHERE tenant_id=$1 AND user_id=$2",
        [boundary, userId],
      ),
    );
    await read(first.next, 409);
    const restarted = await read();
    assert.ok(restarted.next);
    const restartedRest = await read(restarted.next);
    assert.deepEqual(
      [...restarted.workspaces, ...restartedRest.workspaces].map(
        (item) => item.id,
      ),
      [
        tenantA,
        ...tenantIds.filter((id) => id !== boundary && id !== lateTenant),
        tenantB,
      ],
    );

    await withFixtureTenant(admin, tenantA, () =>
      admin.query(
        "UPDATE tenant_memberships SET role='supervisor' WHERE tenant_id=$1 AND user_id=$2",
        [tenantA, userId],
      ),
    );
    const changed = await read();
    assert.equal(
      changed.workspaces.find((item) => item.current)?.role,
      "supervisor",
    );

    await withFixtureTenant(admin, tenantA, () =>
      admin.query(
        "UPDATE tenant_memberships SET state='SUSPENDED' WHERE tenant_id=$1 AND user_id=$2",
        [tenantA, userId],
      ),
    );
    await read(undefined, 403);
    await read(restarted.next, 403);
    console.log(
      "Signed workspace discovery passed: bounded pages, restart, current role and revocation",
    );
  } finally {
    await context.close();
  }
}

async function assertBackchannelBoundary(
  resources,
  original,
  first,
  origin,
  childEnv,
) {
  const { browser, identity, redis } = resources;
  const rowKey = (id) => `wasalx:portal:session:${id}`;
  const claimKey = (id) => `wasalx:portal:session-refresh:${id}`;
  const read = (context) => context.request.get(`${origin}/api/workspaces`);
  const submit = (token, encodedBody) =>
    fetch(`${origin}/auth/backchannel-logout`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: encodedBody ?? new URLSearchParams({ logout_token: token }),
      redirect: "manual",
      signal: AbortSignal.timeout(5_000),
    });
  const contexts = [];
  const login = async (sameProviderContext) => {
    const context = await browser.newContext();
    contexts.push(context);
    if (sameProviderContext) {
      const cookie = (await sameProviderContext.cookies(identity.origin)).find(
        (value) => value.name === "wasalx_identity_session",
      );
      assert.ok(cookie);
      await context.addCookies([cookie]);
    }
    // The shell's readiness covers its own workspace and role check; close it before the grant barriers.
    const page = await context.newPage();
    await waitForApplication(page, resources, () =>
      page.goto(`${origin}/auth/login?tenant_id=${tenantA}&return_to=/app`),
    );
    await page.close();
    const stored = await portalSession(context, redis, origin);
    const workspaces = await read(context);
    assert.equal(
      workspaces.status(),
      200,
      "The workspace API must accept the new portal session",
    );
    const current = (await workspaces.json()).data.find(
      (workspace) => workspace.current,
    );
    assert.equal(current?.id, tenantA);
    assert.equal(
      current.role,
      stored.value.role,
      "The session role must match the workspace role",
    );
    assert.equal(stored.value.role, "tenant_owner");
    return { context, ...stored };
  };
  const due = async (
    stored,
    expiresAt = Math.floor(Date.now() / 1_000) + 30,
  ) => {
    const value = { ...stored.value, expiresAt };
    await redis.set(rowKey(stored.id), JSON.stringify(value), "KEEPTTL");
    return value;
  };
  try {
    const peer = await login(original);
    const other = await login();
    assert.deepEqual(first.value.oidcBinding, peer.value.oidcBinding);
    assert.notEqual(first.id, peer.id);
    assert.notEqual(first.value.oidcBinding.sid, other.value.oidcBinding.sid);
    assert.equal(
      first.value.subject,
      other.value.subject,
      "SID scope, not user eviction",
    );
    const before = await redis.mget(
      rowKey(first.id),
      rowKey(peer.id),
      rowKey(other.id),
    );
    for (const token of [
      await identity.logoutToken(first.value.oidcBinding.sid, {
        aud: "foreign-client",
      }),
      await identity.logoutToken(undefined),
    ])
      assert.equal((await submit(token)).status, 400);
    const valid = await identity.logoutToken(first.value.oidcBinding.sid);
    const duplicateForm = new URLSearchParams([
      ["logout_token", valid],
      ["logout_token", valid],
    ]);
    assert.equal((await submit(valid, duplicateForm)).status, 400);
    assert.equal(
      (await submit(valid, "logout_token=" + "a".repeat(33 * 1_024))).status,
      400,
    );
    assert.deepEqual(
      await redis.mget(rowKey(first.id), rowKey(peer.id), rowKey(other.id)),
      before,
    );

    const accepted = await submit(valid);
    assert.equal(accepted.status, 200);
    assert.match(accepted.headers.get("cache-control") ?? "", /no-store/u);
    const marker =
      "wasalx:portal:oidc-logout:" +
      createHash("sha256")
        .update(
          JSON.stringify([
            identity.origin,
            "wasalx-portal",
            first.value.oidcBinding.sid,
          ]),
        )
        .digest("hex");
    const ttlBeforeReplay = await redis.pttl(marker);
    assert.ok(
      ttlBeforeReplay > 0 && ttlBeforeReplay <= (86_400 + 125 + 5) * 1_000,
    );
    const expiresAt = await redis.pexpiretime(marker);
    assert.ok(expiresAt > 0);
    assert.equal((await submit(valid)).status, 200);
    assert.equal(
      await redis.pexpiretime(marker),
      expiresAt,
      "duplicate callback must not reset retention",
    );
    assert.equal((await read(original)).status(), 401);
    assert.equal((await read(peer.context)).status(), 401);
    assert.equal((await read(other.context)).status(), 200);

    // Retains all prior opaque-cookie, CSRF, role and rotation assertions, now on real Redis.
    // Its extra CREATE negative proves a valid but late code result cannot resurrect this SID.
    await runProcess(
      process.execPath,
      [
        "--experimental-strip-types",
        "tests/support/portal-auth-boundary-child.mjs",
      ],
      {
        ...childEnv,
        AUTH_BOUNDARY_REVOKED_SID: first.value.oidcBinding.sid,
      },
    );

    const legacyId = randomUUID().replaceAll("-", "").padEnd(43, "x");
    const legacy = { ...other.value };
    delete legacy.oidcBinding;
    await redis.set(rowKey(legacyId), JSON.stringify(legacy), "EX", 60);
    const legacyResponse = await fetch(`${origin}/api/workspaces`, {
      headers: { cookie: `wasalx_session=${legacyId}` },
      signal: AbortSignal.timeout(5_000),
    });
    assert.equal(legacyResponse.status, 401);
    assert.equal(await redis.exists(rowKey(legacyId)), 0);
    assert.equal((await read(other.context)).status(), 200);

    const successfulRefresh = await login();
    await due(successfulRefresh);
    const beforeSuccessfulRefresh = identity.refreshRequests;
    assert.equal((await read(successfulRefresh.context)).status(), 200);
    const renewed = await portalSession(
      successfulRefresh.context,
      redis,
      origin,
    );
    assert.equal(identity.refreshRequests, beforeSuccessfulRefresh + 1);
    assert.notEqual(
      renewed.value.accessToken,
      successfulRefresh.value.accessToken,
    );
    assert.notEqual(
      renewed.value.refreshToken,
      successfulRefresh.value.refreshToken,
    );
    for (const field of [
      "oidcBinding",
      "createdAt",
      "absoluteExpiresAt",
      "authenticatedAt",
      "authenticationMethods",
      "authenticationContext",
    ])
      assert.deepEqual(
        renewed.value[field],
        successfulRefresh.value[field],
        `Refresh preserves original ${field}`,
      );
    assert.equal(await redis.exists(claimKey(successfulRefresh.id)), 0);
    assert.equal((await read(successfulRefresh.context)).status(), 200);
    assert.equal(identity.refreshRequests, beforeSuccessfulRefresh + 1);

    const refreshing = await login();
    await due(refreshing);
    let barrier = identity.pauseNextRefresh();
    const grantsBefore = identity.refreshRequests;
    let pending = read(refreshing.context);
    await barrier.entered;
    const claimTtl = await redis.pttl(claimKey(refreshing.id));
    assert.ok(
      claimTtl > 10_000,
      "claim must outlive the former 10s refresh lease",
    );
    assert.ok(
      claimTtl >=
        (refreshing.value.absoluteExpiresAt -
          Math.floor(Date.now() / 1_000) -
          2) *
          1_000,
    );
    assert.equal(
      (await read(refreshing.context)).status(),
      200,
      "still-valid cached read during one claim",
    );
    assert.equal(identity.refreshRequests, grantsBefore + 1);
    assert.equal(
      (
        await submit(
          await identity.logoutToken(refreshing.value.oidcBinding.sid),
        )
      ).status,
      200,
    );
    barrier.release();
    assert.ok([401, 503].includes((await pending).status()));
    assert.equal((await read(refreshing.context)).status(), 401);
    assert.equal(
      identity.refreshRequests,
      grantsBefore + 1,
      "logout must not re-issue a consumed grant",
    );
    assert.equal(await redis.exists(rowKey(refreshing.id)), 0);

    const losingResponse = await login();
    await due(losingResponse);
    const beforeLostResponse = identity.refreshRequests;
    identity.dropNextRefreshResponse = true;
    assert.ok(
      [401, 503].includes((await read(losingResponse.context)).status()),
    );
    assert.equal((await read(losingResponse.context)).status(), 401);
    assert.equal(
      identity.refreshRequests,
      beforeLostResponse + 1,
      "unknown grant response is not replayed",
    );

    const abandoned = await login();
    await due(abandoned, Math.floor(Date.now() / 1_000) - 1);
    // Models a process lost after an acknowledged/unknown claim. No HTTP retry is permitted.
    await redis.set(
      claimKey(abandoned.id),
      "abandoned-owned-test-intent",
      "EX",
      60,
    );
    const beforeAbandoned = identity.refreshRequests;
    assert.equal((await read(abandoned.context)).status(), 401);
    assert.equal(identity.refreshRequests, beforeAbandoned);
    assert.equal(
      await redis.get(claimKey(abandoned.id)),
      "abandoned-owned-test-intent",
    );

    const ownLogout = await login();
    await due(ownLogout);
    barrier = identity.pauseNextRefresh();
    pending = read(ownLogout.context);
    await barrier.entered;
    const logout = await ownLogout.context.request.post(
      `${origin}/auth/logout`,
      {
        headers: {
          origin,
          "content-type": "application/json",
          "x-wasalx-csrf": ownLogout.value.csrfToken,
        },
        data: {},
      },
    );
    assert.equal(logout.status(), 200);
    assert.equal(
      await redis.exists(rowKey(ownLogout.id), claimKey(ownLogout.id)),
      0,
    );
    barrier.release();
    assert.ok([401, 503].includes((await pending).status()));
    assert.equal(
      await redis.exists(rowKey(ownLogout.id)),
      0,
      "refresh cannot recreate an own-logout row",
    );

    const replacedClaim = await login();
    await due(replacedClaim);
    const oldRaw = await redis.get(rowKey(replacedClaim.id));
    barrier = identity.pauseNextRefresh();
    pending = read(replacedClaim.context);
    await barrier.entered;
    await redis.set(
      claimKey(replacedClaim.id),
      "different-owned-test-intent",
      "EX",
      60,
    );
    barrier.release();
    assert.ok([401, 503].includes((await pending).status()));
    assert.equal(await redis.get(rowKey(replacedClaim.id)), oldRaw);
    assert.equal(
      await redis.get(claimKey(replacedClaim.id)),
      "different-owned-test-intent",
      "CAS must preserve another claim",
    );
  } finally {
    identity.releaseRefresh();
    await Promise.allSettled(contexts.map((context) => context.close()));
  }
}

async function seed(client) {
  await client.query(`
    INSERT INTO tenants (id,name,slug,state) VALUES
      ('${tenantA}','Tenant Alpha','tenant-alpha','ACTIVE'),
      ('${tenantB}','Tenant Beta','tenant-beta','ACTIVE');
    INSERT INTO users (id,oidc_subject,email,display_name)
      VALUES ('30000000-0000-4000-8000-000000000003','subject-two-workspaces','owner@example.test','Multi Workspace Owner');
    INSERT INTO tenant_memberships (tenant_id,user_id,role) VALUES
      ('${tenantA}','30000000-0000-4000-8000-000000000003','tenant_owner'),
      ('${tenantB}','30000000-0000-4000-8000-000000000003','tenant_owner');
    INSERT INTO zammad_instances
      (id,tenant_id,base_url,version,state,database_reference,search_namespace,storage_prefix,service_secret_reference,privacy_secret_reference,last_healthy_at) VALUES
      ('31000000-0000-4000-8000-000000000001','${tenantA}','https://alpha.invalid','test','WORKING','db://alpha','alpha','alpha/','secret://tenants/${tenantA}/zammad/service','secret://tenants/${tenantA}/zammad/privacy',now()),
      ('32000000-0000-4000-8000-000000000002','${tenantB}','https://beta.invalid','test','WORKING','db://beta','beta','beta/','secret://tenants/${tenantB}/zammad/service','secret://tenants/${tenantB}/zammad/privacy',now());
    INSERT INTO connections (id,tenant_id,name,provider,engine,state,secret_reference,last_heartbeat_at) VALUES
      ('11000000-0000-4000-8000-000000000002','${tenantA}','Alpha paused line','WAHA','GOWS','PAUSED','secret://alpha/paused',NULL),
      ('${connectionA}','${tenantA}','ALPHA-ONLY-CONNECTION','WAHA','GOWS','WORKING','secret://alpha/waha',now()),
      ('${connectionB}','${tenantB}','BETA-ONLY-CONNECTION','WAHA','GOWS','WORKING','secret://beta/waha',now());
  `);
  // Both the session matrix and the route tests change the subject's Beta role.
  await withFixtureTenant(client, tenantB, async () => {
    const secondOwner = randomUUID();
    await client.query(
      "INSERT INTO users (id,oidc_subject,email,display_name) VALUES ($1,'fixture-beta-owner','beta-owner@example.test','Beta Fixture Owner')",
      [secondOwner],
    );
    await client.query(
      "INSERT INTO tenant_memberships (tenant_id,user_id,role) VALUES ($1,$2,'tenant_owner')",
      [tenantB, secondOwner],
    );
  });
}

function roleEnvironment() {
  return [
    ["WASALX_APP_PASSWORD", "wasalx-local-app"],
    ["WASALX_CONNECTOR_WORKER_DB_PASSWORD", "connector-worker-test"],
    ["WASALX_SECRET_CLEANUP_DB_PASSWORD", "cleanup-test"],
    ["WASALX_PROVISIONING_DB_PASSWORD", "provisioning-test"],
    ["WASALX_SUPPORT_DB_PASSWORD", "support-test"],
    ["WASALX_WAHA_REGISTRY_DB_PASSWORD", "registry-test"],
    ["WASALX_WAHA_OPERATOR_DB_PASSWORD", "operator-test"],
    ["WASALX_WAHA_ROLLOUT_GATE_DB_PASSWORD", "rollout-test"],
    ["WASALX_INVITATION_MAILER_DB_PASSWORD", "mailer-test"],
    ["WASALX_IDENTITY_POLICY_DB_PASSWORD", "identity-test"],
    ["WASALX_METERING_INGEST_DB_PASSWORD", "metering-test"],
    ["WASALX_PLATFORM_OPERATIONS_DB_PASSWORD", "platform-test"],
  ];
}

class IdentityServer {
  codes = new Map();
  routingSecrets = new Map();
  refreshTokens = new Map();
  refreshRequests = 0;
  refreshBarrier = undefined;
  activeRefreshBarrier = undefined;
  dropNextRefreshResponse = false;
  sessions = new Set();
  authorizations = [];
  logouts = [];
  sockets = new Set();
  constructor(server, origin, privateKey, jwk) {
    this.server = server;
    this.origin = origin;
    this.privateKey = privateKey;
    this.jwk = jwk;
  }
  static async start() {
    const { privateKey, publicKey } = await generateKeyPair("RS256");
    const jwk = {
      ...(await exportJWK(publicKey)),
      alg: "RS256",
      kid: "multitenant-test",
      use: "sig",
    };
    let instance;
    const server = createServer((request, response) =>
      instance.handle(request, response).catch((error) => {
        console.error("Identity fixture request failed", error?.name);
        response.writeHead(500, { "content-type": "text/plain" });
        response.end("Internal Server Error");
      }),
    );
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object");
    instance = new IdentityServer(
      server,
      `http://127.0.0.1:${address.port}`,
      privateKey,
      jwk,
    );
    server.on("connection", (socket) => {
      instance.sockets.add(socket);
      socket.on("close", () => instance.sockets.delete(socket));
    });
    return instance;
  }
  async handle(request, response) {
    const url = new URL(request.url, this.origin);
    if (url.pathname === "/health")
      return json(response, 200, { status: "ok" });
    if (url.pathname === "/jwks")
      return json(response, 200, { keys: [this.jwk] });
    if (url.pathname === "/v1/resolve" && request.method === "POST") {
      const { reference } = JSON.parse(await body(request));
      if (reference === notionClientReference)
        return json(response, 200, {
          hmacKey: "synthetic-notion-client-credential",
        });
      if (
        reference ===
        "secret://" +
          tenantB +
          "/connections/" +
          sliceSixMeta.connectionId +
          "/meta"
      ) {
        return json(response, 200, { accessToken: sliceSixMeta.token });
      }
      if (reference !== `secret://tenants/${tenantB}/zammad/service`)
        return json(response, 404, {});
      return json(response, 200, {
        instance_id: "32000000-0000-4000-8000-000000000002",
        jwt_secret: "synthetic-zammad-signing-fixture-value",
        token: "synthetic-zammad-catalog-token",
      });
    }

    if (url.pathname === "/v1/store" && request.method === "POST") {
      const { reference, value } = JSON.parse(await body(request));
      if (
        request.headers.authorization !== "Bearer test-write-token" ||
        typeof reference !== "string" ||
        typeof value?.hmacKey !== "string"
      )
        return json(response, 400, {});
      if (
        reference.startsWith(
          `secret://tenants/${dataServicesTenant}/routing/integrations/`,
        )
      ) {
        if (value.accessToken !== "synthetic-notion-access-value")
          return json(response, 403, {});
        return json(response, 200, { stored: true });
      }
      if (
        !reference.startsWith(
          `secret://tenants/${tenantB}/routing/integrations/`,
        )
      )
        return json(response, 400, {});
      this.routingSecrets.set(reference, value.hmacKey);
      return json(response, 200, {});
    }

    if (
      this.membership &&
      url.pathname === "/api/v1/wasalx/membership" &&
      request.method === "POST"
    ) {
      assert.equal(
        request.headers.authorization,
        "Token token=synthetic-zammad-catalog-token",
      );
      const envelope = await body(request);
      const signed = `${request.headers["x-wasalx-timestamp"]}\n${envelope}`;
      assert.equal(
        request.headers["x-wasalx-signature"],
        createHmac("sha256", "synthetic-zammad-signing-fixture-value")
          .update(signed)
          .digest("hex"),
      );
      return json(response, 200, await this.membership(JSON.parse(envelope)));
    }
    if (
      this.workspace &&
      url.pathname === "/api/v1/wasalx/portal-workspace" &&
      request.method === "POST"
    ) {
      assert.equal(
        request.headers.authorization,
        "Token token=synthetic-zammad-catalog-token",
      );
      const envelope = await body(request);
      const message = JSON.parse(envelope);
      assert.equal(message.purpose, "wasalx.portal-workspace.v1");
      assert.equal(message.tenant_id, tenantB);
      assert.equal(message.instance_id, sliceSixInstance);
      assert.equal(message.actor.subject, "subject-two-workspaces");
      assert.equal(message.actor.native_user_id, "42");
      const signed = [
        message.purpose,
        "POST",
        url.pathname,
        request.headers["x-wasalx-timestamp"],
        envelope,
      ].join("\n");
      assert.equal(
        request.headers["x-wasalx-signature"],
        createHmac("sha256", "synthetic-zammad-signing-fixture-value")
          .update(signed)
          .digest("hex"),
      );
      try {
        return json(response, 200, await this.workspace(message));
      } catch (error) {
        if (message.operation === "MAILBOX_SAVE" && error.status === 409)
          return json(response, 409, { code: "CONFLICT" });
        if (error.getStatus?.() !== 404) throw error;
        return json(response, 403, {
          code: "GROUP_ACCESS_DENIED",
          group_id: message.input.group_id,
        });
      }
    }
    if (
      this.upload &&
      url.pathname === "/api/v1/wasalx/portal-workspace/upload" &&
      request.method === "POST"
    ) {
      assert.equal(
        request.headers.authorization,
        "Token token=synthetic-zammad-catalog-token",
      );
      assert.equal(request.headers["content-type"], "application/octet-stream");
      const envelope = Buffer.from(
        request.headers["x-wasalx-upload-envelope"],
        "base64url",
      ).toString("utf8");
      const message = JSON.parse(envelope);
      assert.equal(message.purpose, "wasalx.portal-workspace-upload.v1");
      const signed = [
        message.purpose,
        "POST",
        url.pathname,
        request.headers["x-wasalx-timestamp"],
        envelope,
      ].join("\n");
      assert.equal(
        request.headers["x-wasalx-signature"],
        createHmac("sha256", "synthetic-zammad-signing-fixture-value")
          .update(signed)
          .digest("hex"),
      );
      const { status, data } = this.upload(message, await body(request));
      return json(response, status, data);
    }
    if (url.pathname.startsWith("/api/v1/")) {
      if (
        request.method !== "GET" ||
        request.headers.authorization !==
          "Token token=synthetic-zammad-catalog-token"
      ) {
        return json(response, 403, {});
      }
      const catalog = {
        "/api/v1/users/me": { id: 1, group_ids: { 2: ["full"] } },
        "/api/v1/users": [],
        "/api/v1/groups": [{ id: 2, name: "Synthetic support", active: true }],
        "/api/v1/wasalx/service/catalog": { slas: [], calendars: [] },
      };
      return json(
        response,
        Object.hasOwn(catalog, url.pathname) ? 200 : 404,
        catalog[url.pathname] ?? {},
      );
    }

    if (url.pathname === "/authorize") {
      const existing = /(?:^|;\s*)wasalx_identity_session=([^;]+)/u.exec(
        request.headers.cookie ?? "",
      )?.[1];
      const hadSession =
        typeof existing === "string" && this.sessions.has(existing);
      const sessionId = hadSession ? existing : randomUUID();
      if (!hadSession) this.sessions.add(sessionId);
      this.authorizations.push({ hadSession, sessionId });
      const code = randomUUID();
      this.codes.set(code, {
        nonce: url.searchParams.get("nonce"),
        challenge: url.searchParams.get("code_challenge"),
        sid: sessionId,
        authTime: Math.floor(Date.now() / 1_000),
      });
      const redirect = new URL(url.searchParams.get("redirect_uri"));
      redirect.searchParams.set("code", code);
      redirect.searchParams.set("state", url.searchParams.get("state"));
      response.writeHead(302, {
        location: redirect.toString(),
        "cache-control": "no-store",
        ...(!hadSession
          ? {
              "set-cookie": `wasalx_identity_session=${sessionId}; Path=/; HttpOnly; SameSite=Lax`,
            }
          : {}),
      });
      return response.end();
    }
    if (url.pathname === "/protocol/openid-connect/logout") {
      const sessionId =
        /(?:^|;\s*)wasalx_identity_session=([^;]+)/u.exec(
          request.headers.cookie ?? "",
        )?.[1] ?? null;
      if (sessionId) this.sessions.delete(sessionId);
      this.logouts.push({ url, sessionId });
      const redirect = new URL(
        url.searchParams.get("post_logout_redirect_uri"),
      );
      response.writeHead(302, {
        location: redirect.toString(),
        "cache-control": "no-store",
        "set-cookie":
          "wasalx_identity_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0",
      });
      return response.end();
    }
    if (url.pathname === "/token" && request.method === "POST") {
      const form = new URLSearchParams(await body(request));
      let record;
      const refresh = form.get("grant_type") === "refresh_token";
      if (refresh) {
        this.refreshRequests += 1;
        record = this.refreshTokens.get(form.get("refresh_token"));
        if (!record) return json(response, 400, { error: "invalid_grant" });
        this.refreshTokens.delete(form.get("refresh_token"));
        this.activeRefreshBarrier = this.refreshBarrier;
        this.refreshBarrier = undefined;
        if (this.activeRefreshBarrier) {
          this.activeRefreshBarrier.enter();
          await this.activeRefreshBarrier.released;
          this.activeRefreshBarrier = undefined;
        }
      } else {
        assert.equal(form.get("grant_type"), "authorization_code");
        record = this.codes.get(form.get("code"));
        assert.ok(record);
        assert.equal(
          base64url(
            createHash("sha256").update(form.get("code_verifier")).digest(),
          ),
          record.challenge,
        );
        this.codes.delete(form.get("code"));
      }
      const tokens = await this.tokens(record);
      if (refresh && this.dropNextRefreshResponse) {
        this.dropNextRefreshResponse = false;
        response.destroy();
        return;
      }
      return json(response, 200, tokens);
    }
    response.writeHead(404);
    response.end();
  }
  async tokens(record) {
    const claims = {
      email: "owner@example.test",
      name: "Multi Workspace Owner",
      auth_time: record.authTime,
      amr: ["pwd", "mfa"],
    };
    const accessToken = await new SignJWT({ ...claims, jti: randomUUID() })
      .setProtectedHeader({ alg: "RS256", kid: "multitenant-test" })
      .setIssuer(this.origin)
      .setAudience("wasalx-control-api")
      .setSubject("subject-two-workspaces")
      .setIssuedAt()
      .setExpirationTime("10m")
      .sign(this.privateKey);
    const idToken = await new SignJWT({
      ...claims,
      nonce: record.nonce,
      sid: record.sid,
    })
      .setProtectedHeader({ alg: "RS256", kid: "multitenant-test" })
      .setIssuer(this.origin)
      .setAudience("wasalx-portal")
      .setSubject("subject-two-workspaces")
      .setIssuedAt()
      .setExpirationTime("10m")
      .sign(this.privateKey);
    const refreshToken = randomUUID();
    this.refreshTokens.set(refreshToken, record);
    return {
      access_token: accessToken,
      id_token: idToken,
      refresh_token: refreshToken,
      expires_in: 600,
      token_type: "Bearer",
    };
  }
  logoutToken(sid, overrides = {}) {
    const now = Math.floor(Date.now() / 1_000);
    return new SignJWT({
      iss: this.origin,
      aud: "wasalx-portal",
      sub: "subject-two-workspaces",
      sid,
      iat: now,
      exp: now + 120,
      jti: randomUUID(),
      events: { "http://schemas.openid.net/event/backchannel-logout": {} },
      ...overrides,
    })
      .setProtectedHeader({
        alg: "RS256",
        kid: "multitenant-test",
        typ: "logout+jwt",
      })
      .sign(this.privateKey);
  }
  pauseNextRefresh() {
    assert.equal(this.refreshBarrier, undefined);
    assert.equal(this.activeRefreshBarrier, undefined);
    let enter;
    let release;
    const entered = new Promise((resolve) => {
      enter = resolve;
    });
    const released = new Promise((resolve) => {
      release = resolve;
    });
    this.refreshBarrier = { enter, released, release };
    return {
      entered: Promise.race([
        entered,
        new Promise((_, reject) => {
          const timer = setTimeout(
            () => reject(new Error("Refresh barrier not entered")),
            5_000,
          );
          timer.unref();
        }),
      ]),
      release,
    };
  }
  releaseRefresh() {
    this.refreshBarrier?.release();
    this.activeRefreshBarrier?.release();
    this.refreshBarrier = undefined;
  }
  async close() {
    for (const socket of this.sockets) socket.destroy();
    this.server.close();
    await once(this.server, "close");
  }
}

function json(response, status, value) {
  response.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
  });
  response.end(JSON.stringify(value));
}
async function body(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}
function base64url(value) {
  return Buffer.from(value).toString("base64url");
}

async function freePort() {
  const server = createNetServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  server.close();
  await once(server, "close");
  return address.port;
}
async function publishedPort(container, port) {
  if (fixtureNetwork()) return port;
  return waitFor(async () => {
    const output = await command(
      "docker",
      ["port", container, `${port}/tcp`],
      true,
    );
    const match = output.trim().match(/^127\.0\.0\.1:(\d+)$/u);
    return match ? Number(match[1]) : false;
  }, `Docker loopback port for ${container}:${port}`);
}
function waitFor(operation, label) {
  return pollFor(operation, label + " did not become ready", 90_000, 250);
}
async function waitHttp(url, label, process) {
  await waitFor(async () => {
    if (process.child.exitCode !== null)
      throw new Error(`${label} exited early\n${process.logs()}`);
    try {
      return (await fetch(url, { signal: AbortSignal.timeout(1_000) })).ok;
    } catch {
      return false;
    }
  }, label);
}
function start(label, executable, args, extraEnv) {
  const child = spawn(executable, args, {
    cwd: root,
    env: { ...process.env, ...extraEnv },
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr])
    stream.setEncoding("utf8").on("data", (chunk) => {
      output = `${output}${chunk}`.slice(-40_000);
    });
  return { label, child, logs: () => output };
}
async function stop(process) {
  if (!process?.child.pid || process.child.exitCode !== null) return;
  try {
    globalThis.process.kill(-process.child.pid, "SIGTERM");
  } catch {
    /* Already stopped. */
  }
  await waitForChildExit(process.child, 5_000);
  if (process.child.exitCode === null)
    try {
      globalThis.process.kill(-process.child.pid, "SIGKILL");
    } catch {
      /* Already stopped. */
    }
}
async function runProcess(executable, args, extraEnv) {
  const result = await boundedCommand(executable, args, {
    cwd: root,
    env: { ...process.env, ...extraEnv },
    timeout: 180_000,
  });
  assert.equal(result.code, 0, result.output);
}
async function command(executable, args, ignoreFailure = false) {
  const result = await boundedCommand(executable, args, {
    cwd: root,
    timeout: args[0] === "pull" ? 120_000 : 60_000,
  });
  if (!ignoreFailure) assert.equal(result.code, 0, result.output);
  return result.output;
}
async function succeeds(executable, args) {
  const result = await boundedCommand(executable, args, { cwd: root });
  if (result.code !== 0)
    assert.match(result.output, /no such (object|image)/iu);
  return result.code === 0;
}
async function browserPath() {
  for (const path of [
    chromium.executablePath(),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ])
    try {
      await access(path);
      return path;
    } catch {
      /* Keep looking. */
    }
  throw new Error("Chromium is required");
}
