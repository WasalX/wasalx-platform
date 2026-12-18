import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { formatNumber } from "../../lib/i18n/format.ts";
import { getMessages } from "../../lib/i18n/messages/index.ts";
import { createTranslator } from "../../lib/i18n/translate.ts";
import { waitForTenantView } from "../e2e/tenant-view-ready.ts";

const rulesPath = "/api/rule-sets";
const clock = new Date("2026-11-29T00:00:00Z");

export async function assertSignedRollback(
  t,
  { withRole, readTenant, origin, tenantId, actor },
) {
  await withRole("tenant_admin", async ({ context, get, post }) => {
    const family = randomUUID();
    const action = randomUUID();
    const originalPin = randomUUID();
    const currentPin = randomUUID();
    const familyName = "Signed rollback coverage";
    const actionKey = "qa.rollback";
    const commandRule = {
      name: "Historical status",
      matcherType: "starts_with",
      pattern: "/status",
      matcherOptions: {
        groupCommand: {
          actionId: actionKey,
          input: { query: "{{message.argument}}" },
          successReply: "{{action.status}}",
          failureReply: "{{action.error}}",
        },
      },
      priority: 1,
      enabled: true,
      savedExamples: [],
    };

    const [historical, current] = await readTenant(async (client) => {
      await client.query(
        "INSERT INTO rule_families (id,tenant_id,name,created_by) VALUES ($1,$2,$3,$4)",
        [family, tenantId, familyName, actor],
      );
      await client.query(
        `INSERT INTO bot_action_definitions
           (id,tenant_id,action_key,name,kind,endpoint_url,http_method,auth_scheme,
            headers,response_mapping,active_revision_id,revision,created_by,updated_by)
         VALUES ($1,$2,$3,'Signed lookup','HTTP_JSON','https://example.test/current',
                 'GET','NONE','{}','{"action.status":"/status"}',$4,2,$5,$5)`,
        [action, tenantId, actionKey, currentPin, actor],
      );
      await client.query(
        `INSERT INTO bot_action_revisions
           (id,tenant_id,action_definition_id,revision,name,kind,endpoint_url,http_method,
            auth_scheme,headers,response_mapping,timeout_ms,max_response_bytes,state,snapshot_sha256,created_by)
         VALUES
           ($1,$3,$4,1,'Historical lookup','HTTP_JSON','https://example.test/history',
            'GET','NONE','{}','{"action.status":"/status"}',5000,262144,'ACTIVE',repeat('a',64),$5),
           ($2,$3,$4,2,'Signed lookup','HTTP_JSON','https://example.test/current',
            'GET','NONE','{}','{"action.status":"/status"}',5000,262144,'ACTIVE',repeat('b',64),$5)`,
        [originalPin, currentPin, tenantId, action, actor],
      );
      const seedVersion = async (version, supersedes, pin, rule) => {
        const {
          rows: [row],
        } = await client.query(
          "SELECT id,revision FROM app.create_rule_set_snapshot($1,$2,$3,$4,NULL,$5,$6::jsonb)",
          [
            family,
            familyName,
            version,
            supersedes,
            actor,
            JSON.stringify([rule]),
          ],
        );
        await client.query(
          `INSERT INTO automation_action_revision_pins
             (tenant_id,rule_set_id,action_definition_id,action_revision_id)
           VALUES ($1,$2,$3,$4)`,
          [tenantId, row.id, action, pin],
        );
        return row;
      };
      const old = await seedVersion(1, null, originalPin, commandRule);
      const newer = await seedVersion(2, old.id, currentPin, {
        ...commandRule,
        name: "Current status",
      });
      return [old, newer];
    });

    const activate = async (version, previous) => {
      const response = await post(`${rulesPath}/${version.id}/activate`, {
        expectedRevision: Number(version.revision),
        expectedActiveRuleSetId: previous?.id ?? null,
        expectedActiveRevision: previous ? Number(previous.revision) : null,
      });
      assert.equal(response.status(), 200, await response.text());
      const active = await response.json();
      assert.equal(active.id, version.id);
      return active;
    };
    await activate(current, await activate(historical, null));
    const versionRows = async () => {
      const response = await get(rulesPath);
      assert.equal(response.status(), 200);
      return (await response.json()).filter((row) => row.family_id === family);
    };

    for (const locale of ["en", "ar"]) {
      const copy = createTranslator(getMessages(locale));
      await context.addCookies([
        { name: "wasalx_locale", value: locale, url: origin },
      ]);
      for (const width of [1440, 390]) {
        await t.test(
          `signed rollback retains the historical action pin in ${locale} at ${width}px`,
          async () => {
            const page = await context.newPage();
            try {
              await page.setViewportSize({ width, height: 844 });
              await page.clock.setFixedTime(clock);
              const before = await versionRows();
              const active = before.find((row) => row.state === "ACTIVE");
              const source = before.find((row) => row.id === historical.id);
              assert.ok(active);
              assert.equal(source.state, "RETIRED");

              await page.goto(`${origin}/app?view=rules`);
              await expect(page.locator("html")).toHaveAttribute(
                "lang",
                locale,
              );
              await expect(
                page.locator('[data-application-ready="true"]'),
              ).toBeVisible();
              await page
                .getByRole("button", {
                  name: copy("tenant.rules.compareVersions"),
                  exact: true,
                })
                .click();
              const history = page.getByRole("dialog", {
                name: copy("tenant.rules.governance.title"),
                exact: true,
              });
              const versionLabel = (value) =>
                copy("tenant.rules.versionShort") +
                formatNumber(Number(value), locale);
              const row = (version) =>
                history
                  .locator(".rule-version-list > article")
                  .filter({ has: page.getByText(familyName, { exact: true }) })
                  .filter({
                    has: page.getByText(versionLabel(version), { exact: true }),
                  });
              await row(source.version)
                .getByRole("button", {
                  name: copy("tenant.rules.actions.rollbackEllipsis"),
                  exact: true,
                })
                .click();
              const confirm = history.locator(
                ".rule-operation-confirm.rollback",
              );
              const submit = confirm.getByRole("button", {
                name: copy("tenant.rules.actions.createRollback"),
                exact: true,
              });
              await expect(submit).toBeDisabled();
              await confirm.getByRole("textbox").fill("ROLLBACK");
              await submit.click();
              await expect(confirm).toHaveCount(0);
              await expect(
                history.getByText(
                  copy("tenant.rules.notice.restored", {
                    version: formatNumber(Number(source.version), locale),
                  }),
                  { exact: true },
                ),
              ).toBeVisible();

              const after = await versionRows();
              const next = after.filter((item) => item.state === "ACTIVE");
              assert.equal(next.length, 1);
              const [restored] = next;
              assert.equal(
                Number(restored.version),
                Number(active.version) + 1,
              );
              assert.equal(restored.rollback_source_rule_set_id, source.id);
              assert.equal(restored.supersedes_rule_set_id, active.id);
              assert.equal(restored.rules[0].name, commandRule.name);
              assert.equal(
                after.find((item) => item.id === active.id).state,
                "RETIRED",
              );
              await expect(
                row(restored.version).getByText(copy("common.status.active"), {
                  exact: true,
                }),
              ).toBeVisible();
              const { rows: pins } = await readTenant((client) =>
                client.query(
                  `SELECT pin.action_revision_id, action.active_revision_id
               FROM automation_action_revision_pins pin
               JOIN bot_action_definitions action ON action.tenant_id=pin.tenant_id AND action.id=pin.action_definition_id
               WHERE pin.tenant_id=$1 AND pin.rule_set_id=$2`,
                  [tenantId, restored.id],
                ),
              );
              assert.deepEqual(pins, [
                {
                  action_revision_id: originalPin,
                  active_revision_id: currentPin,
                },
              ]);
              const { rows: audit } = await readTenant((client) =>
                client.query(
                  `SELECT actor_id, new_value->>'rollbackSourceRuleSetId' AS source
               FROM audit_events WHERE tenant_id=$1 AND action='rule_set.rolled_back' AND target_id=$2`,
                  [tenantId, restored.id],
                ),
              );
              assert.deepEqual(audit, [
                { actor_id: actor, source: historical.id },
              ]);
            } finally {
              await page.close();
            }
          },
        );
      }
    }
  });
}

export async function assertSignedReviewLinkDenied(
  t,
  { context, get, readTenant, origin, tenantId, deliveryId, connectionId },
) {
  const reviewId = randomUUID();
  await readTenant((client) =>
    client.query(
      `INSERT INTO quarantine_records
       (id,tenant_id,source_kind,reason_code,connection_id,delivery_id,safe_summary)
     VALUES ($1,$2,'OUTBOUND','NON_RETRYABLE_REVIEW',$3,$4,'Synthetic review item')`,
      [reviewId, tenantId, connectionId, deliveryId],
    ),
  );
  const state = async () => {
    const { rows } = await readTenant((client) =>
      client.query(
        `SELECT review.state AS review_state,review.version,delivery.state AS delivery_state,
              (SELECT count(*)::int FROM audit_events
               WHERE tenant_id=$1 AND target_id IN ($2::uuid::text,$3::uuid::text)) AS audit_count
       FROM quarantine_records review JOIN delivery_outbox delivery
         ON delivery.tenant_id=review.tenant_id AND delivery.id=review.delivery_id
       WHERE review.tenant_id=$1 AND review.id=$2`,
        [tenantId, reviewId, deliveryId],
      ),
    );
    assert.equal(rows.length, 1);
    return rows[0];
  };

  try {
    const before = await state();
    assert.equal(before.review_state, "OPEN");
    assert.equal(before.delivery_state, "SENT");
    for (const locale of ["en", "ar"]) {
      const copy = getMessages(locale);
      await context.addCookies([
        { name: "wasalx_locale", value: locale, url: origin },
      ]);
      for (const width of [1440, 390]) {
        await t.test(
          `signed agent review link is denied in ${locale} at ${width}px`,
          async () => {
            const page = await context.newPage();
            try {
              await page.setViewportSize({ width, height: 844 });
              await page.clock.setFixedTime(clock);
              const reviewReads = [];
              page.on("request", (request) => {
                if (new URL(request.url()).pathname.startsWith("/api/reviews"))
                  reviewReads.push(request.method());
              });
              const deliveries = `${origin}/app?view=deliveries`;
              await page.goto(
                `${deliveries}&workspace=review&review=${reviewId}`,
              );
              await expect(page.locator("html")).toHaveAttribute(
                "lang",
                locale,
              );
              const workspace = await waitForTenantView(page, "deliveries");
              await expect(
                workspace.getByRole("heading", {
                  level: 1,
                  name: copy["tenant.title.deliveries"],
                }),
              ).toBeVisible();
              await expect(page).toHaveURL(deliveries);
              await expect(page.getByRole("table")).toBeVisible();
              await expect(page.getByRole("dialog")).toHaveCount(0);
              await expect(
                page.getByText(copy["tenant.deliveries.review.title"], {
                  exact: true,
                }),
              ).toHaveCount(0);
              assert.deepEqual(reviewReads, []);
              const denied = await get(`/api/reviews/${reviewId}`);
              assert.equal(denied.status(), 403);
              assert.deepEqual(await state(), before);
            } finally {
              await page.close();
            }
          },
        );
      }
    }
  } finally {
    await readTenant((client) =>
      client.query(
        "DELETE FROM quarantine_records WHERE tenant_id=$1 AND id=$2",
        [tenantId, reviewId],
      ),
    );
  }
}
