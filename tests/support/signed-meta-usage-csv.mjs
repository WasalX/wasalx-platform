import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect } from "@playwright/test";
import { waitForTenantView } from "../e2e/tenant-view-ready.ts";
import { getMessages } from "../../lib/i18n/messages/index.ts";
import { PrivacyProcessor } from "../../services/connector-worker/dist/services/connector-worker/src/privacy-processor.js";
import { PrivacyRepository } from "../../services/connector-worker/dist/services/connector-worker/src/privacy-repository.js";
import {
  createMetaCostPrivacyJob,
  createMetaCostScenario,
} from "../meta-cost-scenarios-postgres.mjs";
import { syntheticMetaManagedRuntimeEvidence } from "../meta-managed-software-postgres.mjs";
import { withFixtureTenant } from "../meta-routing-fixture.mjs";
import { storedSession } from "./signed-platform-fixture.mjs";

const columns = [
  "assessment",
  "delivery",
  "account",
  "purpose",
  "evidence_mode",
  "state",
  "reason",
  "delivered_at",
  "time_basis",
  "reported_free",
  "payment_mode",
  "payer_state",
  "tariff_version",
  "currency",
  "rounding",
  "unrounded_amount",
  "amount",
  "assessment_digest",
  "receipt_set_digest",
  "admission_digest",
  "admission_digest_format",
  "evidence_redacted",
  "selection_count",
  "selection_digest",
];

function csvFields(line) {
  assert(line.startsWith('"') && line.endsWith('"'));
  return line.slice(1, -1).split('","');
}

export async function assertSignedUsageCsv(
  t,
  { admin, browser, identity, redis, costDatabase },
  origin,
) {
  const database = {
    ...costDatabase,
    runtimeEvidence: syntheticMetaManagedRuntimeEvidence(),
  };
  const previousRecipientScope = process.env.WASALX_TEST_RECIPIENT_ALLOWLIST;
  let fixture;
  try {
    // Match PostgreSQL integration for the fixture's in-process synthetic receipts.
    process.env.WASALX_TEST_RECIPIENT_ALLOWLIST = "*";
    fixture = await createMetaCostScenario(database, { rounding: "LINE" });
    // Let the real retention worker redact aged content while its simulated assessment stays queryable.
    const expiredAt = new Date(Date.now() - 31 * 86_400_000).toISOString();
    const from = expiredAt.slice(0, 10) + "T00:00:00.000Z";
    const to = fixture.to;
    const expired = await fixture.deliver({ createdAt: expiredAt });
    const kept = await fixture.deliver();
    await fixture.tx(fixture.app, fixture.tenantId, (client) =>
      client.query(
        "INSERT INTO group_workspace_settings (tenant_id,whatsapp_group_id,capture_enabled,enabled_at,retention_days,visibility,updated_by) " +
          "VALUES ($1,$2,true,now()-interval '40 days',30,'RESTRICTED',$3)",
        [fixture.tenantId, expired.job.groupWorkspaceGroupId, fixture.actorId],
      ),
    );
    const job = await createMetaCostPrivacyJob(
      fixture,
      "TENANT",
      fixture.tenantId,
      "RETENTION_SWEEP",
    );
    const noExternal = async () =>
      assert.fail("The usage retention fixture has no external target");
    const privacy = new PrivacyRepository(fixture.worker);
    const processor = new PrivacyProcessor(
      privacy,
      { resolve: noExternal },
      { put: noExternal, delete: noExternal },
    );
    const summary = await processor.process(job, job.lease);
    assert.notEqual(summary, "deferred");
    assert.equal(await privacy.complete(job, job.lease, summary), true);
    const selection = await fixture.usage(from, to);
    assert.equal(selection.selectedCount, 4);
    assert.equal(
      selection.rows.filter(
        (row) => row.deliveryId === expired.job.id && row.evidenceRedacted,
      ).length,
      2,
    );
    assert.equal(
      selection.rows.filter(
        (row) => row.deliveryId === kept.job.id && row.state === "ESTIMATED",
      ).length,
      2,
    );

    const other = await createMetaCostScenario(database, { rounding: "LINE" });
    let foreign;
    try {
      const effect = await other.deliver();
      const otherSelection = await other.usage(from, to);
      assert(
        otherSelection.rows.some((row) => row.deliveryId === effect.job.id),
      );
      foreign = [
        other.tenantId,
        other.accountId,
        effect.job.id,
        effect.external,
      ];
    } finally {
      await other.close();
    }

    const member = randomUUID();
    await withFixtureTenant(admin, fixture.tenantId, async () => {
      await admin.query(
        "INSERT INTO users (id,oidc_subject,email,display_name) VALUES ($1,'slice-five-tenant_admin','tenant_admin@invitation.test','Fixture tenant_admin')",
        [member],
      );
      await admin.query(
        "INSERT INTO tenant_memberships (tenant_id,user_id,role) VALUES ($1,$2,'tenant_admin')",
        [fixture.tenantId, member],
      );
    });

    for (const locale of ["en", "ar"]) {
      await t.test(
        "signed tenant admin downloads scoped and redacted Meta usage CSV (" +
          locale +
          ")",
        async () => {
          const context = await browser.newContext({
            viewport: { width: 390, height: 844 },
          });
          try {
            const copy = getMessages(locale);
            identity.profile = "slice-five-tenant_admin";
            await context.addCookies([
              { name: "wasalx_locale", value: locale, url: origin },
            ]);
            const login = await context.request.get(
              origin +
                "/auth/login?tenant_id=" +
                fixture.tenantId +
                "&return_to=/app",
            );
            assert.equal(login.status(), 200);
            const { value: session } = await storedSession(
              context,
              redis,
              origin,
              "wasalx_session",
              "wasalx:portal:session:",
            );
            assert.equal(session.tenantId, fixture.tenantId);
            assert.equal(session.role, "tenant_admin");

            const page = await context.newPage();
            await page.clock.setFixedTime(
              new Date(Date.parse(fixture.from) + 60_000),
            );
            await page.goto(origin + "/app?view=connections");
            await expect(page.locator("html")).toHaveAttribute(
              "dir",
              locale === "ar" ? "rtl" : "ltr",
            );
            const workspace = await waitForTenantView(page, "connections");
            await workspace
              .locator("summary")
              .filter({ hasText: copy["cost.title"] })
              .click();
            const accounts = workspace.getByRole("combobox", {
              name: copy["cost.account"],
              exact: true,
            });
            await expect(accounts.locator("option")).toHaveCount(2);
            await expect(
              accounts.locator("option[value='" + other.accountId + "']"),
            ).toHaveCount(0);
            const fromField = workspace.getByLabel(copy["cost.from"], {
              exact: true,
            });
            await expect(fromField).toHaveValue(fixture.from.slice(0, 16));
            await expect(
              workspace.getByLabel(copy["cost.to"], { exact: true }),
            ).toHaveValue(to.slice(0, 16));
            // The exact dates appear once the person chooses their own period.
            await workspace
              .getByRole("combobox", {
                name: copy["officialAdmin.costs.month"],
                exact: true,
              })
              .selectOption("custom");
            await fromField.fill(from.slice(0, 16));
            await accounts.selectOption(fixture.accountId);
            const table = workspace.getByRole("table", {
              name: copy["cost.tableCaption"],
              exact: true,
            });
            await expect(table.getByRole("row")).toHaveCount(5);
            await expect(
              table.getByText(copy["cost.reason.EVIDENCE_REDACTED"], {
                exact: true,
              }),
            ).toHaveCount(2);

            const [download] = await Promise.all([
              page.waitForEvent("download"),
              workspace
                .getByRole("button", { name: copy["cost.export"], exact: true })
                .click(),
            ]);
            assert.equal(download.suggestedFilename(), "wasalx-meta-costs.csv");
            const csv = await readFile(await download.path(), "utf8");
            assert(csv.startsWith("\uFEFF"));
            const [header, ...lines] = csv.slice(1).trimEnd().split("\r\n");
            assert.deepEqual(csvFields(header), columns);
            assert.equal(lines.length, 4);
            for (const [index, line] of lines.entries()) {
              const values = csvFields(line);
              assert.equal(values.length, columns.length);
              const record = Object.fromEntries(
                columns.map((column, field) => [column, values[field]]),
              );
              const expected = selection.rows[index];
              assert.equal(record.assessment, expected.id);
              assert.equal(record.delivery, expected.deliveryId);
              assert.equal(record.account, fixture.accountId);
              assert.equal(record.purpose, expected.purpose);
              assert.equal(record.evidence_mode, "SIMULATED");
              assert.equal(record.selection_count, "4");
              assert.equal(record.selection_digest, selection.selectedSha256);
              if (record.delivery === expired.job.id) {
                assert.equal(record.state, "UNATTRIBUTED");
                assert.equal(record.reason, "EVIDENCE_REDACTED");
                assert.equal(record.evidence_redacted, "true");
                assert.equal(record.amount, "");
                assert.equal(record.unrounded_amount, "");
              } else {
                assert.equal(record.delivery, kept.job.id);
                assert.equal(record.state, "ESTIMATED");
                assert.equal(record.evidence_redacted, "false");
                assert.equal(record.amount, expected.amount);
                assert.equal(record.unrounded_amount, expected.unroundedAmount);
                assert.equal(Number(record.amount), 0.01);
                assert.equal(record.currency, "USD");
              }
            }
            for (const excluded of [
              ...foreign,
              expired.external,
              kept.external,
            ])
              assert(!csv.includes(excluded));
            const audit = await admin.query(
              "SELECT new_value FROM audit_events WHERE tenant_id=$1 AND actor_id=$2 AND target_id=$3 AND action='meta.cost.exported' ORDER BY created_at",
              [fixture.tenantId, member, fixture.accountId],
            );
            assert.equal(audit.rowCount, locale === "en" ? 1 : 2);
            assert.deepEqual(audit.rows.at(-1).new_value, {
              from,
              to,
              selectedCount: 4,
              selectedSha256: selection.selectedSha256,
            });
          } finally {
            await context.close();
          }
        },
      );
    }
  } finally {
    if (previousRecipientScope === undefined) {
      delete process.env.WASALX_TEST_RECIPIENT_ALLOWLIST;
    } else {
      process.env.WASALX_TEST_RECIPIENT_ALLOWLIST = previousRecipientScope;
    }
    await fixture?.close();
  }
}
