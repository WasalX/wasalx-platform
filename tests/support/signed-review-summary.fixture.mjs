import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { formatNumber } from "../../lib/i18n/format.ts";
import { languageTag, textDirection } from "../../lib/i18n/locales.ts";
import { getMessages } from "../../lib/i18n/messages/index.ts";
import { withFixtureTenant } from "../meta-routing-fixture.mjs";

const seeded = 101;

// The Overview and the review badge must count every open review, not only the first queue page.
export async function assertSignedReviewSummary(
  t,
  { admin, browser },
  origin,
  tenantId,
  connectionId,
  userId,
) {
  const role = (value) => {
    return withFixtureTenant(admin, tenantId, async () => {
      const sql = `UPDATE tenant_memberships SET role = $1
        WHERE tenant_id = $2 AND user_id = $3`;
      const updated = await admin.query(sql, [value, tenantId, userId]);
      assert.equal(updated.rowCount, 1);
    });
  };
  const signIn = async (options = {}) => {
    const context = await browser.newContext(options);
    const query = `tenant_id=${tenantId}&return_to=/app`;
    const login = await context.request.get(`${origin}/auth/login?${query}`);
    assert.equal(login.status(), 200);
    assert.equal(login.url(), `${origin}/app`);
    return context;
  };
  const readSummary = async (context) => {
    const url = `${origin}/api/reviews/summary`;
    const response = await context.request.get(url, { maxRedirects: 0 });
    assert.equal(response.status(), 200);
    assert.equal(response.headers()["cache-control"], "private, no-store");
    return response.json();
  };

  const owner = await signIn();
  try {
    const before = await readSummary(owner);
    await withFixtureTenant(admin, tenantId, async () => {
      await admin.query(
        `INSERT INTO event_inbox (id, tenant_id, connection_id, provider, provider_event_id, event_type, payload, payload_sha256, status)
         SELECT gen_random_uuid(), $1, $2, 'WAHA', 'review-summary-' || n, 'message.any', '{}', lpad(n::text, 64, '0'), 'PROCESSED'
         FROM generate_series(1, $3::int) AS sequence(n)`,
        [tenantId, connectionId, seeded],
      );
      await admin.query(
        `INSERT INTO quarantine_records (tenant_id, connection_id, source_event_inbox_id, source_kind, reason_code, safe_summary, created_at)
         SELECT $1, $2, id, 'INBOUND', 'IDENTIFIER_LIMIT_EXCEEDED', 'Synthetic review summary', '2026-11-25T12:00:00Z'::timestamptz
         FROM event_inbox WHERE tenant_id = $1 AND connection_id = $2 AND provider_event_id LIKE 'review-summary-%'`,
        [tenantId, connectionId],
      );
    });

    const page = await owner.request.get(`${origin}/api/reviews?state=OPEN`);
    assert.equal(page.status(), 200);
    const pageRows = await page.json();
    assert.equal(pageRows.length, 100, "the queue returns one bounded page");
    const nextCursor = page.headers()["x-next-cursor"];
    assert.ok(nextCursor, "more open reviews follow the first page");
    const summary = await readSummary(owner);
    const expected = {
      open: before.open + seeded,
      attention: before.attention + seeded,
    };
    assert.deepEqual(summary, expected);
    assert.ok(summary.open > 100);

    for (const locale of ["en", "ar"]) {
      const label = "signed owner sees every open review counted";
      await t.test(`${locale}: ${label}`, async () => {
        const copy = getMessages(locale);
        const storageState = await owner.storageState();
        const localized = await browser.newContext({
          locale: languageTag(locale),
          storageState,
        });
        try {
          const cookie = { name: "wasalx_locale", value: locale, url: origin };
          await localized.addCookies([cookie]);
          const view = await localized.newPage();
          // Keep only the review aggregate in the attention total; reviews and the summary stay real.
          await view.route("**/api/dashboard", async (route) => {
            const response = await route.fetch();
            const body = await response.json();
            body.data.deliveries = [];
            body.data.connections = [];
            body.data.health = {
              ...body.data.health,
              deliveries: {
                ...body.data.health?.deliveries,
                terminal: 0,
                outcome_unknown: 0,
              },
              zammad: { state: "WORKING" },
            };
            await route.fulfill({ response, json: body });
          });
          await view.goto(`${origin}/app`);
          const ready = view.locator('[data-application-ready="true"]');
          await expect(ready).toBeVisible();
          await expect(view.locator("html")).toHaveAttribute("lang", locale);
          const dir = textDirection(locale);
          await expect(view.locator("html")).toHaveAttribute("dir", dir);
          const needsText = copy["tenant.overview.needsAttention"];
          const card = view.locator(".metric").filter({ hasText: needsText });
          const attention = card.locator("strong");
          const expectedAttention = formatNumber(summary.attention, locale);
          await expect(attention).toHaveText(expectedAttention);

          await view.goto(`${origin}/app?view=deliveries&workspace=review`);
          await expect(view.locator(".review-table tbody tr")).toHaveCount(100);
          const groupOpts = { name: copy["tenant.deliveries.workspaceLabel"] };
          const reviewLabel = copy["tenant.deliveries.operatorReview"];
          const reviewPattern = new RegExp(reviewLabel, "u");
          const group = view.getByRole("group", groupOpts);
          const button = group.getByRole("button", { name: reviewPattern });
          const badge = button.locator("em");
          await expect(badge).toHaveText(formatNumber(summary.open, locale));
        } finally {
          await localized.close();
        }
      });
    }
  } finally {
    await owner.close();
  }

  await role("agent");
  try {
    const agent = await signIn();
    try {
      const url = `${origin}/api/reviews/summary`;
      const denied = await agent.request.get(url, { maxRedirects: 0 });
      assert.equal(denied.status(), 403);
      const deniedBody = await denied.json();
      assert.deepEqual(deniedBody, { error: "Role agent lacks review:read" });
    } finally {
      await agent.close();
    }
  } finally {
    await role("tenant_owner");
  }
}
