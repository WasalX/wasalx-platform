import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { waitForTenantView } from "../e2e/tenant-view-ready.ts";
import { languageTag, textDirection } from "../../lib/i18n/locales.ts";
import { getMessages } from "../../lib/i18n/messages/index.ts";
import { withFixtureTenant } from "../meta-routing-fixture.mjs";

const seeded = 201;
const pageSize = 100;

// Follows the real signed portal review cursor to the final page, resolving the page boundary between requests (#995).
export async function assertSignedReviewPaging(
  t,
  { admin, browser },
  origin,
  tenantId,
  connectionId,
) {
  const inTenant = (work) => withFixtureTenant(admin, tenantId, work);
  // The documented queue order: open and queued first, then newest, then UUID, all descending.
  const ordered = async () => {
    const result = await inTenant(async () => {
      return admin.query(
        `SELECT id FROM quarantine_records WHERE tenant_id = $1
         ORDER BY (state IN ('OPEN', 'REPROCESS_QUEUED')) DESC, created_at DESC, id DESC`,
        [tenantId],
      );
    });
    return result.rows.map((row) => row.id);
  };
  const resolve = async (id) => {
    await inTenant(async () => {
      const updated = await admin.query(
        `UPDATE quarantine_records SET state = 'RESOLVED', resolution_code = 'REVIEWED_NO_ACTION', resolved_at = now()
         WHERE tenant_id = $1 AND id = $2 AND state = 'OPEN'`,
        [tenantId, id],
      );
      assert.equal(updated.rowCount, 1, "the page boundary was open");
    });
  };
  // After the boundary resolves, the continuation keeps its open priority: the remaining open reviews,
  // then the resolved section, where the boundary reappears for reconciliation by ID.
  const continuation = (firstPage, after) => {
    const shown = new Set(firstPage.slice(0, -1));
    return after.filter((id) => !shown.has(id));
  };

  await inTenant(async () => {
    await admin.query(
      `INSERT INTO event_inbox (id, tenant_id, connection_id, provider, provider_event_id, event_type, payload, payload_sha256, status)
       SELECT gen_random_uuid(), $1, $2, 'WAHA', 'review-paging-' || n, 'message.any', '{}', lpad(n::text, 64, '0'), 'PROCESSED'
       FROM generate_series(1, $3::int) AS sequence(n)`,
      [tenantId, connectionId, seeded],
    );
    // Tied creation times make the UUID the deciding order within the seeded reviews.
    await admin.query(
      `INSERT INTO quarantine_records (tenant_id, connection_id, source_event_inbox_id, source_kind, reason_code, safe_summary, created_at)
       SELECT $1, $2, id, 'INBOUND', 'IDENTIFIER_LIMIT_EXCEEDED', 'Synthetic review paging', '2026-11-26T12:00:00Z'::timestamptz
       FROM event_inbox WHERE tenant_id = $1 AND connection_id = $2 AND provider_event_id LIKE 'review-paging-%'`,
      [tenantId, connectionId],
    );
  });

  const owner = await browser.newContext();
  try {
    const query = `tenant_id=${tenantId}&return_to=/app`;
    const login = await owner.request.get(`${origin}/auth/login?${query}`);
    assert.equal(login.status(), 200);
    assert.equal(login.url(), `${origin}/app`);

    const httpCase = "signed portal review cursor reaches the final page";
    await t.test(httpCase, async () => {
      const read = async (cursor) => {
        const url = new URL("/api/reviews", origin);
        if (cursor) url.searchParams.set("cursor", cursor);
        const opts = { maxRedirects: 0 };
        const response = await owner.request.get(url.toString(), opts);
        assert.equal(response.status(), 200);
        const cacheControl = response.headers()["cache-control"];
        assert.equal(cacheControl, "private, no-store");
        const body = await response.json();
        return {
          ids: body.map((row) => row.id),
          next: response.headers()["x-next-cursor"],
        };
      };
      const before = await ordered();
      const spanMsg = "the queue spans more than two pages";
      assert.ok(before.length > 2 * pageSize, spanMsg);
      const first = await read();
      assert.deepEqual(first.ids, before.slice(0, pageSize));
      assert.ok(first.next);
      await resolve(first.ids.at(-1));
      const rest = [];
      const cursors = new Set();
      let next = first.next;
      while (next) {
        assert.ok(!cursors.has(next), "each cursor advances");
        cursors.add(next);
        const page = await read(next);
        assert.ok(page.ids.length > 0 && page.ids.length <= pageSize);
        rest.push(...page.ids);
        next = page.next;
      }
      assert.deepEqual(rest, continuation(first.ids, await ordered()));
      const uniqueMsg = "no review repeats after the first page";
      assert.equal(new Set(rest).size, rest.length, uniqueMsg);
    });

    for (const locale of ["en", "ar"]) {
      const label = "signed owner pages the review queue to its end";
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
          const page = await localized.newPage();
          const responses = [];
          page.on("response", async (response) => {
            const url = new URL(response.url());
            const method = response.request().method();
            if (url.pathname !== "/api/reviews" || method !== "GET") return;
            const entry = {
              cursor: url.searchParams.get("cursor"),
              next: response.headers()["x-next-cursor"] ?? null,
            };
            responses.push(entry);
            const body = response.ok() ? await response.json() : null;
            entry.ids = body ? body.map((row) => row.id) : null;
          });
          const before = await ordered();
          await page.goto(`${origin}/app?view=deliveries&workspace=review`);
          await expect(page.locator("html")).toHaveAttribute("lang", locale);
          const dir = textDirection(locale);
          await expect(page.locator("html")).toHaveAttribute("dir", dir);
          const workspace = await waitForTenantView(page, "deliveries");
          const rows = workspace.locator(".review-table tbody tr");
          await expect(rows).toHaveCount(pageSize);
          const findByCursor = (value) => {
            return responses.find((entry) => entry.cursor === value);
          };
          const firstCount = () => findByCursor(null)?.ids?.length;
          await expect.poll(firstCount).toBe(pageSize);
          const first = findByCursor(null);
          assert.deepEqual(first.ids, before.slice(0, pageSize));
          await resolve(first.ids.at(-1));

          const moreLabel = copy["tenant.metaCoexistence.more"];
          const moreOpts = { name: moreLabel, exact: true };
          const more = workspace.getByRole("button", moreOpts);
          const chain = [first];
          while (chain.at(-1).next) {
            const cursor = chain.at(-1).next;
            await more.click();
            const nextCount = () => findByCursor(cursor)?.ids?.length ?? 0;
            await expect.poll(nextCount).toBeGreaterThan(0);
            chain.push(findByCursor(cursor));
          }
          await expect(more).toHaveCount(0);
          const rest = chain.slice(1).flatMap((entry) => entry.ids);
          assert.deepEqual(rest, continuation(first.ids, await ordered()));
          // The queue keeps one row per review: the resolved boundary is reconciled by ID.
          const uniqueCount = new Set([...first.ids, ...rest]).size;
          await expect(rows).toHaveCount(uniqueCount);
        } finally {
          await localized.close();
        }
      });
    }
  } finally {
    await owner.close();
  }
}
