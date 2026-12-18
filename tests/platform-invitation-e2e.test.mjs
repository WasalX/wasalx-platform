import { axeOnReady } from "./helpers/browser-readiness.mjs";
import { expect } from "@playwright/test";
import { assertSignedInvitationBrowserJourneys } from "./support/slice-three-invitation.fixture.mjs";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { assertNativeStepUpJourneys, prepareNativeStepUp } from "./support/slice-three-keycloak-step-up.fixture.mjs";
import test from "node:test";
import { assertSignedSupportJourneys } from "./support/slice-three-support.fixture.mjs";
import { assertSignedAuditDownloads } from "./support/signed-audit-downloads.mjs";
import { Pool } from "pg";
import { assertSignedOperatorBoundary, assertSignedOperatorEmptyQueue } from "./support/signed-platform-operator-journeys.mjs";
import { assertAuthErrorPagesStartNoSignIn } from "./support/signed-auth-error-pages.fixture.mjs";
import { assertPlatformLoadingFollowsStoredTheme } from "./support/signed-platform-loading-theme.fixture.mjs";
import { localeMetadata } from "../lib/i18n/locales.ts";
import { assertSignedOwnerPrivacy } from "./support/signed-owner-privacy.mjs";
import { arabicPlatformMessages } from "../lib/i18n/messages/ar/platform.ts";
import { getMessages } from "../lib/i18n/messages/index.ts";
import { assertSignedUsageCsv } from "./support/signed-meta-usage-csv.mjs";
import { assertSignedTransitionPaging } from "./support/signed-transition-paging.fixture.mjs";
import { ConnectionOperationProcessor } from "../services/connector-worker/dist/services/connector-worker/src/connection-operation-processor.js";
import { ConnectionOperationRepository } from "../services/connector-worker/dist/services/connector-worker/src/connection-operation-repository.js";
import {
  expiredInvitationToken,
  invitationToken,
  platformTenantNavigation,
  sha256,
  storedSession,
  tenantId,
  withSignedPlatformFixture,
  withTenantTransaction,
} from "./support/signed-platform-fixture.mjs";

test("platform and invitation journeys cross signed OIDC, portal, API, Redis, and PostgreSQL", { timeout: 300_000 }, async (t) => {
  await withSignedPlatformFixture(async ({ resources, portalOrigin, signIn, connectorWorkerUrl, freePort, nativeTenantRuntime }) => {
    await t.test("identity fixture returns a generic error when its handler fails", async (t) => {
      t.mock.method(resources.identity, "handle", async () => {
        throw new Error("Synthetic identity fixture failure");
      });
      const response = await fetch(`${resources.identity.origin}/health`, { signal: AbortSignal.timeout(5_000) });
      assert.equal(response.status, 500);
      assert.equal(await response.text(), "Internal Server Error");
    });
    const context = await resources.browser.newContext();
    const page = await context.newPage();
    const browserErrors = [];
    const requests = [];
    const invitationStarts = [];
    page.on("pageerror", (error) => browserErrors.push(`page: ${error.message}`));
    page.on("console", (message) => { if (message.type() === "error") browserErrors.push(`console: ${message.text()}`); });
    page.on("request", (request) => requests.push(request.url()));
    page.on("response", (response) => {
      const { pathname } = new URL(response.url());
      const status = response.status();
      if (status >= 400 && status < 600) {
        browserErrors.push(`response: ${status} ${response.request().method()} ${pathname}`);
      }
      if (pathname === "/api/invitations/accept/start") invitationStarts.push(response);
    });

    for (const state of ["accepted", "accepted_session_pending"]) {
      await page.goto(`${portalOrigin}/invitations/result?state=${state}`);
      assert.equal(await page.getByRole("main").getByRole("link", { name: "Back to WasalX" }).getAttribute("href"), "/");
      assert.equal(await page.getByRole("heading", { name: "You have joined the workspace" }).count(), 0);
      assert.equal((await context.cookies(portalOrigin)).some(({ name }) => name === "wasalx_session"), false);
    }
    await page.goto(`${portalOrigin}/invitations/accept#token=invalid`);
    await page.waitForFunction(() => window.location.hash === "");
    assert.equal(invitationStarts.length, 0);

    const firstPlatform = await signIn(context, page);
    await assertBasicAxe(page);
    await assertSystemShellPaint(t, resources, portalOrigin, context, "platform");
    await page.setViewportSize({ width: 390, height: 844 });
    const mobileGeometry = await page.evaluate(() => ({ viewport: window.innerWidth, root: document.documentElement.scrollWidth }));
    assert.ok(mobileGeometry.root <= mobileGeometry.viewport, `platform root overflows mobile viewport: ${JSON.stringify(mobileGeometry)}`);
    await page.setViewportSize({ width: 1280, height: 720 });
    const tenantOperations = await (await context.request.get(`${portalOrigin}/api/platform-console/operations/tenants?limit=50`)).json();

    await t.test("Arabic platform workspace operations localize failed provisioning", async () => {
      const arabic = await resources.browser.newContext({ storageState: await context.storageState(), locale: "ar-SA" });
      try {
        await arabic.addCookies([{ name: "wasalx_locale", value: "ar", url: portalOrigin }]);
        const arabicPage = await arabic.newPage();
        const englishError = "The provisioning worker could not finish its last step.";
        await arabicPage.route("**/api/platform-console/operations/tenants?*", (route) => route.fulfill({
          json: {
            ...tenantOperations,
            items: tenantOperations.items.map(operation => ({
              ...operation, status: "FAILED", error_code: "PROVISIONING_FAILED", safe_error: englishError,
            })),
          },
        }));
        await arabicPage.goto(`${portalOrigin}/platform#tenants`);
        await expect(arabicPage.locator("html")).toHaveAttribute("lang", "ar");
        await arabicPage.getByRole("textbox", { name: arabicPlatformMessages["platform.tenants.searchLabel"], exact: true })
          .fill("Invitation Proof Workspace");
        const row = arabicPage.getByRole("row").filter({ hasText: "Invitation Proof Workspace" });
        await expect(row.getByText(arabicPlatformMessages["platform.tenants.operationFailed"], { exact: true })).toBeVisible();
        await expect(arabicPage.getByText(englishError, { exact: false })).toHaveCount(0);
      } finally {
        await arabic.close();
      }
    });

    const suspendPath = `/api/platform-console/tenants/${tenantId}/suspend`;
    // Wait for the browser response so the error collector sees the deliberate denial.
    const [forbiddenSuspend] = await Promise.all([
      page.waitForResponse(
        (response) => response.url() === `${portalOrigin}${suspendPath}` && response.request().method() === "POST",
      ),
      page.evaluate(async (path) => {
        await fetch(path, {
          method: "POST", headers: { "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
          body: JSON.stringify({ reason: "Must fail without browser CSRF proof" }),
        });
      }, suspendPath),
    ]);
    assert.equal(forbiddenSuspend.status(), 403);
    assert.equal((await resources.admin.query("SELECT state FROM tenants WHERE id=$1", [tenantId])).rows[0].state, "ACTIVE");
    const suspendResponseError = `response: 403 POST ${suspendPath}`;
    const forbiddenConsoleError = "console: Failed to load resource: the server responded with a status of 403 (Forbidden)";
    assert.equal(browserErrors.filter((error) => error === suspendResponseError).length, 1, browserErrors.join("\n"));
    assert.deepEqual(browserErrors.filter((error) => error !== suspendResponseError && error !== forbiddenConsoleError), []);
    browserErrors.length = 0;

    await signOutDuringRefresh(resources, portalOrigin, context, page, firstPlatform.id, "Sign out of platform operations");

    resources.identity.profile = "expired-invitee";
    await page.goto(`${portalOrigin}/invitations/accept#token=${expiredInvitationToken}`);
    await page.waitForURL("**/invitations/result?state=expired_or_used");
    await page.getByRole("heading",{name:"This invitation has expired or was already used"}).waitFor();
    assert.equal(await page.getByRole("main").getByRole("link",{name:"Sign in",exact:true}).getAttribute("href"),"/auth/login?return_to=/app");
    assert.deepEqual((await resources.admin.query(`SELECT
      (SELECT count(*)::integer FROM users WHERE oidc_subject='expired-invitee-subject') AS users,
      (SELECT count(*)::integer FROM tenant_memberships member JOIN users identity ON identity.id=member.user_id
        WHERE identity.oidc_subject='expired-invitee-subject') AS memberships,
      (SELECT count(*)::integer FROM audit_events WHERE action='team.invitation_accepted'
        AND target_id='32000000-0000-4000-8000-000000000004') AS audits,
      (SELECT state FROM tenant_invitations WHERE id='32000000-0000-4000-8000-000000000004') AS invitation_state`)).rows,[
      {users:0,memberships:0,audits:0,invitation_state:"PENDING"},
    ]);

    resources.identity.profile = "wrong-invitee";
    await page.goto(`${portalOrigin}/invitations/accept#token=${invitationToken}`);
    await page.waitForURL("**/invitations/result?state=identity_mismatch");
    await page.getByRole("heading", { name: "Use the account that was invited" }).waitFor();
    assert.equal(await page.getByRole("main").getByRole("link", { name: "Back to WasalX" }).getAttribute("href"), "/");
    await assertBasicAxe(page);
    assert.equal((await resources.admin.query("SELECT state FROM tenant_invitations WHERE token_hash=$1", [sha256(invitationToken)])).rows[0].state, "PENDING");
    assert.equal((await context.cookies(portalOrigin)).some(({ name }) => name === "wasalx_session"), false);

    resources.identity.profile = "valid-invitee";
    await page.goto(`${portalOrigin}/invitations/accept#token=${invitationToken}`);
    await page.waitForURL("**/app");
    await page.getByRole("heading", { name: "Operational overview" }).waitFor();
    await assertBasicAxe(page);
    const tenantSession = await storedSession(context, resources.redis, portalOrigin, "wasalx_session", "wasalx:portal:session:");
    assert.equal(tenantSession.value.tenantId, tenantId);
    assert.equal(tenantSession.value.subject, "valid-invitee-subject");
    await assertSystemShellPaint(t, resources, portalOrigin, context, "tenant");

    await page.goto(`${portalOrigin}/invitations/accept#token=${invitationToken}`);
    await page.waitForURL("**/invitations/result?state=expired_or_used");
    await page.getByRole("heading",{name:"This invitation has expired or was already used"}).waitFor();
    assert.equal(invitationStarts.length, 4);
    for (const response of invitationStarts) {
      assert.equal(response.status(), 200);
      assert.equal(response.headers()["cache-control"], "no-store");
      assert.equal(response.headers()["referrer-policy"], "no-referrer");
    }
    for(const [state,label,href] of [
      ["accepted","Back to WasalX","/"],
      ["expired_or_used","Sign in","/auth/login?return_to=/app"],
      ["identity_mismatch","Back to WasalX","/"],
      ["identity_unverified","Back to WasalX","/"],
      ["membership_conflict","Sign in","/auth/login?return_to=/app"],
      ["accepted_session_pending","Back to WasalX","/"],
      ["authentication_failed","Back to WasalX","/"],
    ]){
      await page.goto(`${portalOrigin}/invitations/result?state=${state}`);
      assert.equal(await page.getByRole("main").getByRole("link",{name:label,exact:true}).getAttribute("href"),href);
    }
    assert.equal(requests.some((url) => url.includes(invitationToken)), false, "invitation token leaked into an HTTP request URL");
    const invitationEvidence = await resources.admin.query(`
      SELECT i.state,m.role,u.oidc_subject,
        EXISTS (SELECT 1 FROM audit_events a WHERE a.tenant_id=i.tenant_id AND a.action='team.invitation_accepted' AND a.target_id=i.id::text) AS audited
      FROM tenant_invitations i
      JOIN users u ON u.id=i.accepted_by
      JOIN tenant_memberships m ON m.tenant_id=i.tenant_id AND m.user_id=u.id
      WHERE i.token_hash=$1`, [sha256(invitationToken)]);
    assert.deepEqual(invitationEvidence.rows, [{ state: "ACCEPTED", role: "agent", oidc_subject: "valid-invitee-subject", audited: true }]);
    const platformAudit = await resources.admin.query(
      "SELECT DISTINCT action FROM platform_operations_audit_events WHERE operator_subject=$1 ORDER BY action",
      ["platform-operator-subject"],
    );
    assert.deepEqual(platformAudit.rows.map(({ action }) => action), ["platform.overview_inspected", "platform.tenants_inspected"]);
    assert.deepEqual(browserErrors, []);
    await context.close();

    for (const [locale, width, height] of [["en", 390, 844], ["ar", 1280, 720], ["ar", 390, 844]]) {
      await t.test(`${locale} ${width}px: signing out revokes the platform session while overview refresh is pending`, async () => {
        const context = await resources.browser.newContext({ viewport: { width, height } });
        try {
          const page = await context.newPage();
          const session = await signIn(context, page);
          if (locale === "ar") {
            await context.addCookies([{ name: "wasalx_locale", value: locale, url: portalOrigin }]);
            await page.reload();
          }
          await expect(page.locator("html")).toHaveAttribute("lang", locale);
          await expect(page.locator("html")).toHaveAttribute("dir", localeMetadata[locale].direction);
          await signOutDuringRefresh(
            resources, portalOrigin, context, page, session.id, getMessages(locale)["platform.actions.signOut"],
          );
        } finally {
          await context.close();
        }
      });
    }
    for (const locale of ["en", "ar"]) {
      await t.test(`${locale}: interrupted invitation start recovers and concurrent signed callbacks redeem once`, async (subtest) => {
        const messages = getMessages(locale);
        const token = randomBytes(32).toString("base64url");
        const invitationId = randomUUID();
        resources.identity.profile = `race-invitee-${locale}`;
        await withTenantTransaction(resources.admin, async (client) => {
          await client.query(`
            INSERT INTO tenant_invitations
              (id,tenant_id,email,display_name,role,token_hash,expires_at,invited_by,create_idempotency_key,create_request_sha256)
            SELECT $1,tenant_id,$2,'Concurrent Invitee','tenant_admin',$3,expires_at,invited_by,$4,$3
            FROM tenant_invitations WHERE token_hash=$5
          `, [invitationId, `race-${locale}@invitation.test`, sha256(token), `parallel-invitation-${locale}`, sha256(invitationToken)]);
        });
        const contexts = await Promise.all([1280, 390].map(async (width) => {
          const candidate = await resources.browser.newContext({ viewport: { width, height: 844 }, locale });
          await candidate.addCookies([{ name: "wasalx_locale", value: locale, url: portalOrigin }]);
          return candidate;
        }));
        const callbacksReady = Promise.withResolvers();
        try {
          const pages = await Promise.all(contexts.map((candidate) => candidate.newPage()));
          const authorizationLocales = [];
          const callbackStates = new Set();
          const startResponses = [];
          for (const candidate of pages) {
            candidate.on("request", (request) => {
              const url = new URL(request.url());
              if (url.origin === resources.identity.origin && url.pathname === "/authorize") authorizationLocales.push(url.searchParams.get("ui_locales"));
            });
            candidate.on("response", (response) => {
              if (new URL(response.url()).pathname === "/api/invitations/accept/start") startResponses.push(response.status());
            });
            await candidate.route("**/invitations/callback?*", async (route) => {
              callbackStates.add(new URL(route.request().url()).searchParams.get("state"));
              if (callbackStates.size === 2) callbacksReady.resolve();
              await callbacksReady.promise;
              await route.continue();
            });
            await candidate.route("**/api/invitations/accept/start", (route) => route.fulfill({
              status: 503, json: { error: "Synthetic start unavailable" },
            }), { times: 1 });
          }
          const inviteUrl = `${portalOrigin}/invitations/accept#token=${token}`;
          await Promise.all(pages.map((candidate) => candidate.goto(inviteUrl)));
          await Promise.all(pages.map((candidate) =>
            expect(candidate.getByRole("heading", { name: messages["invitation.accept.unavailable"] })).toBeVisible()));
          assert.deepEqual(startResponses, [503, 503]);
          assert.equal((await resources.admin.query("SELECT state FROM tenant_invitations WHERE id=$1", [invitationId])).rows[0].state, "PENDING");
          await Promise.all(pages.map((candidate) =>
            candidate.getByRole("button", { name: messages["invitation.accept.retry"] }).click()));
          await Promise.all(pages.map((candidate) => candidate.waitForURL((url) =>
            url.pathname === "/app" || url.pathname === "/invitations/result")));
          const winners = pages.filter((candidate) => new URL(candidate.url()).pathname === "/app");
          assert.equal(winners.length, 1);
          const winner = winners[0];
          const loser = pages.find((candidate) => candidate !== winner);
          await expect(winner.getByRole("heading", { name: messages["tenant.title.overview"] })).toBeVisible();
          await loser.waitForURL("**/invitations/result?state=expired_or_used");
          await expect(loser.getByRole("heading", { name: messages["invitation.result.expired.title"] })).toBeVisible();
          for (const candidate of pages) await expect(candidate.locator("html")).toHaveAttribute("lang", locale);
          assert.deepEqual(authorizationLocales, [locale, locale]);
          assert.deepEqual(startResponses, [503, 503, 200, 200]);
          const session = await storedSession(winner.context(), resources.redis, portalOrigin, "wasalx_session", "wasalx:portal:session:");
          assert.equal(session.value.subject, `race-invitee-${locale}`);
          assert.equal((await loser.context().cookies(portalOrigin)).some(({ name }) => name === "wasalx_session"), false);
          assert.deepEqual((await resources.admin.query(`
            SELECT state,
              (SELECT count(*)::integer FROM tenant_memberships WHERE tenant_id=$2 AND user_id=i.accepted_by AND role='tenant_admin') AS memberships,
              (SELECT count(*)::integer FROM audit_events WHERE action='team.invitation_accepted' AND target_id=i.id::text) AS audits
            FROM tenant_invitations i WHERE id=$1
          `, [invitationId, tenantId])).rows, [{ state: "ACCEPTED", memberships: 1, audits: 1 }]);
          const mailboxSave = await winner.request.post(`${portalOrigin}/api/inbox`, {
            headers: { origin: portalOrigin, "x-wasalx-csrf": session.value.csrfToken },
            data: { operation: "MAILBOX_SAVE", input: { mailbox_id: "11", operation_id: randomUUID(), expected_version: "1" } },
          });
          assert.equal(mailboxSave.status(), 403);
          assert.match((await mailboxSave.json()).error, /Customer email administration is unavailable/u);

          const noGroups = await winner.request.get(`${portalOrigin}/api/groups`);
          assert.equal(noGroups.status(), 200);
          assert.deepEqual(await noGroups.json(), []);
          const connections = [randomUUID(), randomUUID()];
          const otherGroupId = randomUUID();
          const workerId = randomUUID();
          const workerOrigin = "http://127.0.0.1:65534";
          const workerSecret = "secret://test-waha-admin";
          const providerSession = "synthetic-group-discovery";
          await withTenantTransaction(resources.admin, async (client) => {
            await client.query(`
              INSERT INTO connections (id, tenant_id, name, provider, engine, state, secret_reference)
              VALUES ($1,$3,'First synthetic line','WAHA','GOWS','WORKING','secret://synthetic-first'),
                     ($2,$3,'Second synthetic line','WAHA','GOWS','WORKING','secret://synthetic-second')
            `, [...connections, tenantId]);
            await client.query(`
              INSERT INTO whatsapp_groups (id, tenant_id, connection_id, external_group_id, display_name)
              VALUES ($1,$2,$3,'10003@g.us','Gamma group')
            `, [otherGroupId, tenantId, connections[1]]);
            await client.query(`
              INSERT INTO provider_sessions (tenant_id,connection_id,opaque_session_id,state,provider_state,session_storage_reference)
              VALUES ($1,$2,$3,'WORKING','WORKING','storage://synthetic-discovery')
            `, [tenantId, connections[0], providerSession]);
            await client.query(`
              INSERT INTO webhook_routes (tenant_id,connection_id,provider,route_token_sha256,hmac_secret_reference,state)
              VALUES ($1,$2,'WAHA',$3,$4,'ACTIVE')
            `, [tenantId, connections[0], sha256(randomUUID()), `secret://${tenantId}/connections/${connections[0]}/webhook`]);
            await client.query(`
              INSERT INTO waha_workers (id,worker_key,engine,base_url,secret_reference,capacity,health_state,last_heartbeat_at)
              VALUES ($1,$2,'GOWS',$3,$4,5,'HEALTHY',now())
            `, [workerId, `fixture-gows-${locale}`, workerOrigin, workerSecret]);
          });
          try {
            const connectionList = `${portalOrigin}/api/groups?connection=${connections[0]}`;
            const emptyConnection = await winner.request.get(connectionList);
            assert.equal(emptyConnection.status(), 200);
            assert.deepEqual(await emptyConnection.json(), []);
            const accepted = await winner.request.post(`${portalOrigin}/api/connections/${connections[0]}/groups/sync`, {
              headers: { origin: portalOrigin, "x-wasalx-csrf": session.value.csrfToken, "idempotency-key": randomUUID() },
              data: {},
            });
            assert.equal(accepted.status(), 202);
            const { operation } = await accepted.json();
            assert.equal(operation.type, "SYNC_GROUPS");
            assert.equal(operation.state, "QUEUED");
            const providerGroups = [
              { JID: "10001@g.us", Name: "Alpha group", ParticipantCount: 0 },
              { JID: "10002@g.us", Name: "Beta group", ParticipantCount: 0 },
            ];
            const providerResponses = new Map([
              [`GET ${workerOrigin}/api/sessions/${providerSession}`, {
                name: providerSession, status: "WORKING", engine: { engine: "GOWS" },
              }],
              [`GET ${workerOrigin}/api/${providerSession}/groups?limit=100&offset=0&exclude=participants`, providerGroups],
              [`GET ${workerOrigin}/api/sessions/${providerSession}/me`, { id: "12025550131@c.us" }],
            ]);
            const providerCalls = [];
            const provider = subtest.mock.method(globalThis, "fetch", async (input, init) => {
              const call = `${init?.method ?? "GET"} ${String(input)}`;
              providerCalls.push(call);
              const body = providerResponses.get(call);
              return body === undefined ? new Response(null, { status: 404 }) : Response.json(body);
            });
            const resolvedReferences = [];
            const repository = new ConnectionOperationRepository(new Pool({
              connectionString: connectorWorkerUrl, options: "-c role=wasalx_connector_worker", max: 2,
            }));
            const previousRecipientScope = process.env.WASALX_TEST_RECIPIENT_ALLOWLIST;
            try {
              process.env.WASALX_TEST_RECIPIENT_ALLOWLIST = JSON.stringify(providerGroups.map(({ JID }) => JID));
              const worker = new ConnectionOperationProcessor(repository, {
                resolve: async (reference) => {
                  resolvedReferences.push(reference);
                  return reference === workerSecret ? { apiKey: "synthetic-waha-key" } : {};
                },
              }, { publicWebhookBaseUrl: "https://portal.example.test" });
              const drain = await worker.drainTenant(tenantId);
              assert.equal(drain.claimed, 1, JSON.stringify(drain));
              const completed = await resources.admin.query(
                "SELECT state, error_code FROM connection_operations WHERE tenant_id=$1 AND id=$2",
                [tenantId, operation.id],
              );
              const diagnostics = JSON.stringify({ drain, operations: completed.rows });
              assert.deepEqual(resolvedReferences, [workerSecret], diagnostics);
              assert.deepEqual(providerCalls, [...providerResponses.keys()], diagnostics);
              assert.deepEqual(completed.rows, [{ state: "SUCCEEDED", error_code: null }], diagnostics);
              assert.equal(drain.succeeded, 1);
            } finally {
              if (previousRecipientScope === undefined) delete process.env.WASALX_TEST_RECIPIENT_ALLOWLIST;
              else process.env.WASALX_TEST_RECIPIENT_ALLOWLIST = previousRecipientScope;
              provider.mock.restore();
              await repository.close();
            }
            const synced = await winner.request.get(connectionList);
            assert.equal(synced.status(), 200);
            const discovered = await synced.json();
            assert.deepEqual(
              discovered.map(({ name, external_group_id }) => [name, external_group_id]),
              providerGroups.map(({ Name, JID }) => [Name, JID]),
            );
            const groupIds = [...discovered.map(({ id }) => id), otherGroupId];
            for (const [query, ids] of [
              ["?limit=200", groupIds],
              ["?limit=1", [groupIds[0]]],
              [`?limit=1&after=${groupIds[0]}`, [groupIds[1]]],
              [`?limit=200&after=${groupIds[2]}`, []],
              [`?connection=${connections[1]}`, [groupIds[2]]],
              ["?q=does-not-exist", []],
            ]) {
              const list = await winner.request.get(`${portalOrigin}/api/groups${query}`);
              assert.equal(list.status(), 200, query);
              assert.deepEqual((await list.json()).map(({ id }) => id), ids, query);
            }
            for (const query of ["?limit=0", "?limit=201", "?after=invalid", "?connection=invalid"]) {
              assert.equal((await winner.request.get(`${portalOrigin}/api/groups${query}`)).status(), 400, query);
            }
          } finally {
            await withTenantTransaction(resources.admin, async (client) => {
              await client.query("DELETE FROM connections WHERE tenant_id=$1 AND id=ANY($2::uuid[])", [tenantId, connections]);
              await client.query("DELETE FROM waha_workers WHERE id=$1", [workerId]);
            });
          }
        } finally {
          callbacksReady.resolve();
          await Promise.all(contexts.map((candidate) => candidate.close()));
        }
      });

      await t.test(`${locale}: platform authentication errors link to platform sign-in`, async () => {
        const messages = getMessages(locale);
        const context = await resources.browser.newContext({ locale });
        try {
          await context.addCookies([{ name: "wasalx_locale", value: locale, url: portalOrigin }]);
          const page = await context.newPage();
          for (const width of [1280, 390]) {
            await page.setViewportSize({ width, height: 844 });
            for (const [reason, detail] of [
              ["invalid_state", "platform.auth.invalidState"],
              ["authentication_failed", "platform.auth.verificationFailed"],
            ]) {
              await page.goto(`${portalOrigin}/platform/auth/error?reason=${reason}`);
              const main = page.getByRole("main");
              await expect(main).toHaveAttribute("dir", localeMetadata[locale].direction);
              await expect(main.getByRole("heading", { name: messages["platform.auth.failed"] })).toBeVisible();
              await expect(main.getByText(messages[detail], { exact: true })).toBeVisible();
              await expect(main.getByRole("link", { name: messages["platform.auth.authenticateAgain"] }))
                .toHaveAttribute("href", "/platform/auth/login");
            }
          }
          const login = await context.request.get(`${portalOrigin}/platform/auth/login`, { maxRedirects: 0 });
          assert.equal(login.status(), 307);
          assert.equal(new URL(login.headers().location).origin, resources.identity.origin);
        } finally {
          await context.close();
        }
      });
    }

    await assertAuthErrorPagesStartNoSignIn(t, { resources, portalOrigin });

    // The operator sign-in checks the first tenant. Run it before later journeys seed more tenants.
    await assertSignedOperatorEmptyQueue(t, { resources, portalOrigin, signIn });
    await assertSignedOperatorBoundary(t, { resources, portalOrigin, signIn });
    await assertPlatformLoadingFollowsStoredTheme(t, { resources, portalOrigin, signIn });

    await assertSignedUsageCsv(t, resources, portalOrigin);
    await assertSignedTransitionPaging(t, resources, portalOrigin);

    await assertSignedInvitationBrowserJourneys(t, resources, portalOrigin);
    await assertSignedInvitationRevocation(t, resources, portalOrigin);
    for (const [locale, width] of [["en", 390], ["ar", 1440], ["ar", 390]]) {
      await assertSignedInvitationRevocation(t, resources, portalOrigin, { locale, width });
    }
    await assertSignedAuditDownloads(t, resources, portalOrigin);

    // Invitation cases observe every fetch while the simulated provider is installed.
    const native = await prepareNativeStepUp({ freePort, nativeTenantRuntime });
    try {
      await assertNativeStepUpJourneys(t, resources, native);
    } finally {
      await native.close();
    }
    process.stdout.write(`${JSON.stringify({ signedJwks: true, platformSessionRotated: true, platformReadAudited: true, highRiskMutation: "blocked", invitationMismatch: "blocked", invitationAccepted: true })}\n`);
    await assertSignedSupportJourneys(t, resources, portalOrigin);

    await assertSignedOwnerPrivacy(t, resources, portalOrigin, connectorWorkerUrl);
  });
});

// #1518: hold the first API read for the loading frame, then let React reveal
// the streamed shell while its external hydration scripts are still held.
async function assertSystemShellPaint(t, resources, origin, signedIn, surface) {
  const platform = surface === "platform";
  const url = origin + (platform ? "/platform" : "/app");
  const key = platform ? "wasalx-platform-theme" : "wasalx.theme";
  const cookie = platform ? "wasalx_platform_theme" : "wasalx_theme";
  const storageState = await signedIn.storageState();
  for (const locale of ["en", "ar"]) {
    const messages = getMessages(locale);
    for (const width of [1280, 390]) {
      await t.test(`${surface} ${locale} ${width}px: loading and shell follow the system before hydration`, async () => {
        const context = await resources.browser.newContext({
          storageState, locale, viewport: { width, height: 844 }, isMobile: width === 390, hasTouch: width === 390,
        });
        try {
          await context.addCookies([{ name: "wasalx_locale", value: locale, url: origin }]);
          const page = await context.newPage();
          const root = page.locator("html");
          const shell = page.locator(platform ? "div:has(> #platform-main):visible" : "[data-application-ready]:visible");
          const useLight = shell.getByRole("button", {
            name: messages[platform ? "platform.theme.useLightLabel" : "tenant.theme.switchLight"], exact: true,
          });
          const useDark = shell.getByRole("button", {
            name: messages[platform ? "platform.theme.useDarkLabel" : "tenant.theme.switchDark"], exact: true,
          });
          async function expectThemeAction(active, { resolved = true } = {}) {
            const dark = active === "dark";
            const action = dark ? useLight : useDark;
            await expect(action).toBeVisible();
            await expect(dark ? useDark : useLight).toHaveCount(0);
            if (platform) {
              await expect(action.getByText(messages[dark ? "platform.theme.light" : "platform.theme.dark"], { exact: true })).toBeVisible();
              await expect(action.getByText(messages[dark ? "platform.theme.dark" : "platform.theme.light"], { exact: true })).toBeHidden();
            } else {
              await expect(action.locator(dark ? ".marketing-icon-sun" : ".marketing-icon-moon")).toBeVisible();
              await expect(action.locator(dark ? ".marketing-icon-moon" : ".marketing-icon-sun")).toBeHidden();
              if (resolved) {
                await expect(action).toHaveAttribute("aria-label", messages[dark ? "tenant.theme.switchLight" : "tenant.theme.switchDark"]);
                await expect(action.locator("svg")).toHaveCount(1);
                await expect(action).toHaveText("");
              }
            }
          }
          for (const system of ["light", "dark"]) {
            const opposite = system === "light" ? "dark" : "light";
            const background = system === "light" ? "rgb(247, 247, 248)" : "rgb(9, 9, 11)";
            await page.emulateMedia({ colorScheme: system });
            const scripts = Promise.withResolvers();
            const hold = async (route) => { await scripts.promise; await route.continue(); };
            await page.route("**/*.js", hold);
            try {
              await resources.admin.query("BEGIN");
              try {
                // The invited agent reads connections on every dashboard load, even without settings access.
                await resources.admin.query(platform
                  ? "LOCK TABLE public.metering_capture_state IN ACCESS EXCLUSIVE MODE"
                  : "LOCK TABLE public.connections IN ACCESS EXCLUSIVE MODE");
                await page.goto(url, { waitUntil: "commit" });
                const loading = page.getByRole("main", {
                  name: messages[platform ? "platform.loading" : "tenant.loading.workspace"], exact: true,
                });
                await expect(loading).toBeVisible();
                await expect(loading).toHaveAttribute("aria-busy", "true");
                await expect(loading).toHaveAttribute("dir", localeMetadata[locale].direction);
                await expect(loading).toHaveCSS("background-color", background);
                await expect(root).toHaveCSS("color-scheme", system);
              } finally {
                await resources.admin.query("ROLLBACK");
              }
              await expect(shell).toHaveClass(/\btheme-system\b/u);
              await expect(shell).toHaveCSS("background-color", background);
              await expect(root).toHaveCSS("background-color", background);
              await expect(root).toHaveAttribute("lang", locale);
              // Workspace validation keeps the signed tenant toolbar inert until hydration.
              // Probe just its server-rendered button under the same theme, leaving the guard intact.
              let probe;
              if (!platform) {
                const button = shell.locator('.app-shell[inert][aria-hidden="true"] .theme-control');
                await expect(button).toHaveCount(1);
                await expect(button).toBeHidden();
                await expect(shell.locator(".shell-validation-mask")).toBeVisible();
                await expect(button).not.toHaveAttribute("aria-label");
                await expect(button.locator(`.on-${system}`)).toHaveCSS("display", "inline-flex");
                await expect(button.locator(`.on-${opposite}`)).toHaveCSS("display", "none");
                probe = await button.evaluateHandle((control) =>
                  control.closest("[data-application-ready]").appendChild(control.cloneNode(true)));
              }
              try {
                await expectThemeAction(system, { resolved: false });
              } finally {
                await probe?.evaluate((control) => control.remove());
              }
            } finally {
              scripts.resolve();
              await page.unroute("**/*.js", hold);
            }
            await expect(shell).toHaveClass(new RegExp(`\\btheme-${system}\\b`, "u"));
            await expect(root).toHaveCSS("color-scheme", system);
            await expectThemeAction(system);
            await (system === "dark" ? useLight : useDark).focus();
            await page.emulateMedia({ colorScheme: opposite });
            await expect(root).toHaveCSS("color-scheme", opposite);
            await expectThemeAction(opposite);
            await expect(opposite === "dark" ? useLight : useDark).toBeFocused();
            assert.equal(await page.evaluate((name) => localStorage.getItem(name), key), null);
            assert.equal((await context.cookies(origin)).some(({ name }) => name === cookie), false);
          }
          // The system is now light. An explicit dark choice must survive both media changes and a fresh request.
          await useDark.focus();
          await useDark.click();
          await expect(root).toHaveCSS("color-scheme", "dark");
          await expect(useLight).toBeFocused();
          await page.emulateMedia({ colorScheme: "dark" });
          await page.emulateMedia({ colorScheme: "light" });
          await expect(root).toHaveCSS("color-scheme", "dark");
          await expectThemeAction("dark");
          assert.equal(await page.evaluate((name) => localStorage.getItem(name), key), "dark");
          assert.equal((await context.cookies(origin)).find(({ name }) => name === cookie)?.value, "dark");
          // Cookie-only users must keep the same choice when local storage is unavailable.
          await page.evaluate((name) => localStorage.removeItem(name), key);
          await page.reload();
          await expect(shell).toHaveCSS("color-scheme", "dark");
          await expect(root).toHaveCSS("color-scheme", "dark");
          await expectThemeAction("dark");
        } finally {
          await context.close();
        }
      });
    }
  }
}

async function assertSignedInvitationRevocation(t, resources, origin, viewport) {
  const { locale, width } = viewport ?? { locale: "en", width: 1440 };
  const subject = viewport ? "revocation-invitee-" + locale + "-" + width : "revocation-invitee";
  const email = viewport ? subject + "@invitation.test" : "revocation@invitation.test";
  const ownerContext = await resources.browser.newContext();
  try {
    resources.identity.profile = "inviter";
    const login = await ownerContext.request.get(`${origin}/auth/login?tenant_id=${tenantId}&return_to=/app`);
    assert.equal(login.status(), 200);
    const { value: owner } = await storedSession(ownerContext, resources.redis, origin, "wasalx_session", "wasalx:portal:session:");
    assert.equal(owner.tenantId, tenantId);
    assert.equal(owner.role, "tenant_owner");

    resources.identity.profile = subject;
    for (const [name, revokeFirst] of [
      ["a signed invitation revoked before redemption creates no identity or membership", true],
      ["signed acceptance racing revocation commits exactly one outcome", false],
    ]) {
      await t.test(viewport ? name + " (" + locale + " " + width + "px)" : name, async () => {
        const token = randomBytes(32).toString("base64url");
        const digest = sha256(token);
        const { rows: [invitation] } = await withTenantTransaction(resources.admin, (client) => client.query(`
          INSERT INTO tenant_invitations
            (tenant_id,email,role,token_hash,expires_at,invited_by,create_idempotency_key,create_request_sha256)
          VALUES ($1,$5,'agent',$2,now()+interval '1 day',$3,$4,$2)
          RETURNING id,version
        `, [tenantId, digest, owner.userId, randomUUID(), email]));
        const revoke = () => ownerContext.request.post(`${origin}/api/team/invitations/${invitation.id}/revoke`, {
          headers: { origin, "content-type": "application/json", "x-wasalx-csrf": owner.csrfToken },
          data: { expectedVersion: Number(invitation.version) },
        });
        const inviteeContext = await resources.browser.newContext({ locale, viewport: { width, height: 900 } });
        const releaseCallback = Promise.withResolvers();
        try {
          const page = await inviteeContext.newPage();
          await inviteeContext.addCookies([{ name: "wasalx_locale", value: locale, url: origin }]);
          const inviteUrl = `${origin}/invitations/accept#token=${token}`;
          const result = () => page.waitForURL((url) => url.pathname === "/app" || url.pathname === "/invitations/result");
          let revocation;
          if (revokeFirst) {
            revocation = await revoke();
            assert.equal(revocation.status(), 200);
            await page.goto(inviteUrl);
            await result();
          } else {
            const callbackPath = "**/invitations/callback?*";
            await page.route(callbackPath, async (route) => {
              await releaseCallback.promise;
              await route.continue();
            });
            await Promise.all([page.waitForRequest(callbackPath), page.goto(inviteUrl)]);
            const revoking = revoke();
            releaseCallback.resolve();
            [revocation] = await Promise.all([revoking, result()]);
          }

          const accepted = new URL(page.url()).pathname === "/app";
          assert.equal(revocation.status(), accepted ? 409 : 200);
          if (accepted) {
            assert.equal(revokeFirst, false);
            const { value: session } = await storedSession(inviteeContext, resources.redis, origin, "wasalx_session", "wasalx:portal:session:");
            if (viewport) assert.equal(session.subject, subject);
            else assert.equal(session.subject, "revocation-invitee");
            assert.equal(session.tenantId, tenantId);
            assert.equal(session.role, "agent");
          } else {
            await page.waitForURL("**/invitations/result?state=expired_or_used");
            if (locale === "ar") await expect(page.getByRole("heading", { name: getMessages("ar")["invitation.result.expired.title"] })).toBeVisible();
            else await expect(page.getByRole("heading", { name: getMessages("en")["invitation.result.expired.title"] })).toBeVisible();
            assert.equal((await inviteeContext.cookies(origin)).some(({ name }) => name === "wasalx_session"), false);
          }

          const { rows } = await resources.admin.query(`
            SELECT state,version::integer,
              (SELECT count(*)::integer FROM users WHERE oidc_subject=$3) AS users,
              (SELECT count(*)::integer FROM tenant_memberships m JOIN users u ON u.id=m.user_id
               WHERE m.tenant_id=i.tenant_id AND u.oidc_subject=$3) AS memberships,
              ARRAY(SELECT action FROM audit_events WHERE tenant_id=i.tenant_id AND target_id=i.id::text
                    AND action IN ('team.invitation_accepted','team.invitation_revoked') ORDER BY action) AS outcomes
            FROM tenant_invitations i WHERE i.tenant_id=$1 AND i.id=$2
          `, [tenantId, invitation.id, subject]);
          assert.deepEqual(rows, [{
            state: accepted ? "ACCEPTED" : "REVOKED",
            version: Number(invitation.version) + 1,
            users: accepted ? 1 : 0,
            memberships: accepted ? 1 : 0,
            outcomes: [accepted ? "team.invitation_accepted" : "team.invitation_revoked"],
          }]);
        } finally {
          releaseCallback.resolve();
          await inviteeContext.close();
        }
      });
    }
  } finally {
    await ownerContext.close();
  }
}

async function signOutDuringRefresh(resources, portalOrigin, context, page, sessionId, signOutLabel) {
  const timeout = 10_000;
  const { authorizations, logouts } = resources.identity;
  const authorizationCount = authorizations.length;
  const logoutCount = logouts.length;
  const previousIdentitySession = authorizations.at(-1)?.sessionId;
  assert.ok(previousIdentitySession, "Sign-out requires an existing identity session");
  const sessionPrefix = "wasalx:platform-portal:session:";
  const waitForStep = async (label, pending) => {
    let timer;
    try {
      return await Promise.race([
        pending,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Platform sign-out timed out waiting for ${label}`)), timeout);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  const overviewUrl = `${portalOrigin}/api/platform-console/operations/overview`;
  const isLogoutRedirect = (url) =>
    url.origin === resources.identity.origin && url.pathname === "/protocol/openid-connect/logout";
  const isPlatformReturn = (url) =>
    url.origin === portalOrigin && url.pathname === "/platform" && !url.hash;
  const redactQuery = (href) => {
    const url = new URL(href);
    if (url.search) url.search = "?redacted";
    return url.href;
  };
  const refreshEntered = Promise.withResolvers();
  const refreshSettled = Promise.withResolvers();
  const releaseRefresh = Promise.withResolvers();
  const navigationEntered = Promise.withResolvers();
  const releaseNavigation = Promise.withResolvers();
  const postLogoutRequests = [];
  const mainFrameDocuments = new Map();
  const navigationsAfterCommit = [];
  let loggedOut = false;
  let platformCommitted = false;
  let logoutRedirectRequest;
  let logoutRedirectContinued = false;
  let logoutRedirectStatus;
  let logoutRouteRemovalStarted = false;
  let refresh;
  const settleRefresh = (request) => {
    if (request === refresh) refreshSettled.resolve(request.failure());
  };
  const trackRequest = (request) => {
    const { origin, pathname } = new URL(request.url());
    if (loggedOut && origin === portalOrigin && pathname.startsWith("/api/platform-console/")) {
      postLogoutRequests.push(pathname);
    }
    if (!request.isNavigationRequest()) return;
    try {
      if (request.frame() !== page.mainFrame()) return;
    } catch {
      // Playwright can report a navigation before its frame is available.
      return;
    }
    mainFrameDocuments.set(request, {
      url: `${origin}${pathname}`,
      afterLogoutRedirect: logoutRedirectStatus === 302 || request.redirectedFrom() === logoutRedirectRequest,
      status: null,
    });
  };
  const trackResponse = (response) => {
    if (response.request() === logoutRedirectRequest) logoutRedirectStatus = response.status();
    const navigation = mainFrameDocuments.get(response.request());
    if (navigation) navigation.status = response.status();
  };
  const trackNavigation = (frame) => {
    if (frame !== page.mainFrame()) return;
    if (platformCommitted) navigationsAfterCommit.push(redactQuery(frame.url()));
    else if (logoutRedirectRequest && isPlatformReturn(new URL(frame.url()))) platformCommitted = true;
  };
  const holdLogoutRedirect = async (route) => {
    if (logoutRedirectRequest || !route.request().isNavigationRequest()) return route.fallback();
    logoutRedirectRequest = route.request();
    navigationEntered.resolve();
    await releaseNavigation.promise;
    await waitForStep("the logout redirect to continue", route.continue());
    logoutRedirectContinued = true;
  };
  const removeLogoutRoute = () => {
    logoutRouteRemovalStarted = true;
    return waitForStep("the logout redirect route to be removed", page.unroute(isLogoutRedirect, holdLogoutRedirect));
  };
  page.on("request", trackRequest);
  page.on("response", trackResponse);
  page.on("framenavigated", trackNavigation);
  page.on("requestfailed", settleRefresh);
  page.on("requestfinished", settleRefresh);
  try {
    // Keep Playwright from disabling interception while Chromium follows the logout redirect.
    await waitForStep("the logout redirect route to be registered", page.route(isLogoutRedirect, holdLogoutRedirect));
    await waitForStep("the overview route to be registered", page.route(overviewUrl, async (route) => {
      refresh = route.request();
      const upstream = await route.fetch({ timeout });
      refreshEntered.resolve(upstream.status());
      await releaseRefresh.promise;
      await waitForStep("the overview route to fulfill", route.fulfill({ response: upstream })).catch((error) => {
        if (!/closed|cancelled|invalid interception/iu.test(String(error))) throw error;
      });
    }, { times: 1 }));

    const tenantNavigation = platformTenantNavigation(page);
    await waitForStep("the tenants hash to change", page.evaluate(() => { window.location.hash = "tenants"; }));
    await expect(tenantNavigation).toHaveAttribute("aria-current", "page");
    await waitForStep("the first focus event", page.evaluate(() => window.dispatchEvent(new Event("focus"))));
    assert.equal(await waitForStep("the held overview response", refreshEntered.promise), 200);
    await waitForStep("the follow-up focus event", page.evaluate(() => window.dispatchEvent(new Event("focus"))));
    const [logoutResponse] = await Promise.all([
      page.waitForResponse((response) => {
        if (response.url() !== `${portalOrigin}/platform/auth/logout` || response.request().method() !== "POST") return false;
        loggedOut = response.ok();
        return true;
      }, { timeout }),
      page.getByRole("button", { name: signOutLabel }).click({ noWaitAfter: true, timeout }),
    ]);
    assert.equal(logoutResponse.status(), 200);
    await waitForStep("the held logout redirect", navigationEntered.promise);
    assert.equal(await waitForStep("the revoked Redis session", resources.redis.exists(sessionPrefix + sessionId)), 0);
    const staleSession = await context.request.get(overviewUrl, {
      headers: { cookie: `wasalx_platform_session=${sessionId}` },
      timeout,
    });
    assert.equal(staleSession.status(), 401);

    releaseRefresh.resolve();
    const refreshFailure = await waitForStep("the held overview request to settle", refreshSettled.promise);
    assert.equal(refreshFailure?.errorText, "net::ERR_ABORTED", "Sign-out should abort the held refresh");
    // The old document is already on /platform#tenants.
    const returnToPlatform = page.waitForURL(isPlatformReturn, { waitUntil: "commit", timeout });
    releaseNavigation.resolve();
    try {
      await returnToPlatform;
      assert.deepEqual(postLogoutRequests, [], "Platform requests started after logout");
      await removeLogoutRoute();
      // The fixture signs in again after logout, so verify logout from the session records.
      assert.equal(logouts.length, logoutCount + 1, "Sign-out should reach the identity provider once");
      const logout = logouts[logoutCount];
      assert.equal(logout.url.searchParams.get("client_id"), "wasalx-platform-portal");
      assert.equal(logout.url.searchParams.get("post_logout_redirect_uri"), `${portalOrigin}/platform`);
      assert.equal(logout.sessionId, previousIdentitySession);
      assert.equal(authorizations.length, authorizationCount + 1, "The return should start one fresh authorization");
      const authorization = authorizations[authorizationCount];
      assert.equal(authorization.hadSession, false);
      assert.notEqual(authorization.sessionId, previousIdentitySession);
      const replacement = await waitForStep(
        "the replacement platform session",
        storedSession(context, resources.redis, portalOrigin, "wasalx_platform_session", sessionPrefix),
      );
      assert.notEqual(replacement.id, sessionId);
      assert.equal(await waitForStep("the old Redis session to stay revoked", resources.redis.exists(sessionPrefix + sessionId)), 0);
    } catch (error) {
      if (!platformCommitted && error.name !== "TimeoutError") throw error;
      const documentSnapshot = platformCommitted
        ? await waitForStep(
          "the returned document snapshot",
          page.locator("h1:visible").evaluateAll((headings) => ({
            lang: document.documentElement.getAttribute("lang"),
            visibleH1: headings.map((heading) => heading.innerText),
          })),
        ).catch(() => null)
        : null;
      const documents = Array.from(mainFrameDocuments, ([request, document]) => ({
        ...document,
        failure: request.failure()?.errorText.replace(/\?\S*/gu, "?redacted") ?? null,
      }));
      const platformDocumentSent = documents.some(
        (document) => document.afterLogoutRedirect && document.url === `${portalOrigin}/platform`,
      );
      const failure = platformCommitted
        ? "Platform sign-out checks failed after /platform committed."
        : "Platform sign-out timed out waiting for /platform.";
      throw new Error(
        `${failure} Main-frame URL: ${redactQuery(page.mainFrame().url())}, ` +
          `logout redirect continued: ${logoutRedirectContinued}, HTTP status: ${logoutRedirectStatus ?? "not observed"}. ` +
          `/platform document sent after 302: ${platformDocumentSent}. Main-frame requests: ${JSON.stringify(documents)}. ` +
          `Platform API requests after logout: ${JSON.stringify(postLogoutRequests)}. ` +
          `Main-frame navigations after /platform committed: ${JSON.stringify(navigationsAfterCommit)}. ` +
          `Returned document (html[lang], visible h1 texts): ${JSON.stringify(documentSnapshot)}`,
        { cause: platformCommitted ? error : undefined },
      );
    }
  } finally {
    // Unblock the intercepted requests even when a step fails.
    releaseRefresh.resolve();
    releaseNavigation.resolve();
    page.off("request", trackRequest);
    page.off("response", trackResponse);
    page.off("framenavigated", trackNavigation);
    page.off("requestfailed", settleRefresh);
    page.off("requestfinished", settleRefresh);
    if (!logoutRouteRemovalStarted) await removeLogoutRoute();
  }
}

async function assertBasicAxe(page) {
  const result = await (await axeOnReady(page)).analyze();
  const failingNodes = result.violations
    .filter(({ impact }) => impact === "critical" || impact === "serious")
    .flatMap(({ id: rule, nodes }) => nodes.map(({ target, any, all, none, failureSummary }) => ({
      rule,
      target,
      failureSummary,
      checks: [...any, ...all, ...none].map(({ id, data }) => ({ id, data })),
    })));
  assert.deepEqual(failingNodes, [], JSON.stringify(failingNodes, null, 2));
}
