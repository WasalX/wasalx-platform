import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { getMessages } from "../../lib/i18n/messages/index.ts";

const teamPath = "/app?view=team";

export async function assertSignedTeamBrowserJourneys(
  t,
  { admin, browser },
  origin,
  tenantId,
  actorId,
) {
  await admin.query("BEGIN");
  try {
    await admin.query("SELECT set_config('app.tenant_id', $1, true)", [
      tenantId,
    ]);
    await admin.query(
      `
      WITH identities AS (
        INSERT INTO users (oidc_subject,email,display_name)
        SELECT 'team-browser-'||n,'team-browser-'||n||'@example.test','Team browser member '||n
          FROM generate_series(1,4) n
        RETURNING id
      )
      INSERT INTO tenant_memberships (tenant_id,user_id,role)
      SELECT $1,id,'agent' FROM identities
    `,
      [tenantId],
    );
    await admin.query("COMMIT");
  } catch (error) {
    await admin.query("ROLLBACK");
    throw error;
  }
  for (const locale of ["en", "ar"]) {
    const copy = getMessages(locale);
    for (const [width, offset] of [
      [1440, 1],
      [390, 2],
    ]) {
      await t.test(
        `${locale} ${width}px: owner reads Team beyond 200 members and changes, suspends and removes a member`,
        async () => {
          const context = await browser.newContext({
            viewport: { width, height: 900 },
            locale,
          });
          try {
            await context.addCookies([
              { name: "wasalx_locale", value: locale, url: origin },
            ]);
            const page = await context.newPage();
            await page.goto(
              `${origin}/auth/login?tenant_id=${tenantId}&return_to=${encodeURIComponent(teamPath)}`,
            );
            await expect(page.locator("html")).toHaveAttribute(
              "dir",
              locale === "ar" ? "rtl" : "ltr",
            );
            await expect(
              page.getByRole("heading", {
                name: copy["tenant.title.team"],
                level: 1,
              }),
            ).toBeVisible();
            const table = page.locator(".team-members-table");
            const stableMember = table
              .getByRole("row")
              .filter({ hasText: "team-page-5@example.test" });
            const lastPage = table
              .getByRole("row")
              .filter({ hasText: "team-page-201@example.test" });
            await expect(stableMember).toBeVisible();
            await expect(lastPage).toBeVisible();
            const {
              rows: [{ total }],
            } = await admin.query(
              "SELECT count(*)::int AS total FROM tenant_memberships WHERE tenant_id=$1",
              [tenantId],
            );
            assert.ok(total > 200);
            await expect(table.getByRole("row")).toHaveCount(total + 1);
            const email = `team-browser-${(locale === "ar" ? 2 : 0) + offset}@example.test`;
            const {
              rows: [member],
            } = await admin.query(
              "SELECT m.id, m.version::int FROM tenant_memberships m JOIN users u ON u.id=m.user_id WHERE m.tenant_id=$1 AND u.email=$2",
              [tenantId, email],
            );
            const row = table.getByRole("row").filter({ hasText: email });
            const manage = () =>
              row
                .getByRole("button", {
                  name: copy["tenant.team.actions.manage"],
                  exact: true,
                })
                .click();
            const dialog = page.getByRole("dialog");
            const read = () =>
              admin
                .query(
                  "SELECT role, state, version::int FROM tenant_memberships WHERE tenant_id=$1 AND id=$2",
                  [tenantId, member.id],
                )
                .then((result) => result.rows);
            const audit = () =>
              admin
                .query(
                  "SELECT action, actor_id, new_value->>'role' AS role, new_value->>'state' AS state FROM audit_events WHERE tenant_id=$1 AND target_type='tenant_membership' AND target_id=$2 ORDER BY created_at",
                  [tenantId, member.id],
                )
                .then((result) => result.rows);

            for (const [index, field, value, state] of [
              [1, "#member-role", "supervisor", "ACTIVE"],
              [2, "#member-state", "SUSPENDED", "SUSPENDED"],
            ]) {
              await manage();
              await dialog.locator(field).selectOption(value);
              await dialog
                .getByRole("button", {
                  name: copy["tenant.team.member.save"],
                  exact: true,
                })
                .click();
              await expect(dialog).toHaveCount(0);
              await expect(
                row.getByText(copy["tenant.role.supervisor"], { exact: true }),
              ).toBeVisible();
              assert.deepEqual(await read(), [
                { role: "supervisor", state, version: member.version + index },
              ]);
              const events = await audit();
              assert.equal(events.length, index);
              assert.deepEqual(events.at(-1), {
                action: "team.membership_updated",
                actor_id: actorId,
                role: "supervisor",
                state,
              });
            }
            await expect(
              row.getByText(copy["tenant.status.suspended"], { exact: true }),
            ).toBeVisible();
            await manage();
            await dialog
              .getByRole("button", {
                name: copy["tenant.team.member.remove"],
                exact: true,
              })
              .click();
            await dialog
              .getByRole("button", {
                name: copy["tenant.team.member.removeAccess"],
                exact: true,
              })
              .click();
            await expect(dialog).toHaveCount(0);
            await expect(row).toHaveCount(0);
            assert.deepEqual(await read(), []);
            const events = await audit();
            assert.equal(events.length, 3);
            assert.deepEqual(events.at(-1), {
              action: "team.membership_removed",
              actor_id: actorId,
              role: null,
              state: "REMOVED",
            });
          } finally {
            await context.close();
          }
        },
      );
    }
  }
}

export async function assertAgentTeamDenial(
  t,
  { context, origin, readEffects },
) {
  for (const locale of ["en", "ar"]) {
    const copy = getMessages(locale);
    await context.addCookies([
      { name: "wasalx_locale", value: locale, url: origin },
    ]);
    for (const width of [1440, 390]) {
      await t.test(
        `${locale} ${width}px: agent cannot open Team by URL`,
        async () => {
          const before = await readEffects();
          const page = await context.newPage();
          try {
            await page.setViewportSize({ width, height: 900 });
            await page.goto(origin + teamPath);
            await expect(page.locator("html")).toHaveAttribute(
              "dir",
              locale === "ar" ? "rtl" : "ltr",
            );
            await expect(
              page.getByRole("heading", {
                name: copy["tenant.title.overview"],
                level: 1,
              }),
            ).toBeVisible();
            await expect(page).toHaveURL(origin + "/app");
            await expect(
              page.getByRole("heading", {
                name: copy["tenant.team.members.title"],
              }),
            ).toHaveCount(0);
            const denied = await context.request.get(origin + "/api/team");
            assert.equal(denied.status(), 403);
            assert.deepEqual(await readEffects(), before);
          } finally {
            await page.close();
          }
        },
      );
    }
  }
}
