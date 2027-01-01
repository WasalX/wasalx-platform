import { openPlatformPlace } from "./platform-console.mjs";
import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { getMessages } from "../../lib/i18n/messages/index.ts";
import { createTranslator } from "../../lib/i18n/translate.ts";
import {
  storedSession,
  tenantId,
  tenantName,
  withTenantTransaction,
} from "./signed-platform-fixture.mjs";

const platformApi = "/api/platform-console/support-access";
const tenantApi = "/api/support-access";

export async function assertSignedSupportJourneys(
  t,
  { admin, browser, identity, redis },
  origin,
) {
  const assertSaved = async ({
    id,
    state,
    version,
    action,
    actor,
    reason,
    decisionReason,
  }) => {
    const { rows } = await admin.query(
      "SELECT state, version::int, reason, decision_reason FROM platform_support_access_requests WHERE tenant_id=$1 AND id=$2",
      [tenantId, id],
    );
    assert.deepEqual(rows, [
      { state, version, reason, decision_reason: decisionReason ?? null },
    ]);
    const events = await admin.query(
      "SELECT actor_id, new_value->>'state' AS state FROM audit_events WHERE tenant_id=$1 AND target_type='platform_support_access' AND target_id=$2 AND action=$3",
      [tenantId, id, "support_access." + action],
    );
    assert.deepEqual(events.rows, [{ actor_id: actor, state }]);
  };

  for (const locale of ["en", "ar"]) {
    const copy = createTranslator(getMessages(locale));
    for (const width of [1440, 390]) {
      const label = locale + " " + width + "px";
      const viewport = { width, height: 900 };

      await t.test(
        label + ": platform operator requests and cancels saved access",
        async () => {
          const context = await browser.newContext({ locale, viewport });
          try {
            identity.profile = "platform";
            await context.addCookies([
              { name: "wasalx_locale", value: locale, url: origin },
            ]);
            const page = await context.newPage();
            await page.goto(origin + "/platform");
            await expect(
              page.getByRole("heading", {
                name: copy("platform.navigation.tenants"),
              }),
            ).toBeVisible();
            const { value: operator } = await storedSession(
              context,
              redis,
              origin,
              "wasalx_platform_session",
              "wasalx:platform-portal:session:",
            );
            assert.equal(operator.subject, "platform-operator-subject");

            await assertQueueInspection(page, admin, copy, locale);
            await page
              .getByRole("button", {
                name: copy("platform.support.newRequest"),
                exact: true,
              })
              .click();
            const dialog = page.getByRole("dialog", {
              name: copy("platform.dialog.support.title"),
            });
            const reason = "Synthetic platform support " + label;
            await dialog
              .getByRole("combobox", { name: copy("platform.form.workspace") })
              .selectOption(tenantId);
            await dialog
              .getByRole("textbox", {
                name: copy("platform.form.operationalReason"),
              })
              .fill(reason);
            const [created] = await Promise.all([
              page.waitForResponse(
                (response) =>
                  response.url() === origin + platformApi &&
                  response.request().method() === "POST",
              ),
              dialog
                .getByRole("button", {
                  name: copy("platform.actions.sendRequest"),
                  exact: true,
                })
                .click(),
            ]);
            assert.equal(
              created.ok(),
              true,
              "platform support request was rejected",
            );
            const { id } = await created.json();
            assert.ok(id);
            await expect(dialog).toHaveCount(0);
            await assertSaved({
              id,
              state: "PENDING",
              version: 1,
              action: "requested",
              actor: operator.subject,
              reason,
            });

            const item = page.getByRole("article").filter({ hasText: reason });
            await item
              .getByRole("button", {
                name: copy("platform.support.inspectLabel", {
                  tenant: tenantName,
                }),
              })
              .click();
            const drawer = page.getByRole("dialog", {
              name: tenantName,
              exact: true,
            });
            await expect(
              drawer.getByText(copy("platform.states.pending"), {
                exact: true,
              }),
            ).toBeVisible();
            await drawer
              .getByRole("button", {
                name: copy("platform.actions.cancelSupport"),
                exact: true,
              })
              .click();
            const [cancelled] = await Promise.all([
              page.waitForResponse(
                (response) =>
                  response.url() ===
                    origin + platformApi + "/" + id + "/cancel" &&
                  response.request().method() === "POST",
              ),
              page
                .getByRole("alertdialog")
                .getByRole("button", {
                  name: copy("platform.actions.cancelSupport"),
                  exact: true,
                })
                .click(),
            ]);
            assert.equal(
              cancelled.ok(),
              true,
              "platform support cancellation was rejected",
            );
            await expect(drawer).toHaveCount(0);
            const readback = await context.request.get(
              origin + platformApi + "/" + id,
            );
            assert.equal(readback.ok(), true);
            const saved = await readback.json();
            assert.equal(saved.id, id);
            assert.equal(saved.state, "CANCELLED");
            await assertSaved({
              id,
              state: "CANCELLED",
              version: 2,
              action: "cancelled",
              actor: operator.subject,
              reason,
            });
          } finally {
            await context.close();
          }
        },
      );

      await t.test(
        label +
          ": tenant owner approves, revokes and denies persisted support requests",
        async () => {
          const requests = [];
          await withTenantTransaction(admin, async (client) => {
            for (const name of ["grant", "deny"]) {
              const reason = "Synthetic owner support " + label + " " + name;
              const {
                rows: [{ id }],
              } = await client.query(
                "INSERT INTO platform_support_access_requests (tenant_id,operator_subject,operator_email,operator_display_name,reason,requested_duration_seconds) VALUES ($1,$2,'support@example.test','Synthetic Operator',$3,900) RETURNING id",
                [tenantId, "support-" + label + "-" + name, reason],
              );
              requests.push({ id, reason });
            }
          });

          const context = await browser.newContext({ locale, viewport });
          try {
            identity.profile = "inviter";
            await context.addCookies([
              { name: "wasalx_locale", value: locale, url: origin },
            ]);
            const page = await context.newPage();
            const support = "/app?view=support";
            await page.goto(
              origin +
                "/auth/login?tenant_id=" +
                tenantId +
                "&return_to=" +
                encodeURIComponent(support),
            );
            const { value: owner } = await storedSession(
              context,
              redis,
              origin,
              "wasalx_session",
              "wasalx:portal:session:",
            );
            assert.equal(owner.role, "tenant_owner");
            await expect(
              page.getByRole("heading", {
                name: copy("shell.settings.support"),
                level: 1,
              }),
            ).toBeVisible();

            for (const [request, action, state, version, audit] of [
              [requests[0], "approve", "APPROVED", 2, "approved"],
              [requests[0], "revoke", "REVOKED", 3, "revoked"],
              [requests[1], "deny", "DENIED", 2, "denied"],
            ]) {
              const card = page
                .getByRole("article")
                .filter({ hasText: request.reason });
              await card
                .getByRole("button", {
                  name: copy("tenant.support.actions." + action + "Ellipsis"),
                  exact: true,
                })
                .click();
              const confirmation = page.getByRole("alertdialog");
              const decisionReason =
                action === "approve"
                  ? undefined
                  : "Synthetic " + action + " decision";
              if (decisionReason) {
                await confirmation
                  .getByRole("textbox", {
                    name: copy("tenant.support.drawer.decisionReason"),
                  })
                  .fill(decisionReason);
              } else {
                await confirmation
                  .getByRole("spinbutton", {
                    name: copy("tenant.support.drawer.grantedMinutes"),
                  })
                  .fill("5");
              }
              const [result] = await Promise.all([
                page.waitForResponse(
                  (response) =>
                    response.url() ===
                      origin + tenantApi + "/" + request.id + "/" + action &&
                    response.request().method() === "POST",
                ),
                confirmation
                  .getByRole("button", {
                    name: copy("tenant.support.actions." + action),
                    exact: true,
                  })
                  .click(),
              ]);
              assert.equal(
                result.ok(),
                true,
                "owner " + action + " was rejected",
              );
              await expect(confirmation).toHaveCount(0);
              if (state === "APPROVED") {
                await expect(
                  card.getByRole("button", {
                    name: copy("tenant.support.actions.revokeEllipsis"),
                    exact: true,
                  }),
                ).toBeVisible();
              } else {
                await expect(card).toHaveCount(0);
                await expect(
                  page
                    .getByRole("listitem")
                    .filter({ hasText: request.reason })
                    .getByText(copy("tenant.status." + state.toLowerCase()), {
                      exact: true,
                    }),
                ).toBeVisible();
              }
              await assertSaved({
                ...request,
                state,
                version,
                action: audit,
                actor: owner.userId,
                decisionReason,
              });
            }
          } finally {
            await context.close();
          }
        },
      );
    }
  }
}

async function assertQueueInspection(page, admin, copy, locale) {
  const {
    rows: [{ id }],
  } = await withTenantTransaction(admin, (client) =>
    client.query(
      `INSERT INTO platform_support_access_requests
         (tenant_id,operator_subject,operator_email,operator_display_name,reason,requested_duration_seconds)
       VALUES ($1,'other-operator','other@example.test','Other operator','Call +12025550139 for details',900)
       RETURNING id`,
      [tenantId],
    ),
  );
  const path = platformApi + "/" + id;
  const privateCalls = [];
  page.on("request", (request) => {
    const pathname = new URL(request.url()).pathname;
    if (pathname.startsWith(path + "/")) privateCalls.push(pathname);
  });
  await openPlatformPlace(page, "support");
  await expect(page.locator("html")).toHaveAttribute(
    "dir",
    locale === "ar" ? "rtl" : "ltr",
  );
  const pending = page.getByRole("region", {
    name: copy("operator.support.waiting"),
    exact: true,
  });
  await expect(
    pending.getByText(copy("platform.support.readOnly"), { exact: true }),
  ).toBeVisible();
  await expect(
    pending.getByRole("button", {
      name: copy("operator.support.cancelLabel", { tenant: tenantName }),
    }),
  ).toHaveCount(0);
  await pending
    .getByRole("button", {
      name: copy("platform.support.inspectLabel", { tenant: tenantName }),
    })
    .click();
  const drawer = page.getByRole("dialog", { name: tenantName, exact: true });
  await expect(
    drawer.getByText(copy("platform.states.pending"), { exact: true }),
  ).toBeVisible();
  await expect(
    drawer.getByRole("button", {
      name: copy("platform.actions.cancelSupport"),
    }),
  ).toHaveCount(0);
  await expect(drawer).not.toContainText("+12025550139");

  // The owner approves the request while the manager has it open.
  const decide = (version, action, reason) =>
    withTenantTransaction(admin, (client) =>
      client.query(
        `SELECT state FROM app.tenant_decide_support_access($1,$2,$3,
         (SELECT id FROM users WHERE oidc_subject='inviter-subject'),NULL,$4)`,
        [id, version, action, reason],
      ),
    );
  await decide(1, "APPROVE", null);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(
    drawer.getByText(copy("platform.states.approved"), { exact: true }),
  ).toBeVisible();
  await expect(
    drawer.getByText(copy("platform.support.readOnly"), { exact: true }),
  ).toBeVisible();
  await expect(
    drawer.getByRole("button", { name: copy("platform.actions.endSupport") }),
  ).toHaveCount(0);
  await expect(drawer.getByRole("alert")).toHaveCount(0);
  await drawer
    .getByRole("button", { name: copy("platform.actions.close"), exact: true })
    .click();
  const open = page.getByRole("region", {
    name: copy("operator.support.open"),
    exact: true,
  });
  await expect(
    open.getByRole("button", {
      name: copy("platform.support.inspectLabel", { tenant: tenantName }),
    }),
  ).toBeVisible();
  await expect(
    open.getByRole("button", {
      name: copy("operator.support.endLabel", { tenant: tenantName }),
    }),
  ).toHaveCount(0);
  assert.deepEqual(privateCalls, []);
  await decide(2, "REVOKE", "Synthetic inspection complete");
}
