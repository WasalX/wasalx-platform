import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { getMessages } from "../../lib/i18n/messages/index.ts";
import { createTranslator } from "../../lib/i18n/translate.ts";

const sessionPrefix = "wasalx:portal:session:";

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

  try {
    for (const role of ["tenant_owner", "supervisor", "auditor"]) {
      for (const member of memberships) await setRole(member, role);
      for (const locale of ["en", "ar"]) {
        const copy = createTranslator(getMessages(locale));
        for (const width of [1440, 390]) {
          const sessionTest = (name, run) =>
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
                const connections = "/app?view=connections";
                await waitForApplication(page, () =>
                  page.goto(
                    origin +
                      "/auth/login?tenant_id=" +
                      tenantA +
                      "&return_to=" +
                      encodeURIComponent(connections),
                  ),
                );
                await expect(page.locator("html")).toHaveAttribute(
                  "dir",
                  locale === "ar" ? "rtl" : "ltr",
                );
                const initial = await portalSession(context, redis, origin);
                assert.equal(initial.value.role, role);
                assert.equal(initial.value.tenantId, tenantA);
                const before = await durableMemberships();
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
                });
              } finally {
                await context.close();
              }
            });

          if (role !== "auditor") {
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
              async ({ page, context, before, audit, openMobileMenu }) => {
                const active = await portalSession(context, redis, origin);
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

          if (role === "tenant_owner" && locale === "ar") {
            await sessionTest(
              "Arabic " +
                width +
                "px: owner recovers from an invalidated Redis session",
              async ({ page, context, before, audit }) => {
                const target = page.getByRole("button", {
                  name: copy("tenant.connections.viewNamed", {
                    name: "ALPHA-ONLY-CONNECTION",
                  }),
                  exact: true,
                });
                await expect(target).toBeVisible();
                const active = await portalSession(context, redis, origin);
                assert.equal(active.value.tenantId, tenantA);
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
