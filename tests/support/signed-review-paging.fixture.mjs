import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { languageTag, textDirection } from "../../lib/i18n/locales.ts";
import { getMessages } from "../../lib/i18n/messages/index.ts";
import { withFixtureTenant } from "../meta-routing-fixture.mjs";

const seeded = 201;
const pageSize = 100;

// Follows the real signed portal review cursor to the final page, resolving the page boundary between requests (#995).
export async function assertSignedReviewPaging(t, { admin, browser }, origin, tenantId, connectionId) {
  const inTenant = (work) => withFixtureTenant(admin, tenantId, work);
  // The documented queue order: open and queued first, then newest, then UUID, all descending.
  const ordered = async () => (await inTenant(() => admin.query(
    `SELECT id FROM quarantine_records WHERE tenant_id=$1
     ORDER BY (state IN ('OPEN','REPROCESS_QUEUED')) DESC,created_at DESC,id DESC`,
    [tenantId],
  ))).rows.map((row) => row.id);
  const resolve = (id) => inTenant(async () => {
    const updated = await admin.query(
      `UPDATE quarantine_records SET state='RESOLVED',resolution_code='REVIEWED_NO_ACTION',resolved_at=now()
       WHERE tenant_id=$1 AND id=$2 AND state='OPEN'`,
      [tenantId, id],
    );
    assert.equal(updated.rowCount, 1, "the page boundary was open");
  });
  // After the boundary resolves, the continuation keeps its open priority: the remaining open reviews,
  // then the resolved section, where the boundary reappears for reconciliation by ID.
  const continuation = (firstPage, after) => {
    const shown = new Set(firstPage.slice(0, -1));
    return after.filter((id) => !shown.has(id));
  };

  await inTenant(async () => {
    await admin.query(
      `INSERT INTO event_inbox (id,tenant_id,connection_id,provider,provider_event_id,event_type,payload,payload_sha256,status)
       SELECT gen_random_uuid(),$1,$2,'WAHA','review-paging-'||n,'message.any','{}',lpad(n::text,64,'0'),'PROCESSED'
       FROM generate_series(1,$3::int) AS sequence(n)`,
      [tenantId, connectionId, seeded],
    );
    // Tied creation times make the UUID the deciding order within the seeded reviews.
    await admin.query(
      `INSERT INTO quarantine_records (tenant_id,connection_id,source_event_inbox_id,source_kind,reason_code,safe_summary,created_at)
       SELECT $1,$2,id,'INBOUND','IDENTIFIER_LIMIT_EXCEEDED','Synthetic review paging','2026-11-26T12:00:00Z'::timestamptz
       FROM event_inbox WHERE tenant_id=$1 AND connection_id=$2 AND provider_event_id LIKE 'review-paging-%'`,
      [tenantId, connectionId],
    );
  });

  const owner = await browser.newContext();
  try {
    const login = await owner.request.get(`${origin}/auth/login?tenant_id=${tenantId}&return_to=/app`);
    assert.equal(login.status(), 200);
    assert.equal(login.url(), `${origin}/app`);

    await t.test("signed portal review cursor reaches the final page", async () => {
      const read = async (cursor) => {
        const url = new URL("/api/reviews", origin);
        if (cursor) url.searchParams.set("cursor", cursor);
        const response = await owner.request.get(url.toString(), { maxRedirects: 0 });
        assert.equal(response.status(), 200);
        assert.equal(response.headers()["cache-control"], "private, no-store");
        return { ids: (await response.json()).map((row) => row.id), next: response.headers()["x-next-cursor"] };
      };
      const before = await ordered();
      assert.ok(before.length > 2 * pageSize, "the queue spans more than two pages");
      const first = await read();
      assert.deepEqual(first.ids, before.slice(0, pageSize));
      assert.ok(first.next);
      await resolve(first.ids.at(-1));
      const rest = [];
      const cursors = new Set();
      for (let next = first.next; next;) {
        assert.ok(!cursors.has(next), "each cursor advances");
        cursors.add(next);
        const page = await read(next);
        assert.ok(page.ids.length > 0 && page.ids.length <= pageSize);
        rest.push(...page.ids);
        next = page.next;
      }
      assert.deepEqual(rest, continuation(first.ids, await ordered()));
      assert.equal(new Set(rest).size, rest.length, "no review repeats after the first page");
    });

    for (const locale of ["en", "ar"]) {
      await t.test(`${locale}: signed owner pages the review queue to its end`, async () => {
        const copy = getMessages(locale);
        const localized = await browser.newContext({ locale: languageTag(locale), storageState: await owner.storageState() });
        try {
          await localized.addCookies([{ name: "wasalx_locale", value: locale, url: origin }]);
          const page = await localized.newPage();
          const responses = [];
          page.on("response", async (response) => {
            const url = new URL(response.url());
            if (url.pathname !== "/api/reviews" || response.request().method() !== "GET") return;
            const entry = { cursor: url.searchParams.get("cursor"), next: response.headers()["x-next-cursor"] ?? null };
            responses.push(entry);
            entry.ids = response.ok() ? (await response.json()).map((row) => row.id) : null;
          });
          const before = await ordered();
          await page.goto(`${origin}/app?view=deliveries&workspace=review`);
          await expect(page.locator("html")).toHaveAttribute("lang", locale);
          await expect(page.locator("html")).toHaveAttribute("dir", textDirection(locale));
          const rows = page.locator(".review-table tbody tr");
          await expect(rows).toHaveCount(pageSize);
          await expect.poll(() => responses.find((entry) => entry.cursor === null)?.ids?.length).toBe(pageSize);
          const first = responses.find((entry) => entry.cursor === null);
          assert.deepEqual(first.ids, before.slice(0, pageSize));
          await resolve(first.ids.at(-1));

          const more = page.getByRole("button", { name: copy["tenant.metaCoexistence.more"], exact: true });
          const chain = [first];
          while (chain.at(-1).next) {
            const cursor = chain.at(-1).next;
            await more.click();
            await expect.poll(() => responses.find((entry) => entry.cursor === cursor)?.ids?.length ?? 0).toBeGreaterThan(0);
            chain.push(responses.find((entry) => entry.cursor === cursor));
          }
          await expect(more).toHaveCount(0);
          const rest = chain.slice(1).flatMap((entry) => entry.ids);
          assert.deepEqual(rest, continuation(first.ids, await ordered()));
          // The queue keeps one row per review: the resolved boundary is reconciled by ID.
          await expect(rows).toHaveCount(new Set([...first.ids, ...rest]).size);
        } finally {
          await localized.close();
        }
      });
    }
  } finally {
    await owner.close();
  }
}
