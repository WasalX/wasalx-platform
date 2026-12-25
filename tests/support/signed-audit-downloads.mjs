import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect } from "@playwright/test";
import { waitForTenantView } from "../e2e/tenant-view-ready.ts";
import { getMessages } from "../../lib/i18n/messages/index.ts";
import {
  storedSession,
  tenantId,
  withTenantTransaction,
} from "./signed-platform-fixture.mjs";

const auditDate = "2030-11-26";
const foreignTarget = "SIGNED-FOREIGN-AUDIT";
const privateMarker = "SIGNED-AUDIT-PRIVATE-CONTENT";

export async function assertSignedAuditDownloads(
  t,
  { admin, browser, identity, redis },
  origin,
) {
  const auditor = randomUUID();
  const foreignTenant = randomUUID();
  await withTenantTransaction(admin, async (client) => {
    await client.query(
      "INSERT INTO users (id,oidc_subject,email,display_name) VALUES ($1,'slice-five-auditor','auditor@invitation.test','Fixture auditor')",
      [auditor],
    );
    await client.query(
      "INSERT INTO tenant_memberships (tenant_id,user_id,role) VALUES ($1,$2,'auditor')",
      [tenantId, auditor],
    );
    await client.query(
      "INSERT INTO audit_events (tenant_id,actor_type,actor_id,action,target_type,target_id,request_id,new_value,created_at) " +
        "SELECT $1,'SYSTEM','signed-audit','group_workspace.ticket_linked','fixture','SIGNED-AUDIT-'||n,'signed-audit-'||n," +
        "jsonb_build_object('state','VISIBLE', 'nested', jsonb_build_object('message_body',$2::text)), " +
        "$3::date + interval '12 hours' - n * interval '1 second' FROM generate_series(1,202) n",
      [tenantId, privateMarker, auditDate],
    );
    await client.query(
      "INSERT INTO tenants (id,name,slug,state) VALUES ($1,'Foreign audit fixture','foreign-audit-fixture','ACTIVE')",
      [foreignTenant],
    );
    await client.query("SELECT set_config('app.tenant_id',$1,true)", [
      foreignTenant,
    ]);
    await client.query(
      "INSERT INTO audit_events (tenant_id,actor_type,actor_id,action,target_type,target_id,request_id,created_at) " +
        "VALUES ($1,'SYSTEM','signed-audit','group_workspace.ticket_linked','fixture',$2,'foreign-audit-request',$3::date + interval '12 hours')",
      [foreignTenant, foreignTarget, auditDate],
    );
  });

  const exportCount = async () =>
    (
      await admin.query(
        "SELECT count(*)::integer AS count FROM audit_events WHERE tenant_id=$1 AND actor_id=$2 AND action='audit.exported' AND new_value->>'exported_rows'='202'",
        [tenantId, auditor],
      )
    ).rows[0].count;

  for (const locale of ["en", "ar"]) {
    await t.test(
      "signed phone audit paging and CSV contents (" + locale + ")",
      async () => {
        const copy = getMessages(locale);
        const context = await browser.newContext({
          viewport: { width: 390, height: 844 },
          timezoneId: "America/Los_Angeles",
        });
        try {
          identity.profile = "slice-five-auditor";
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
          assert.equal(session.role, "auditor");

          const page = await context.newPage();
          await page.clock.setFixedTime(new Date(auditDate + "T13:00:00Z"));
          await page.goto(origin + "/app?view=audit");
          await expect(page.locator("html")).toHaveAttribute(
            "dir",
            locale === "ar" ? "rtl" : "ltr",
          );
          const workspace = await waitForTenantView(page, "audit");
          const entries = workspace.locator("[data-audit-row]");
          const loadOlder = workspace.getByRole("button", {
            name: copy["tenant.audit.loadOlder"],
            exact: true,
          });
          for (const count of [100, 200]) {
            await expect(entries).toHaveCount(count);
            await expect(
              page.getByText("SIGNED-AUDIT-201", { exact: true }),
            ).toHaveCount(0);
            await loadOlder.click();
          }
          await expect(entries.nth(200)).toContainText("SIGNED-AUDIT-201");
          await expect(entries.nth(201)).toContainText("SIGNED-AUDIT-202");
          await expect(
            page.getByText(foreignTarget, { exact: true }),
          ).toHaveCount(0);
          assert.equal(await page.evaluate(() => window.innerWidth), 390);

          const before = await exportCount();
          await page
            .getByRole("button", {
              name: copy["tenant.audit.export.open"],
              exact: true,
            })
            .click();
          const dialog = page.getByRole("dialog", {
            name: copy["tenant.audit.export.title"],
            exact: true,
          });
          await dialog
            .getByLabel(copy["tenant.audit.export.from"], { exact: true })
            .fill(auditDate);
          await dialog
            .getByLabel(copy["tenant.audit.export.through"], { exact: true })
            .fill(auditDate);
          const [download] = await Promise.all([
            page.waitForEvent("download"),
            dialog
              .getByRole("button", {
                name: copy["tenant.audit.export.download"],
                exact: true,
              })
              .click(),
          ]);
          assert.equal(
            download.suggestedFilename(),
            "wasalx-audit-" + auditDate + "-" + auditDate + ".csv",
          );
          const bytes = await readFile(await download.path());
          const csv = bytes.toString("utf8");
          assert(
            csv.startsWith(
              '\uFEFF"time","actor_type","actor_id","actor_display_name","action","target_type","target_id","request_id","previous_value","new_value"\r\n',
            ),
          );
          const records = csv.trimEnd().split("\r\n").slice(1);
          assert.equal(records.length, 202);
          for (const [index, line] of records.entries()) {
            const row = index + 1;
            assert(
              line.includes(
                '"group_workspace.ticket_linked","fixture","SIGNED-AUDIT-' +
                  row +
                  '","signed-audit-' +
                  row +
                  '"',
              ),
            );
            assert(line.includes('""message_body"":""[REDACTED]""'));
            assert(line.includes('""state"":""VISIBLE""'));
          }
          assert(!csv.includes(privateMarker));
          assert(!csv.includes(foreignTarget));
          assert.equal(await exportCount(), before + 1);
        } finally {
          await context.close();
        }
      },
    );
  }
}
