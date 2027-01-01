import { chromium, expect } from "@playwright/test";
import { getMessages } from "../../lib/i18n/messages/index.ts";
import assert from "node:assert/strict";
import { fixtureNetwork, fixtureNetworkArgs } from "./ci-fixture-network.mjs";
import { fixtureImage } from "./ci-fixture-image.mjs";
import { waitForChildExit } from "./bounded-command.mjs";
import { pollFor } from "./poll-for.mjs";
import {
  createHash,
  createHmac,
  generateKeyPairSync,
  randomUUID,
} from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { access } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { fileURLToPath } from "node:url";
import Redis from "ioredis";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { Client } from "pg";

const root = fileURLToPath(new URL("../..", import.meta.url));
export const tenantId = "10000000-0000-4000-8000-000000000001";
export const tenantName = "Invitation Proof Workspace";
export const exportStorageOrigin = "https://privacy-exports.example.test";
export const exportStorageBucket = "fixture-privacy-exports";
export const invitationToken = Buffer.alloc(32, 7).toString("base64url");
export const expiredInvitationToken = Buffer.alloc(32, 8).toString("base64url");

export function platformTenantCell(page) {
  return page.getByRole("cell", { name: tenantName, exact: true });
}

export function platformTenantNavigation(page) {
  return page
    .getByRole("complementary")
    .locator('#platform-navigation a[href="#tenants"]');
}

export async function withSignedPlatformFixture(run) {
  const postgresImage = fixtureImage(
    "WASALX_CI_POSTGRES_IMAGE",
    "postgres:17.12-alpine3.23@sha256:57a828ad76b719bbed499fc30f71754bbe37d78c8c4c990a1a2096380b8d7ca5",
  );
  const redisImage = fixtureImage(
    "WASALX_CI_REDIS_IMAGE",
    "redis:8.12.2-alpine@sha256:7c001f908c1ff6b7cb87fabf75dce17abea4de0f4a4a1e26d94a43a7c2a4ddb2",
  );
  const suffix = `${process.pid}-${Date.now()}`;
  const pgName = `wasalx-platform-pg-${suffix}`;
  const redisName = `wasalx-platform-redis-${suffix}`;
  const resources = {
    browser: undefined,
    control: undefined,
    portal: undefined,
    identity: undefined,
    admin: undefined,
    redis: undefined,
  };
  const imagesPresent = new Map();
  try {
    for (const image of [postgresImage, redisImage]) {
      const present = await succeeds("docker", ["image", "inspect", image]);
      imagesPresent.set(image, present);
      if (!present) {
        assert.equal(
          fixtureNetwork(),
          null,
          "preload pinned fixture images before offline CI",
        );
        await command("docker", ["pull", image]);
      }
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
      ...roleEnvironment().flatMap(([name, value]) => [
        "-e",
        `${name}=${value}`,
      ]),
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
    const adminUrl = `postgresql://wasalx:wasalx-local-admin@127.0.0.1:${postgresPort}/wasalx`;
    const appUrl = `postgresql://wasalx_runtime:wasalx-local-app@127.0.0.1:${postgresPort}/wasalx`;
    const platformUrl = `postgresql://wasalx_platform_operations_runtime:platform-test@127.0.0.1:${postgresPort}/wasalx`;
    const supportUrl = `postgresql://wasalx_support_runtime:support-test@127.0.0.1:${postgresPort}/wasalx`;
    const wahaOperatorUrl = `postgresql://wasalx_waha_operator_runtime:operator-test@127.0.0.1:${postgresPort}/wasalx`;
    const connectorWorkerUrl = `postgresql://wasalx_connector_worker_runtime:connector-worker-test@127.0.0.1:${postgresPort}/wasalx`;
    const redisUrl = `redis://127.0.0.1:${redisPort}`;
    resources.costDatabase = {
      adminUrl,
      appUrl,
      platformOperationsUrl: platformUrl,
      workerConfig: {
        connectionString: connectorWorkerUrl,
        options: "-c role=wasalx_connector_worker",
      },
    };
    await waitFor(async () => {
      const client = new Client({ connectionString: adminUrl });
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
        DATABASE_ADMIN_URL: adminUrl,
      },
    );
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
    await seed(resources.admin);

    const { publicKey: invitationKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
    });
    resources.identity = await IdentityServer.start();
    const controlPort =
      process.env.WASALX_E2E_CONTROL_PORT ?? (await freePort());
    const portalPort = process.env.WASALX_E2E_PORTAL_PORT ?? (await freePort());
    const controlOrigin = `http://127.0.0.1:${controlPort}`;
    const portalOrigin = `http://127.0.0.1:${portalPort}`;
    const controlEnv = {
      NODE_ENV: "development",
      PORT: String(controlPort),
      DATABASE_URL: appUrl,
      DATABASE_POOL_SIZE: "4",
      INVITATION_TOKEN_ENCRYPTION_PUBLIC_KEY: invitationKey
        .export({ type: "spki", format: "der" })
        .toString("base64"),
      PLATFORM_OPERATIONS_DATABASE_URL: platformUrl,
      PLATFORM_OPERATIONS_DATABASE_POOL_SIZE: "2",
      SUPPORT_ACCESS_DATABASE_URL: supportUrl,
      WAHA_OPERATOR_DATABASE_URL: wahaOperatorUrl,
      SECRET_CLEANUP_DATABASE_URL: appUrl,
      META_GRAPH_VERSION: "v24.0",
      REDIS_URL: redisUrl,
      WORKER_JOB_JWT_SECRET: "test-worker-secret-value-at-least-32-bytes",
      SECRET_SIDECAR_URL: resources.identity.origin,
      SECRET_SIDECAR_TOKEN: "test-read-token",
      SECRET_SIDECAR_WRITE_TOKEN: "test-write-token",
      OIDC_ISSUER: resources.identity.origin,
      OIDC_AUDIENCE: "wasalx-control-api",
      OIDC_JWKS_URI: `${resources.identity.origin}/jwks`,
      PLATFORM_OPERATOR_OIDC_ISSUER: resources.identity.origin,
      PLATFORM_OPERATOR_OIDC_AUDIENCE: "wasalx-platform-api",
      PLATFORM_OWNER_EMAIL: "operator@platform.test",
      PLATFORM_OPERATOR_OIDC_JWKS_URI: `${resources.identity.origin}/jwks`,
      ALLOW_INSECURE_PLATFORM_OPERATOR_OIDC: "true",
      CLIENT_ROUTING_EXTERNAL_CONNECTORS_ENABLED: "false",
      OTEL_SDK_DISABLED: "true",
      PRIVACY_EXPORT_S3_ENDPOINT: exportStorageOrigin,
      PRIVACY_EXPORT_S3_REGION: "us-east-1",
      PRIVACY_EXPORT_S3_BUCKET: exportStorageBucket,
      PRIVACY_EXPORT_S3_ACCESS_KEY_ID: "fixture-privacy",
      PRIVACY_EXPORT_S3_SECRET_ACCESS_KEY:
        "synthetic-privacy-export-signing-key",
    };
    resources.control = start(
      "control-api",
      process.execPath,
      ["services/control-api/dist/cli.js", "serve"],
      controlEnv,
    );
    await waitHttp(
      `${controlOrigin}/health/ready`,
      "control API",
      resources.control,
    );
    const portalEnv = {
      NODE_ENV: "production",
      WASALX_ENVIRONMENT: "local-full",
      PORTAL_DATA_BACKEND: "control-plane",
      CONTROL_API_URL: controlOrigin,
      PORTAL_SESSION_REDIS_URL: redisUrl,
      PORTAL_SESSION_SECRET: "test-portal-session-secret-at-least-32-bytes",
      PLATFORM_PORTAL_SESSION_REDIS_URL: redisUrl,
      PLATFORM_PORTAL_SESSION_SECRET:
        "test-platform-session-secret-at-least-32-bytes",
      PORTAL_COOKIE_SECURE: "false",
      PORTAL_PUBLIC_ORIGIN: portalOrigin,
      OIDC_ISSUER: resources.identity.origin,
      OIDC_CLIENT_ID: "wasalx-portal",
      OIDC_AUTHORIZATION_ENDPOINT: `${resources.identity.origin}/authorize`,
      OIDC_TOKEN_ENDPOINT: `${resources.identity.origin}/token`,
      OIDC_END_SESSION_ENDPOINT: `${resources.identity.origin}/protocol/openid-connect/logout`,
      OIDC_JWKS_URI: `${resources.identity.origin}/jwks`,
      OIDC_REDIRECT_URI: `${portalOrigin}/auth/callback`,
      OIDC_PRIVILEGED_ACR_VALUES: "urn:wasalx:loa:2",
      OIDC_INVITATION_REDIRECT_URI: `${portalOrigin}/invitations/callback`,
      PLATFORM_OPERATOR_OIDC_ISSUER: resources.identity.origin,
      PLATFORM_OPERATOR_OIDC_CLIENT_ID: "wasalx-platform-portal",
      PLATFORM_OPERATOR_OIDC_AUDIENCE: "wasalx-platform-api",
      PLATFORM_OPERATOR_OIDC_AUTHORIZATION_ENDPOINT: `${resources.identity.origin}/authorize`,
      PLATFORM_OPERATOR_OIDC_TOKEN_ENDPOINT: `${resources.identity.origin}/token`,
      PLATFORM_OPERATOR_OIDC_JWKS_URI: `${resources.identity.origin}/jwks`,
      PLATFORM_OPERATOR_OIDC_END_SESSION_ENDPOINT: `${resources.identity.origin}/protocol/openid-connect/logout`,
      PLATFORM_OPERATOR_OIDC_REDIRECT_URI: `${portalOrigin}/platform/auth/callback`,
      ALLOW_INSECURE_PLATFORM_OPERATOR_OIDC: "true",
      OTEL_SDK_DISABLED: "true",
      WRANGLER_LOG_PATH: `/tmp/wasalx-platform-${suffix}.log`,
      MINIFLARE_REGISTRY_PATH: `/tmp/wasalx-platform-${suffix}-registry`,
    };
    const startPortal = (port, env) =>
      start(
        "portal",
        process.execPath,
        [
          "node_modules/vinext/dist/cli.js",
          "start",
          "--hostname",
          "127.0.0.1",
          "-p",
          String(port),
        ],
        env,
      );
    resources.portal = startPortal(portalPort, portalEnv);
    await waitHttp(`${portalOrigin}/api/health`, "portal", resources.portal);
    resources.redis = new Redis(redisUrl);
    const browserExecutable = await browserPath();
    resources.browser = await chromium.launch({
      executablePath: browserExecutable,
      headless: true,
    });
    const nativeTenantRuntime = async (issuer, port, extraControlEnv) => {
      const apiPort = await freePort();
      const api = "http://127.0.0.1:" + apiPort;
      const origin = "http://127.0.0.1:" + port;
      const protocol = issuer + "/protocol/openid-connect";
      const identityEnv = {
        OIDC_ISSUER: issuer,
        OIDC_JWKS_URI: protocol + "/certs",
        OIDC_PRIVILEGED_ACR_VALUES: "urn:wasalx:loa:2",
      };
      const control = start(
        "Keycloak control API",
        process.execPath,
        ["services/control-api/dist/cli.js", "serve"],
        {
          ...controlEnv,
          ...identityEnv,
          ...extraControlEnv,
          PORT: String(apiPort),
        },
      );
      let portal;
      try {
        await waitHttp(api + "/health/ready", "Keycloak control API", control);
        portal = startPortal(port, {
          ...portalEnv,
          ...identityEnv,
          CONTROL_API_URL: api,
          PORTAL_PUBLIC_ORIGIN: origin,
          OIDC_AUTHORIZATION_ENDPOINT: protocol + "/auth",
          OIDC_TOKEN_ENDPOINT: protocol + "/token",
          OIDC_END_SESSION_ENDPOINT: protocol + "/logout",
          OIDC_REDIRECT_URI: origin + "/auth/callback",
          OIDC_INVITATION_REDIRECT_URI: origin + "/invitations/callback",
          MINIFLARE_REGISTRY_PATH: "/tmp/wasalx-keycloak-portal-" + suffix,
          WRANGLER_LOG_PATH: "/tmp/wasalx-keycloak-portal-" + suffix + ".log",
        });
        await waitHttp(origin + "/api/health", "Keycloak portal", portal);
        return async () => {
          await stop(portal);
          await stop(control);
        };
      } catch (error) {
        await stop(portal);
        await stop(control);
        throw error;
      }
    };
    await run({
      resources,
      controlOrigin,
      portalOrigin,
      browserExecutable,
      connectorWorkerUrl,
      freePort,
      nativeTenantRuntime,
      signIn: (context, page) =>
        signInPlatform(resources, portalOrigin, context, page),
    });
  } finally {
    await resources.browser?.close().catch(() => undefined);
    await resources.redis?.quit().catch(() => undefined);
    await stop(resources.portal);
    await stop(resources.control);
    await resources.admin?.end().catch(() => undefined);
    await resources.identity?.close().catch(() => undefined);
    await command("docker", ["rm", "-f", redisName], true);
    await command("docker", ["rm", "-f", pgName], true);
    for (const image of [redisImage, postgresImage]) {
      if (imagesPresent.get(image) === false)
        await command("docker", ["image", "rm", image], true);
    }
    assert.equal(
      await succeeds("docker", ["container", "inspect", pgName]),
      false,
      "PostgreSQL test container leaked",
    );
    assert.equal(
      await succeeds("docker", ["container", "inspect", redisName]),
      false,
      "Redis test container leaked",
    );
    for (const image of [redisImage, postgresImage]) {
      if (imagesPresent.get(image) === false)
        assert.equal(
          await succeeds("docker", ["image", "inspect", image]),
          false,
          `pulled image leaked: ${image}`,
        );
    }
  }
}

export async function assertSignedSliceFiveJourneys(t, resources, origin) {
  const { admin, browser, redis, identity } = resources;
  const roles = [
    "tenant_owner",
    "tenant_admin",
    "supervisor",
    "agent",
    "auditor",
  ];
  const ownerId = "30000000-0000-4000-8000-000000000003";
  const holdId = randomUUID();
  await withTenantTransaction(admin, async (client) => {
    for (const role of roles.slice(1)) {
      const id = randomUUID();
      await client.query(
        "INSERT INTO users (id,oidc_subject,email,display_name) VALUES ($1,$2,$3,$4)",
        [
          id,
          "slice-five-" + role,
          role + "@invitation.test",
          "Fixture " + role,
        ],
      );
      await client.query(
        "INSERT INTO tenant_memberships (tenant_id,user_id,role) VALUES ($1,$2,$3)",
        [tenantId, id, role],
      );
    }
    await client.query(
      "INSERT INTO privacy_legal_holds (id,tenant_id,scope_type,scope_value,scope_sha256,reason,created_by) VALUES ($1,$2,'REFERENCE','SIGNED-HOLD',$3,'Synthetic retained evidence',$4)",
      [holdId, tenantId, sha256("SIGNED-HOLD"), ownerId],
    );
  });

  const itemId = "82000000-0000-4000-8000-000000000001";
  const platformRoutes = [
    ...[
      "operations/tenants/" +
        tenantId +
        "/connections/" +
        itemId +
        "/meta-routing-review",
      ...["prerequisites", "target", "completion"].flatMap((action) =>
        ["", "/resolve"].map(
          (suffix) =>
            "operations/tenants/" +
            tenantId +
            "/meta/account-transitions/" +
            itemId +
            "/review/" +
            action +
            suffix,
        ),
      ),
      "meta-deletion/lookup",
      "meta-deletion/" + itemId + "/review",
      "tenants",
      ...["provisioning/retry", "suspend", "resume"].map(
        (action) => "tenants/" + tenantId + "/" + action,
      ),
      "support-access",
      "support-access/" + itemId + "/cancel",
      "metering/rates",
      ...[
        "tariffs",
        "tariffs/" + itemId + "/activate",
        "accounts/" + itemId + "/reassess",
        "statements",
        "finance-retention",
        ...[
          "review",
          "preview",
          "publish",
          "reconcile-source",
          "privacy-review",
        ].map((action) => "statements/" + itemId + "/" + action),
      ].map((path) => "meta-costs/tenants/" + tenantId + "/" + path),
    ].map((path) => ["POST", path]),
    ["PUT", "metering/tenants/" + tenantId + "/quotas/OPEN_CASES"],
    [
      "PUT",
      "meta-costs/tenants/" + tenantId + "/statements/" + itemId + "/source",
    ],
    ["PATCH", "waha-workers/fixture-operations-worker/mode"],
  ];
  const effects = () =>
    admin
      .query(
        "SELECT " +
          "(SELECT to_jsonb(p) FROM retention_policies p WHERE tenant_id=$1) AS policy, " +
          "(SELECT jsonb_agg(to_jsonb(h) ORDER BY id) FROM privacy_legal_holds h WHERE tenant_id=$1) AS holds, " +
          "(SELECT count(*) FROM privacy_requests WHERE tenant_id=$1) AS requests, " +
          "(SELECT count(*) FROM privacy_request_extensions WHERE tenant_id=$1) AS extensions, " +
          "(SELECT count(*) FROM privacy_jobs WHERE tenant_id=$1) AS jobs, " +
          "(SELECT count(*) FROM bot_flow_operations WHERE tenant_id=$1) AS receipts, " +
          "(SELECT count(*) FROM audit_events WHERE tenant_id=$1 AND (action LIKE 'privacy.%' OR action='audit.exported')) AS audit",
        [tenantId],
      )
      .then((result) => result.rows[0]);

  for (const role of roles) {
    const tenantContext = await browser.newContext({
      viewport: { width: 390, height: 844 },
    });
    try {
      identity.profile =
        role === "tenant_owner" ? "inviter" : "slice-five-" + role;
      const login = await tenantContext.request.get(
        origin + "/auth/login?tenant_id=" + tenantId + "&return_to=/app",
      );
      assert.equal(login.status(), 200);
      const { value: session } = await storedSession(
        tenantContext,
        redis,
        origin,
        "wasalx_session",
        "wasalx:portal:session:",
      );
      assert.equal(session.tenantId, tenantId);
      assert.equal(session.role, role);
      const headers = { origin, "x-wasalx-csrf": session.csrfToken };

      await t.test(
        role +
          " cannot write to the platform console with a signed tenant session",
        async () => {
          for (const [method, path] of platformRoutes) {
            const response = await tenantContext.request.fetch(
              origin + "/api/platform-console/" + path,
              {
                method,
                headers: { ...headers, "idempotency-key": randomUUID() },
                data: {},
              },
            );
            assert.equal(response.status(), 401, method + " " + path);
            assert.deepEqual(await response.json(), {
              error: "Platform sign-in is required",
            });
          }
        },
      );

      if (["supervisor", "agent"].includes(role)) {
        await t.test(
          role + " cannot export audit CSV or record an export event",
          async () => {
            const before = await effects();
            const response = await tenantContext.request.get(
              origin +
                "/api/audit/export?from=2026-11-25T00:00:00.000Z&to=2026-11-26T00:00:00.000Z&limit=1000",
            );
            assert.equal(response.status(), 403);
            assert.equal(response.headers()["content-disposition"], undefined);
            assert.deepEqual(await effects(), before);
          },
        );
      }

      if (role !== "tenant_owner") {
        await t.test(
          role + " privacy mutations are denied without a durable effect",
          async () => {
            const before = await effects();
            const policy = {
              state: "PAUSED",
              resolvedCaseDays: 91,
              mediaDays: 91,
              includeOpenCases: false,
              unmatchedDiagnosticHours: 24,
              exportTtlHours: 24,
              expectedVersion: Number(before.policy.version),
            };
            const scope = {
              scopeType: "REFERENCE",
              scopeValue: "SIGNED-DENIAL",
            };
            const mutations = [
              ["PUT", "/policy", policy],
              [
                "POST",
                "/holds",
                { ...scope, reason: "Synthetic unauthorized hold" },
              ],
              ["POST", "/holds/" + holdId + "/release", {}],
              [
                "POST",
                "/requests",
                { ...scope, requestType: "DELETE", confirmation: "DELETE" },
              ],
              ...(role === "tenant_admin"
                ? []
                : [
                    ["POST", "/requests", { ...scope, requestType: "EXPORT" }],
                    [
                      "POST",
                      "/requests/" + itemId + "/extend",
                      { extensionDays: 7, reason: "Synthetic denied extension" },
                    ],
                  ]),
            ];
            for (const [method, path, data] of mutations) {
              const response = await tenantContext.request.fetch(
                origin + "/api/privacy" + path,
                {
                  method,
                  headers: { ...headers, "idempotency-key": randomUUID() },
                  data,
                },
              );
              assert.equal(response.status(), 403, method + " " + path);
            }
            assert.deepEqual(await effects(), before);
          },
        );
      }

      if (role === "tenant_owner") {
        await t.test(
          "signed mobile owner creates and releases a hold without submitting blocked deletion",
          async () => {
            const page = await tenantContext.newPage();
            try {
              const copy = getMessages("en");
              const reference = "SIGNED-MOBILE-HOLD";
              await page.clock.setFixedTime(
                new Date("2026-11-26T12:00:00.000Z"),
              );
              await page.goto(origin + "/app?view=settings&tab=privacy");
              await page
                .getByRole("button", {
                  name: copy["tenant.privacy.action.createHold"],
                  exact: true,
                })
                .click();
              const hold = page.getByRole("dialog", {
                name: copy["tenant.privacy.holdDialog.title"],
              });
              await hold.getByRole("combobox").selectOption("REFERENCE");
              await hold.locator("#privacy-hold-target").fill(reference);
              await hold
                .getByRole("textbox", {
                  name: copy["tenant.privacy.table.reason"],
                })
                .fill("Synthetic hold evidence");
              await hold
                .getByRole("button", {
                  name: copy["tenant.privacy.action.createHold"],
                  exact: true,
                })
                .click();
              const row = page.getByRole("listitem").filter({ hasText: reference });
              await expect(row).toBeVisible();

              await page
                .getByRole("button", {
                  name: copy["tenant.privacy.action.requestDeletion"],
                  exact: true,
                })
                .click();
              const deletion = page.getByRole("dialog", {
                name: copy["tenant.privacy.requestDialog.deleteTitle"],
              });
              await deletion.locator("#privacy-request-target").fill(reference);
              const confirmation = deletion.getByRole("textbox", {
                name: copy[
                  "tenant.privacy.requestDialog.confirmationAria"
                ].replace("{phrase}", "DELETE"),
              });
              const submit = deletion.getByRole("button", {
                name: copy["tenant.privacy.action.permanentDelete"],
                exact: true,
              });
              await confirmation.fill("DELETE ");
              await expect(submit).toBeDisabled();
              await confirmation.fill("DELETE");
              const before = await effects();
              const rejected = page.waitForResponse(
                (response) =>
                  new URL(response.url()).pathname ===
                    "/api/privacy/requests" &&
                  response.request().method() === "POST",
              );
              await submit.click();
              assert.equal((await rejected).status(), 409);
              await expect(deletion.getByRole("alert")).toBeVisible();
              assert.deepEqual(await effects(), before);
              await deletion
                .getByRole("button", {
                  name: copy["tenant.privacy.action.cancel"],
                  exact: true,
                })
                .click();
              await row
                .getByRole("button", {
                  name: copy["tenant.privacy.action.release"],
                  exact: true,
                })
                .click();
              await page
                .getByRole("dialog")
                .getByRole("button", {
                  name: copy["tenant.privacy.action.releaseHold"],
                  exact: true,
                })
                .click();
              await expect(
                page
                  .getByRole("status")
                  .getByText(copy["tenant.privacy.notice.holdReleased"], {
                    exact: true,
                  }),
              ).toBeVisible();
              await expect(
                row.getByRole("button", {
                  name: copy["tenant.privacy.action.release"],
                  exact: true,
                }),
              ).toHaveCount(0);
              assert.ok(
                await page.evaluate(
                  () => document.documentElement.scrollWidth <= 390,
                ),
              );
            } finally {
              await page.close();
            }
          },
        );

        await t.test(
          "signed privacy target selection returns only the bound display and fingerprint",
          async () => {
            const selected = {
              scope_type: "ZAMMAD_TICKET",
              display: "#0001042 · Delivery request",
              selection_sha256: sha256("synthetic-case-1042"),
            };
            await withTenantTransaction(admin, async (client) => {
              await client.query(
                "UPDATE zammad_instances SET base_url=$2 WHERE tenant_id=$1",
                [tenantId, identity.origin],
              );
              await client.query(
                "UPDATE tenant_settings SET native_membership_sync_enabled=true WHERE tenant_id=$1",
                [tenantId],
              );
              await client.query(
                "INSERT INTO native_membership_projections (tenant_id,user_id,oidc_subject,email,display_name,role,member_state,revision,zammad_instance_id,native_user_id,applied_revision,sync_state) " +
                  "SELECT $1,u.id,u.oidc_subject,u.email,u.display_name,'tenant_owner','ACTIVE',1,z.id,'42',1,'READY' " +
                  "FROM users u JOIN zammad_instances z ON z.tenant_id=$1 WHERE u.id=$2",
                [tenantId, ownerId],
              );
            });
            identity.privacyTarget = selected;
            try {
              const selection = await tenantContext.request.post(
                origin + "/api/privacy/target",
                {
                  headers,
                  data: { scopeType: "ZAMMAD_TICKET", scopeValue: "1042" },
                },
              );
              assert.equal(selection.status(), 200);
              assert.equal(
                selection.headers()["cache-control"],
                "private, no-store",
              );
              assert.deepEqual(await selection.json(), selected);
            } finally {
              identity.privacyTarget = undefined;
            }
          },
        );
      }
    } finally {
      await tenantContext.close();
    }
  }
}

export async function withTenantTransaction(client, run) {
  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('app.tenant_id',$1,true)", [
      tenantId,
    ]);
    const result = await run(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

export async function assertSignedPrivacyPaging(
  t,
  { admin, browser, identity, redis },
  origin,
  locale,
) {
  const actorId = randomUUID();
  await withTenantTransaction(admin, async (client) => {
    await client.query(
      "INSERT INTO users (id,oidc_subject,email,display_name) VALUES ($1,$2,$3,$4)",
      [
        actorId,
        "privacy-paging-admin",
        "privacy-paging@invitation.test",
        "Privacy Paging Admin",
      ],
    );
    await client.query(
      "INSERT INTO tenant_memberships (tenant_id,user_id,role) VALUES ($1,$2,'tenant_admin')",
      [tenantId, actorId],
    );
    await client.query(
      "INSERT INTO privacy_requests (id,tenant_id,request_type,scope_type,scope_value,scope_sha256,disposition,idempotency_key,request_sha256,requested_by,created_at) " +
        "SELECT ('81000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,$1,'EXPORT','REFERENCE','SIGNED-REQUEST-'||n,md5(n::text)||md5(n::text),'EXPORT_ONLY','signed-request-'||n,md5(n::text)||md5(n::text),$2," +
        "'2026-11-25T00:00:00Z'::timestamptz + least(n,2) * interval '1 microsecond' FROM generate_series(1,201) n",
      [tenantId, actorId],
    );
    await client.query(
      "INSERT INTO privacy_legal_holds (id,tenant_id,scope_type,scope_value,scope_sha256,reason,created_by,created_at) " +
        "SELECT ('82000000-0000-4000-8000-'||lpad(n::text,12,'0'))::uuid,$1,'REFERENCE','SIGNED-HOLD-'||n,md5(n::text)||md5(n::text),'Synthetic paging hold',$2," +
        "'2026-11-25T00:00:00Z'::timestamptz + least(n,2) * interval '1 microsecond' FROM generate_series(1,201) n",
      [tenantId, actorId],
    );
  });

  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
  });
  try {
    identity.profile = "privacy-paging-admin";
    await context.addCookies([
      { name: "wasalx_locale", value: locale, url: origin },
    ]);
    const login = await context.request.get(
      origin + "/auth/login?tenant_id=" + tenantId + "&return_to=/app",
    );
    assert.equal(login.status(), 200);
    const { value: session } = await storedSession(
      context,
      redis,
      origin,
      "wasalx_session",
      "wasalx:portal:session:",
    );
    assert.equal(session.tenantId, tenantId);
    assert.equal(session.role, "tenant_admin");

    const copy = getMessages(locale);
    for (const [list, prefix] of [
      ["requests", "SIGNED-REQUEST-"],
      ["holds", "SIGNED-HOLD-"],
    ]) {
      await t.test(
        "signed privacy " +
          list +
          " finish paging beyond row 200 (" +
          locale +
          ")",
        async () => {
          const page = await context.newPage();
          try {
            await page.clock.setFixedTime(new Date("2026-11-26T12:00:00.000Z"));
            await page.goto(origin + "/app?view=settings&tab=privacy");
            await expect(page.locator("html")).toHaveAttribute(
              "dir",
              locale === "ar" ? "rtl" : "ltr",
            );
            const section = page.locator("#settings-panel section").filter({
              has: page.getByRole("heading", {
                name: copy["tenant.privacy." + list + ".title"],
                exact: true,
              }),
            });
            const rows = section.getByRole("listitem");
            const oldest = section.getByText(prefix + "1", { exact: true });
            await expect(rows).toHaveCount(200);
            await expect(oldest).toHaveCount(0);
            const more = section.getByRole("button", {
              name: copy["tenant.metaCoexistence.more"],
              exact: true,
            });
            await more.click({ timeout: 5_000 });
            await expect(oldest).toBeVisible();
            await expect(rows).toHaveCount(201);
            await expect(rows.last()).toContainText(prefix + "1");
            await expect(more).toHaveCount(0);

            const endpoint = origin + "/api/privacy/" + list;
            const first = await context.request.get(endpoint);
            assert.equal(first.status(), 200);
            assert.equal(first.headers()["cache-control"], "private, no-store");
            const firstRows = await first.json();
            assert.equal(firstRows.length, 200);
            assert.equal(firstRows[0].scope_value, prefix + "201");
            assert.equal(firstRows.at(-1).scope_value, prefix + "2");
            const cursor = first.headers()["x-next-cursor"];
            assert.equal(cursor, firstRows.at(-1).id);
            const last = await context.request.get(endpoint, {
              params: { cursor },
            });
            assert.equal(last.status(), 200);
            assert.equal(last.headers()["x-next-cursor"], undefined);
            assert.deepEqual(
              (await last.json()).map((row) => row.scope_value),
              [prefix + "1"],
            );
            assert.equal(
              (
                await context.request.get(endpoint, {
                  params: { limit: "201" },
                })
              ).status(),
              400,
            );
            assert.equal(
              (
                await context.request.get(endpoint, {
                  params: { cursor: "invalid" },
                })
              ).status(),
              400,
            );
          } finally {
            await page.close();
          }
        },
      );
    }
  } finally {
    try {
      await context.close();
    } finally {
      await withTenantTransaction(admin, async (client) => {
        await client.query(
          "DELETE FROM privacy_legal_holds WHERE tenant_id=$1 AND created_by=$2",
          [tenantId, actorId],
        );
        await client.query(
          "DELETE FROM privacy_requests WHERE tenant_id=$1 AND requested_by=$2",
          [tenantId, actorId],
        );
      });
    }
  }
}

async function signInPlatform(resources, portalOrigin, context, page) {
  resources.identity.profile = "platform";
  await page.goto(`${portalOrigin}/platform`);
  await page
    .getByRole("heading", { level: 1, name: "Workspaces", exact: true })
    .waitFor();
  await platformTenantCell(page).waitFor();
  const firstPlatform = await storedSession(
    context,
    resources.redis,
    portalOrigin,
    "wasalx_platform_session",
    "wasalx:platform-portal:session:",
  );
  assert.equal(firstPlatform.value.subject, "platform-operator-subject");
  const platformRead = await context.request.get(
    `${portalOrigin}/api/platform-console/operations/tenants?limit=50`,
  );
  assert.equal(platformRead.status(), 200);
  assert.equal(platformRead.headers()["cache-control"], "no-store");
  assert.equal((await platformRead.json()).items[0].tenant_id, tenantId);
  return firstPlatform;
}

export async function storedSession(
  context,
  redis,
  origin,
  cookieName,
  prefix,
  phase,
) {
  phase?.("read-browser-session-cookie");
  const cookie = (await context.cookies(origin)).find(
    ({ name }) => name === cookieName,
  );
  assert.ok(cookie?.value);
  phase?.("read-redis-session-row");
  const raw = await redis.get(`${prefix}${cookie.value}`);
  assert.ok(raw);
  return { id: cookie.value, value: JSON.parse(raw) };
}

async function seed(admin) {
  await withTenantTransaction(admin, async (client) => {
    await client.query(
      "INSERT INTO tenants (id,name,slug,state) VALUES ($1,$2,'invitation-proof','ACTIVE')",
      [tenantId, tenantName],
    );
    await client.query(
      "INSERT INTO users (id,oidc_subject,email,display_name) VALUES ('30000000-0000-4000-8000-000000000003','inviter-subject','owner@invitation.test','Invitation Owner')",
    );
    await client.query(
      "INSERT INTO tenant_memberships (tenant_id,user_id,role) VALUES ($1,'30000000-0000-4000-8000-000000000003','tenant_owner')",
      [tenantId],
    );
    await client.query(
      `
      INSERT INTO zammad_instances
        (id,tenant_id,base_url,version,state,database_reference,search_namespace,storage_prefix,service_secret_reference,privacy_secret_reference,last_healthy_at)
      VALUES ('31000000-0000-4000-8000-000000000001',$1::uuid,'https://zammad.invitation.invalid','7.0.1','WORKING','db://invitation','invitation','invitation/','secret://tenants/'||$1::uuid::text||'/zammad/service','secret://tenants/'||$1::uuid::text||'/zammad/privacy',now())
    `,
      [tenantId],
    );
    await client.query(
      `
      INSERT INTO tenant_invitations
        (id,tenant_id,email,display_name,role,token_hash,expires_at,invited_by,create_idempotency_key,create_request_sha256)
      VALUES
        ('32000000-0000-4000-8000-000000000002',$1,'invitee@invitation.test','Valid Invitee','agent',$2,now()+interval '1 day','30000000-0000-4000-8000-000000000003','platform-invitation-e2e',$3),
        ('32000000-0000-4000-8000-000000000004',$1,'expired@invitation.test','Expired Invitee','agent',$4,now()-interval '1 hour','30000000-0000-4000-8000-000000000003','platform-invitation-expired',$5)
    `,
      [
        tenantId,
        sha256(invitationToken),
        "e".repeat(64),
        sha256(expiredInvitationToken),
        "f".repeat(64),
      ],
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
  sessions = new Set();
  authorizations = [];
  logouts = [];
  sockets = new Set();
  profile = "platform";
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
      kid: "platform-invitation-test",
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
  signAccessToken(subject, audience, claims) {
    return new SignJWT(claims)
      .setProtectedHeader({ alg: "RS256", kid: this.jwk.kid })
      .setIssuer(this.origin)
      .setAudience(audience)
      .setSubject(subject)
      .setIssuedAt()
      .setExpirationTime("10m")
      .sign(this.privateKey);
  }
  async handle(request, response) {
    const url = new URL(request.url, this.origin);
    if (url.pathname === "/health")
      return json(response, 200, { status: "ok" });
    if (url.pathname === "/jwks")
      return json(response, 200, { keys: [this.jwk] });
    if (this.privacyTarget && request.method === "POST") {
      const instanceId = "31000000-0000-4000-8000-000000000001";
      const token = "synthetic-native-privacy-fixture-token";
      const signingKey = "synthetic-native-privacy-fixture-signing-key";
      if (url.pathname === "/v1/resolve") {
        assert.deepEqual(JSON.parse(await body(request)), {
          reference: "secret://tenants/" + tenantId + "/zammad/service",
        });
        return json(response, 200, {
          instance_id: instanceId,
          token,
          jwt_secret: signingKey,
        });
      }
      if (url.pathname === "/api/v1/wasalx/portal-workspace") {
        const envelope = await body(request);
        const message = JSON.parse(envelope);
        assert.equal(message.tenant_id, tenantId);
        assert.equal(message.instance_id, instanceId);
        assert.equal(message.actor.subject, "inviter-subject");
        assert.equal(message.operation, "PRIVACY_TARGET");
        assert.deepEqual(message.input, {
          scope_type: "ZAMMAD_TICKET",
          reference: "1042",
        });
        assert.equal(request.headers.authorization, "Token token=" + token);
        const signed = [
          message.purpose,
          "POST",
          url.pathname,
          request.headers["x-wasalx-timestamp"],
          envelope,
        ].join("\n");
        assert.equal(
          request.headers["x-wasalx-signature"],
          createHmac("sha256", signingKey).update(signed).digest("hex"),
        );
        return json(response, 200, {
          ...this.privacyTarget,
          scope_value: "42",
        });
      }
    }
    if (url.pathname === "/authorize") {
      if (url.searchParams.get("client_id") === "wasalx-platform-portal") {
        assert.equal(url.searchParams.get("prompt"), "login");
        assert.equal(url.searchParams.get("max_age"), "0");
      }
      const existing = /(?:^|;\s*)wasalx_identity_session=([^;]+)/u.exec(
        request.headers.cookie ?? "",
      )?.[1];
      const hadSession =
        typeof existing === "string" && this.sessions.has(existing);
      const sessionId = hadSession ? existing : randomUUID();
      if (!hadSession) this.sessions.add(sessionId);
      this.authorizations.push({ hadSession, sessionId, uiLocales: url.searchParams.get("ui_locales") });
      const code = randomUUID();
      this.codes.set(code, {
        sid: sessionId,
        nonce: url.searchParams.get("nonce"),
        challenge: url.searchParams.get("code_challenge"),
        clientId: url.searchParams.get("client_id"),
        redirectUri: url.searchParams.get("redirect_uri"),
        profile: this.profile,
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
      const record = this.codes.get(form.get("code"));
      assert.ok(record);
      assert.equal(form.get("client_id"), record.clientId);
      assert.equal(form.get("redirect_uri"), record.redirectUri);
      assert.equal(
        base64url(
          createHash("sha256").update(form.get("code_verifier")).digest(),
        ),
        record.challenge,
      );
      this.codes.delete(form.get("code"));
      const now = Math.floor(Date.now() / 1_000);
      const identity = identityFor(record.profile);
      const authenticationMethods =
        record.clientId === "wasalx-platform-portal"
          ? ["pwd", "otp"]
          : ["pwd", "mfa"];
      const accessClaims = {
        email: identity.email,
        email_verified: true,
        name: identity.name,
        auth_time: now,
        amr: authenticationMethods,
        ...(record.clientId === "wasalx-platform-portal"
          ? { platform_role: "platform_operator" }
          : {}),
      };
      const accessToken = await this.signAccessToken(
        identity.subject,
        record.clientId === "wasalx-platform-portal"
          ? "wasalx-platform-api"
          : "wasalx-control-api",
        accessClaims,
      );
      const idToken = await new SignJWT({
        sid: record.sid,
        nonce: record.nonce,
        email: identity.email,
        email_verified: true,
        name: identity.name,
        auth_time: now,
        amr: authenticationMethods,
      })
        .setProtectedHeader({ alg: "RS256", kid: "platform-invitation-test" })
        .setIssuer(this.origin)
        .setAudience(record.clientId)
        .setSubject(identity.subject)
        .setIssuedAt()
        .setExpirationTime("10m")
        .sign(this.privateKey);
      return json(response, 200, {
        access_token: accessToken,
        id_token: idToken,
        refresh_token: `refresh-${record.profile}`,
        expires_in: 600,
        token_type: "Bearer",
      });
    }
    response.writeHead(404);
    response.end();
  }
  async close() {
    for (const socket of this.sockets) socket.destroy();
    this.server.close();
    await once(this.server, "close");
  }
}

function identityFor(profile) {
  if (
    /^slice-three-invite-(supervisor|auditor)-(en|ar)-(1440|390)$/u.test(
      profile,
    )
  ) {
    return {
      subject: profile,
      email: profile + "@example.test",
      name: "Synthetic Invitee",
    };
  }
  if (/^slice-five-(tenant_admin|supervisor|agent|auditor)$/u.test(profile)) {
    const role = profile.slice("slice-five-".length);
    return {
      subject: profile,
      email: role + "@invitation.test",
      name: "Fixture " + role,
    };
  }
  if (profile === "privacy-paging-admin")
    return {
      subject: profile,
      email: "privacy-paging@invitation.test",
      name: "Privacy Paging Admin",
    };
  if (profile === "inviter")
    return {
      subject: "inviter-subject",
      email: "owner@invitation.test",
      name: "Invitation Owner",
    };
  if (profile === "revocation-invitee")
    return {
      subject: "revocation-invitee",
      email: "revocation@invitation.test",
      name: "Revocation Invitee",
    };
  if (/^revocation-invitee-(en|ar)-(1440|390)$/u.test(profile))
    return {
      subject: profile,
      email: profile + "@invitation.test",
      name: "Revocation Invitee",
    };
  if (profile === "platform")
    return {
      subject: "platform-operator-subject",
      email: "operator@platform.test",
      name: "Platform Operator",
    };
  if (profile === "valid-invitee")
    return {
      subject: "valid-invitee-subject",
      email: "invitee@invitation.test",
      name: "Valid Invitee",
    };
  if (profile === "expired-invitee")
    return {
      subject: "expired-invitee-subject",
      email: "expired@invitation.test",
      name: "Expired Invitee",
    };
  if (profile === "race-invitee-en" || profile === "race-invitee-ar") {
    return {
      subject: profile,
      email: `race-${profile.slice(-2)}@invitation.test`,
      name: "Concurrent Invitee",
    };
  }
  const concurrentOwner = /^concurrent-owner-(a|b)-(en|ar)$/u.exec(profile);
  if (concurrentOwner) {
    const [, slot, lang] = concurrentOwner;
    return {
      subject: profile,
      email: `concurrent-owner-${slot}-${lang}@invitation.test`,
      name: `Concurrent Owner ${slot.toUpperCase()}`,
    };
  }
  return {
    subject: "wrong-invitee-subject",
    email: "wrong@invitation.test",
    name: "Wrong Invitee",
  };
}

export function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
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
export function waitFor(operation, label) {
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
    windowsHide: true,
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
  if (globalThis.process.platform === "win32") {
    await command(
      "taskkill.exe",
      ["/PID", String(process.child.pid), "/T", "/F"],
      true,
    );
    await waitForChildExit(process.child, 5_000);
    assert.notEqual(
      process.child.exitCode,
      null,
      `${process.label} child tree did not stop`,
    );
    return;
  }
  try {
    globalThis.process.kill(-process.child.pid, "SIGTERM");
  } catch {
    return;
  }
  await waitForChildExit(process.child, 5_000);
  if (process.child.exitCode === null) {
    try {
      globalThis.process.kill(-process.child.pid, "SIGKILL");
    } catch {
      return;
    }
    await waitForChildExit(process.child, 2_000);
  }
}
async function runProcess(executable, args, extraEnv) {
  const child = start(executable, executable, args, extraEnv);
  const [code] = await once(child.child, "exit");
  assert.equal(code, 0, child.logs());
}
async function command(executable, args, ignoreFailure = false) {
  const child = start(executable, executable, args, {});
  const [code] = await once(child.child, "exit");
  if (!ignoreFailure) assert.equal(code, 0, child.logs());
  return child.logs();
}
async function succeeds(executable, args) {
  const child = start(executable, executable, args, {});
  const [code] = await once(child.child, "exit");
  return code === 0;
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
