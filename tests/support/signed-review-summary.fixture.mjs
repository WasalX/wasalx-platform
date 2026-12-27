import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { formatNumber } from "../../lib/i18n/format.ts";
import { languageTag, textDirection } from "../../lib/i18n/locales.ts";
import { getMessages } from "../../lib/i18n/messages/index.ts";
import { waitForTenantView } from "../e2e/tenant-view-ready.ts";
import { withFixtureTenant } from "../meta-routing-fixture.mjs";

const seeded = 101;

// The Home link names every problem that Home lists, also when three or fewer fit without "See all".
// The bell counts stored alerts, which the control API raises on its own schedule.
export async function readOverviewAttention(page) {
  await waitForTenantView(page, "overview");
  const text = await page
    .locator(
      '[data-application-ready="true"] #primary-navigation a[href="/app?view=overview"]',
    )
    .getAttribute("aria-label");
  // The link has a label of its own only while something needs attention.
  if (text === null) return 0;
  const count = Number(/\d[\d,]*/u.exec(text)?.[0].replaceAll(",", ""));
  assert.ok(Number.isSafeInteger(count), `unexpected count: ${text}`);
  return count;
}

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
  const readEnglishOverview = async (context) => {
    const cookie = { name: "wasalx_locale", value: "en", url: origin };
    await context.addCookies([cookie]);
    const page = await context.newPage();
    try {
      const isSummary = (res) => {
        const path = new URL(res.url()).pathname;
        return path === "/api/reviews/summary" && res.status() === 200;
      };
      const summaryLoaded = page.waitForResponse(isSummary);
      await page.goto(`${origin}/app`);
      const ready = page.locator('[data-application-ready="true"]');
      await expect(ready).toBeVisible();
      await summaryLoaded;
      await page.evaluate(() => {
        return new Promise((done) => {
          requestAnimationFrame(() => requestAnimationFrame(done));
        });
      });
      return await readOverviewAttention(page);
    } finally {
      await page.close();
    }
  };

  const owner = await signIn();
  try {
    const before = await readSummary(owner);
    const beforeAttention = await readEnglishOverview(owner);
    assert.ok(beforeAttention >= before.attention);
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
    const expectedTotal = beforeAttention + seeded;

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
          await view.goto(`${origin}/app`);
          const overview = await waitForTenantView(view, "overview");
          await expect(view.locator("html")).toHaveAttribute("lang", locale);
          const dir = textDirection(locale);
          await expect(view.locator("html")).toHaveAttribute("dir", dir);
          const count = formatNumber(expectedTotal, locale);
          const seeAll = copy["home.seeAll"].replace("{count}", count);
          await expect(
            overview.getByRole("button", { name: seeAll, exact: true }),
          ).toBeVisible();

          await view.goto(`${origin}/app?view=deliveries&workspace=review`);
          const deliveries = await waitForTenantView(view, "deliveries");
          const rows = deliveries.locator(".review-table tbody tr");
          await rows.first().waitFor();
          await view.evaluate(() => {
            const template = document.createElement("div");
            template.hidden = true;
            template.id = "S:99";
            const table = document.querySelector("#main-content .review-table");
            template.appendChild(table.cloneNode(true));
            document.body.appendChild(template);
          });
          await expect(rows).toHaveCount(100);
          const groupOpts = { name: copy["tenant.deliveries.filterLabel"] };
          const reviewLabel = copy["tenant.deliveries.operatorReview"];
          const reviewPattern = new RegExp(reviewLabel, "u");
          const group = deliveries.getByRole("group", groupOpts);
          const button = group.getByRole("button", { name: reviewPattern });
          const badge = button.locator("span");
          await expect(badge).toHaveText(formatNumber(summary.open, locale));
        } finally {
          await localized.close();
        }
      });
    }
  } finally {
    await owner.close();
    await withFixtureTenant(admin, tenantId, async () => {
      await admin.query(
        `DELETE FROM quarantine_records
         WHERE tenant_id = $1
           AND source_event_inbox_id IN (
             SELECT id FROM event_inbox
             WHERE tenant_id = $1
               AND connection_id = $2
               AND provider_event_id LIKE 'review-summary-%'
           )`,
        [tenantId, connectionId],
      );
      await admin.query(
        `DELETE FROM event_inbox
         WHERE tenant_id = $1
           AND connection_id = $2
           AND provider_event_id LIKE 'review-summary-%'`,
        [tenantId, connectionId],
      );
    });
  }

  let backupOwner;
  await withFixtureTenant(admin, tenantId, async () => {
    const { rows } = await admin.query(
      `INSERT INTO users (oidc_subject, email, display_name)
       VALUES ('review-summary-backup', 'review-summary-backup@example.test', 'Synthetic Review Backup Owner')
       RETURNING id`,
    );
    backupOwner = rows[0].id;
    await admin.query(
      `INSERT INTO tenant_memberships (tenant_id, user_id, role)
       VALUES ($1, $2, 'tenant_owner')`,
      [tenantId, backupOwner],
    );
  });
  try {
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
  } finally {
    await withFixtureTenant(admin, tenantId, async () => {
      await admin.query(
        `DELETE FROM tenant_memberships
         WHERE tenant_id = $1 AND user_id = $2`,
        [tenantId, backupOwner],
      );
      await admin.query("DELETE FROM users WHERE id = $1", [backupOwner]);
    });
  }
}
