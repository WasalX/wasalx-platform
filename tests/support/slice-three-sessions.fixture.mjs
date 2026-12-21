import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { getMessages } from "../../lib/i18n/messages/index.ts";
import { createTranslator } from "../../lib/i18n/translate.ts";
import { waitForTenantView } from "../e2e/tenant-view-ready.ts";

const sessionPrefix = "wasalx:portal:session:";
const supportPath = "/api/support-access";
const supportReason = "Synthetic read-only support history";

export async function assertSignedSessionJourneys(
  t,
  { admin, browser, identity, redis },
  origin,
  tenantA,
  tenantB,
  portalSession,
  waitForApplication,
) {
  const subject = "subject-two-workspaces";
  const { rows: memberships } = await admin.query(
    "SELECT m.tenant_id, m.user_id, m.role FROM tenant_memberships m JOIN users u ON u.id=m.user_id WHERE u.oidc_subject=$1 ORDER BY m.tenant_id",
    [subject],
  );
  assert.equal(memberships.length, 2);
  const inTenant = async (tenant, run) => {
    await admin.query("BEGIN");
    try {
      await admin.query("SELECT set_config('app.tenant_id', $1, true)", [
        tenant,
      ]);
      await run();
      await admin.query("COMMIT");
    } catch (error) {
      await admin.query("ROLLBACK");
      throw error;
    }
  };

  // Keep an active owner in Alpha while the same subject signs in as a non-owner.
  let backup;
  let supportId;
  await inTenant(tenantA, async () => {
    const {
      rows: [identity],
    } = await admin.query(
      "INSERT INTO users (oidc_subject,email,display_name) VALUES ('session-backup-owner','session-backup@example.test','Synthetic Backup Owner') RETURNING id",
    );
    backup = identity.id;
    await admin.query(
      "INSERT INTO tenant_memberships (tenant_id,user_id,role) VALUES ($1,$2,'tenant_owner')",
      [tenantA, backup],
    );
    const {
      rows: [{ request }],
    } = await admin.query(
      "SELECT app.operator_request_support_access($1, 'session-support-history', repeat('0', 64), 'session-support-operator', 'session-support@example.test', 'Synthetic Support Operator', $2, 600, 'session-support-history') AS request",
      [tenantA, supportReason],
    );
    supportId = request.id;
  });

  const setRole = (member, role) =>
    inTenant(member.tenant_id, async () => {
      const result = await admin.query(
        "UPDATE tenant_memberships SET role=$1 WHERE tenant_id=$2 AND user_id=$3",
        [role, member.tenant_id, member.user_id],
      );
      assert.equal(result.rowCount, 1);
    });

  const durableMemberships = async () =>
    (
      await admin.query(
        "SELECT m.tenant_id, m.role, m.state, m.version::int FROM tenant_memberships m JOIN users u ON u.id=m.user_id WHERE u.oidc_subject=$1 ORDER BY m.tenant_id",
        [subject],
      )
    ).rows;
  const tenantAudit = async () =>
    (
      await admin.query(
        "SELECT id FROM audit_events WHERE tenant_id IN ($1,$2) ORDER BY id",
        [tenantA, tenantB],
      )
    ).rows;
  const tenantTeam = async () =>
    (
      await admin.query(
        "SELECT id, user_id, role, state, version::int FROM tenant_memberships WHERE tenant_id=$1 ORDER BY id",
        [tenantA],
      )
    ).rows;
  const supportRequest = async () =>
    (
      await admin.query(
        "SELECT id, reason, scope, state, version::int FROM platform_support_access_requests WHERE tenant_id=$1 AND id=$2",
        [tenantA, supportId],
      )
    ).rows;
  const supportAudit = async () =>
    (
      await admin.query(
        "SELECT actor_type, actor_id, action, new_value->>'state' AS state FROM audit_events WHERE tenant_id=$1 AND target_type='platform_support_access' AND target_id=$2 ORDER BY id",
        [tenantA, supportId],
      )
    ).rows;

  try {
    assert.deepEqual(await supportAudit(), [
      {
        actor_type: "PLATFORM_OPERATOR",
        actor_id: "session-support-operator",
        action: "support_access.requested",
        state: "PENDING",
      },
    ]);
    for (const role of [
      "tenant_owner",
      "tenant_admin",
      "supervisor",
      "agent",
      "auditor",
    ]) {
      for (const member of memberships) await setRole(member, role);
      for (const locale of ["en", "ar"]) {
        const copy = createTranslator(getMessages(locale));
        for (const width of [1440, 390]) {
          const sessionTest = (name, run, { openConnections = true } = {}) =>
            t.test(name, async () => {
              const context = await browser.newContext({
                locale,
                viewport: { width, height: 900 },
              });
              try {
                await context.addCookies([
                  { name: "wasalx_locale", value: locale, url: origin },
                ]);
                const page = await context.newPage();
                const openView = async (path) => {
                  await waitForApplication(page, () =>
                    page.goto(origin + path),
                  );
                  await expect(page.locator("html")).toHaveAttribute(
                    "dir",
                    locale === "ar" ? "rtl" : "ltr",
                  );
                };
                const login =
                  "/auth/login?tenant_id=" + tenantA + "&return_to=";
                if (openConnections) {
                  await openView(
                    login + encodeURIComponent("/app?view=connections"),
                  );
                } else {
                  // Sign in before the direct view request and its state snapshot.
                  const signedIn = await context.request.get(
                    origin + login + "/app",
                  );
                  assert.equal(signedIn.status(), 200);
                  assert.equal(signedIn.url(), origin + "/app");
                }
                const initial = await portalSession(context, redis, origin);
                assert.equal(initial.value.role, role);
                assert.equal(initial.value.tenantId, tenantA);
                assert.equal(initial.value.subject, subject);
                const before = openConnections
                  ? await durableMemberships()
                  : undefined;
                const audit = await tenantAudit();
                const openMobileMenu = async () => {
                  if (width === 390)
                    await page
                      .getByRole("button", {
                        name: copy("tenant.sidebar.openNavigation"),
                        exact: true,
                      })
                      .click();
                };
                await run({
                  page,
                  context,
                  initial,
                  before,
                  audit,
                  openMobileMenu,
                  openView,
                });
              } finally {
                await context.close();
              }
            });

          if (role === "tenant_owner" || role === "supervisor") {
            await sessionTest(
              locale +
                " " +
                width +
                "px: " +
                role +
                " switches to the other saved workspace",
              async ({
                page,
                context,
                initial,
                before,
                audit,
                openMobileMenu,
              }) => {
                const authorizations = identity.authorizations.length;
                await openMobileMenu();
                const workspace = page.getByRole("group", {
                  name: copy("tenant.workspace.currentIsolated"),
                });
                await expect(
                  workspace
                    .locator(".workspace-identity")
                    .getByText("Tenant Alpha", { exact: true }),
                ).toBeVisible();
                await workspace
                  .getByLabel(copy("tenant.workspace.switch"), {
                    exact: true,
                  })
                  .click();
                await workspace
                  .getByRole("button", { name: "Tenant Beta", exact: true })
                  .click();
                await expect(
                  page.getByRole("button", {
                    name: copy("tenant.connections.viewNamed", {
                      name: "BETA-ONLY-CONNECTION",
                    }),
                    exact: true,
                  }),
                ).toBeVisible();
                await expect(
                  page.getByRole("button", {
                    name: copy("tenant.connections.viewNamed", {
                      name: "ALPHA-ONLY-CONNECTION",
                    }),
                    exact: true,
                  }),
                ).toHaveCount(0);
                const switched = await portalSession(context, redis, origin);
                assert.equal(switched.value.subject, subject);
                assert.equal(switched.value.tenantId, tenantB);
                assert.equal(switched.value.role, role);
                assert.notEqual(switched.id, initial.id);
                assert.equal(await redis.exists(sessionPrefix + initial.id), 0);
                assert.equal(
                  identity.authorizations.length,
                  authorizations + 1,
                );
                assert.equal(identity.authorizations.at(-1).hadSession, true);
                assert.deepEqual(await durableMemberships(), before);
                assert.deepEqual(await tenantAudit(), audit);
              },
            );
          }

          if (
            role === "auditor" ||
            (role === "tenant_owner" && locale === "ar")
          ) {
            await sessionTest(
              locale +
                " " +
                width +
                "px: " +
                role +
                " sign-out revokes the stored session",
              async ({
                page,
                context,
                initial: active,
                before,
                audit,
                openMobileMenu,
              }) => {
                const previousProviderSession =
                  identity.authorizations.at(-1).sessionId;
                const logouts = identity.logouts.length;
                await openMobileMenu();
                const callback = page.waitForResponse(
                  (response) =>
                    new URL(response.url()).pathname === "/auth/callback",
                );
                const logout = page.waitForResponse(
                  (response) =>
                    new URL(response.url()).pathname === "/auth/logout" &&
                    response.request().method() === "POST",
                );
                await page
                  .getByRole("button", {
                    name: copy("tenant.profile.signOut"),
                    exact: true,
                  })
                  .click();
                assert.equal((await logout).status(), 200);
                assert.equal((await callback).status(), 307);
                await page.waitForURL(origin + "/app");
                await expect(
                  page.locator('[data-application-ready="true"]'),
                ).toBeVisible();
                const replacement = await portalSession(context, redis, origin);
                assert.notEqual(replacement.id, active.id);
                assert.equal(replacement.value.subject, subject);
                assert.equal(await redis.exists(sessionPrefix + active.id), 0);
                assert.equal(identity.logouts.length, logouts + 1);
                assert.equal(
                  identity.logouts.at(-1).sessionId,
                  previousProviderSession,
                );
                assert.equal(
                  identity.sessions.has(previousProviderSession),
                  false,
                );
                assert.equal(identity.authorizations.at(-1).hadSession, false);
                assert.deepEqual(await durableMemberships(), before);
                assert.deepEqual(await tenantAudit(), audit);
              },
            );
          }

          if (role === "supervisor" || role === "agent") {
            await sessionTest(
              `${locale} ${width}px: ${role} is denied restricted workspace reads without durable changes`,
              async ({ page, context, initial, audit, openView }) => {
                const teamBefore = await tenantTeam();
                const supportBefore = await supportRequest();
                const restrictedViews =
                  role === "agent" ? ["team", "support"] : ["support"];
                for (const view of restrictedViews) {
                  const endpoint = view === "team" ? "/api/team" : supportPath;
                  const requests = [];
                  const observe = (request) => {
                    if (new URL(request.url()).pathname.startsWith(endpoint))
                      requests.push(request.method());
                  };
                  page.on("request", observe);
                  try {
                    await openView("/app?view=" + view);
                    await expect(page).toHaveURL(origin + "/app");
                    const overview = await waitForTenantView(page, "overview");
                    await expect(
                      overview.getByRole("heading", {
                        name: copy("tenant.title.overview"),
                        level: 1,
                      }),
                    ).toBeVisible();
                    const denied = await context.request.get(origin + endpoint);
                    assert.equal(denied.status(), 403);
                    assert.deepEqual(await denied.json(), {
                      error: `Role ${role} lacks ${view}:read`,
                    });
                    assert.deepEqual(requests, []);
                  } finally {
                    page.off("request", observe);
                  }
                }
                const session = await portalSession(context, redis, origin);
                assert.equal(session.id, initial.id);
                assert.deepEqual(await tenantTeam(), teamBefore);
                assert.deepEqual(await supportRequest(), supportBefore);
                assert.deepEqual(await tenantAudit(), audit);
              },
              { openConnections: false },
            );
          }

          if (role === "auditor") {
            await sessionTest(
              `${locale} ${width}px: auditor reads saved support history without changing the request or audit`,
              async ({ page, context, initial, audit, openView }) => {
                const saved = {
                  id: supportId,
                  reason: supportReason,
                  scope: "OPERATIONAL_METADATA",
                  state: "PENDING",
                  version: 1,
                };
                assert.deepEqual(await supportRequest(), [saved]);
                await openView("/app?view=support");
                const row = page
                  .getByRole("row")
                  .filter({ hasText: supportReason });
                await row
                  .getByRole("button", {
                    name: copy("tenant.support.actions.review"),
                  })
                  .click();
                const dialog = page.getByRole("dialog");
                await expect(
                  dialog.getByText(copy("tenant.support.drawer.readOnly"), {
                    exact: true,
                  }),
                ).toBeVisible();
                await expect(
                  dialog.getByText(supportReason, { exact: true }),
                ).toBeVisible();
                for (const action of ["approve", "deny", "revoke"]) {
                  await expect(
                    dialog.getByRole("button", {
                      name: copy(`tenant.support.actions.${action}Ellipsis`),
                    }),
                  ).toHaveCount(0);
                  const denied = await context.request.post(
                    origin + supportPath + "/" + supportId + "/" + action,
                    {
                      headers: {
                        origin,
                        "x-wasalx-csrf": initial.value.csrfToken,
                      },
                      data: {
                        expectedVersion: saved.version,
                        reason: "Synthetic denied decision",
                        durationSeconds: 600,
                      },
                    },
                  );
                  assert.equal(denied.status(), 403);
                  assert.deepEqual(await denied.json(), {
                    error: "Role auditor lacks support:approve",
                  });
                }
                const session = await portalSession(context, redis, origin);
                assert.equal(session.id, initial.id);
                assert.deepEqual(await supportRequest(), [saved]);
                assert.deepEqual(await tenantAudit(), audit);
              },
              { openConnections: false },
            );
          }

          if (role !== "tenant_owner" || locale === "ar") {
            await sessionTest(
              role === "tenant_owner"
                ? `Arabic ${width}px: owner recovers from an invalidated Redis session`
                : `${locale} ${width}px: ${role} recovers from an invalidated Redis session`,
              async ({ page, context, initial: active, before, audit }) => {
                const target = page.getByRole("button", {
                  name: copy("tenant.connections.viewNamed", {
                    name: "ALPHA-ONLY-CONNECTION",
                  }),
                  exact: true,
                });
                await expect(target).toBeVisible();
                const detailUrl =
                  origin +
                  "/api/connections/11000000-0000-4000-8000-000000000001";
                let revoked;
                // Let the detail request own the expiry before a shell recheck can consume it.
                await page.route(
                  detailUrl,
                  async (route) => {
                    revoked = await redis.del(sessionPrefix + active.id);
                    await route.continue();
                  },
                  { times: 1 },
                );
                const [failed] = await Promise.all([
                  page.waitForResponse(detailUrl),
                  target.click(),
                ]);
                assert.equal(revoked, 1);
                assert.equal(failed.status(), 401);
                await expect(
                  page.getByRole("heading", {
                    name: copy("tenant.session.expiredTitle"),
                  }),
                ).toBeFocused();
                const signIn = page.getByRole("link", {
                  name: copy("tenant.session.signIn"),
                });
                await expect(signIn).toHaveAttribute(
                  "href",
                  /\/auth\/login\?return_to=/u,
                );
                await expect(target).toHaveCount(0);
                assert.equal(await redis.exists(sessionPrefix + active.id), 0);
                await signIn.click();
                await expect(target).toBeVisible();
                const restored = await portalSession(context, redis, origin);
                assert.notEqual(restored.id, active.id);
                assert.equal(restored.value.subject, active.value.subject);
                assert.equal(restored.value.tenantId, tenantA);
                assert.equal(restored.value.role, role);
                assert.deepEqual(await durableMemberships(), before);
                assert.deepEqual(await tenantAudit(), audit);
              },
            );
          }
        }
      }
    }
  } finally {
    for (const member of memberships) await setRole(member, member.role);
    await inTenant(tenantA, async () => {
      await admin.query(
        "DELETE FROM tenant_memberships WHERE tenant_id=$1 AND user_id=$2",
        [tenantA, backup],
      );
      await admin.query("DELETE FROM users WHERE id=$1", [backup]);
    });
  }
}
