import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { languageTag, textDirection } from "../../lib/i18n/locales.ts";
import { getMessages } from "../../lib/i18n/messages/index.ts";
import {
  tenantId,
  tenantName,
  withTenantTransaction,
} from "./signed-platform-fixture.mjs";

const plans = 51;

// The platform account-transition selector pages past 50 plans through the real signed portal, API and PostgreSQL.
export async function assertSignedTransitionPaging(t, resources, origin) {
  const { admin, browser, identity } = resources;
  const connectionId = randomUUID();
  const operationId = randomUUID();
  const secretRef = `secret://${tenantId}/connections/${connectionId}/meta`;
  await withTenantTransaction(admin, async (client) => {
    // Cancelled list rows only: the plan graph behind a review is outside this list contract.
    await client.query("SET LOCAL session_replication_role = replica");
    await client.query(
      `INSERT INTO connections (id, tenant_id, name, provider, engine, state, secret_reference)
       VALUES ($1, $2, 'Transition paging line', 'META', 'CLOUD_API', 'PAUSED', $3)`,
      [connectionId, tenantId, secretRef],
    );
    await client.query(
      `INSERT INTO connection_operations (id, tenant_id, connection_id, operation_type, idempotency_key, payload, requested_by_type, requested_by_id, request_id)
       VALUES ($1, $2, $3, 'PREVIEW_META_ACCOUNT_TRANSITION', $4, '{}', 'SYSTEM', 'transition-paging', 'transition-paging')`,
      [operationId, tenantId, connectionId, operationId],
    );
    // Pairs share a creation time, so the plan ID decides their order.
    await client.query(
      `INSERT INTO meta_account_transitions
        (id, tenant_id, source_account_id, initiating_connection_id, initiating_binding_id, requested_mode, target_currency, request_sha256,
         idempotency_key, initial_account_revision, initial_binding_revision, state, cancelled_at, current_observation_operation_id, created_at, updated_at)
       SELECT gen_random_uuid(), $1, gen_random_uuid(), $2, gen_random_uuid(), 'CUSTOMER', 'EUR', repeat('a', 64),
              'transition-paging-' || n, 1, 1, 'CANCELLED', '2026-11-30T00:00:00Z', $3,
              '2026-11-29T00:00:00Z'::timestamptz - (n / 2) * interval '1 minute', '2026-11-30T00:00:00Z'
       FROM generate_series(1, $4::int) AS sequence(n)`,
      [tenantId, connectionId, operationId, plans],
    );
  });

  const previousProfile = identity.profile;
  identity.profile = "platform";
  const operator = await browser.newContext();
  try {
    const orderQuery = await withTenantTransaction(admin, async (client) => {
      return client.query(
        `SELECT id FROM meta_account_transitions
         WHERE tenant_id = $1 AND transition_kind = 'CURRENCY'
         ORDER BY created_at DESC, id`,
        [tenantId],
      );
    });
    const expected = orderQuery.rows.map((row) => row.id);
    assert.equal(expected.length, plans);

    const signIn = await operator.newPage();
    await signIn.goto(`${origin}/platform`);
    await signIn.getByText(tenantName, { exact: true }).waitFor();
    await signIn.close();
    let scope;
    const listPath = `/operations/tenants/${tenantId}/meta/account-transitions`;
    for (const locale of ["en", "ar"]) {
      const label = "platform transition selector loads plan 51";
      await t.test(`${locale}: ${label}`, async () => {
        const copy = getMessages(locale);
        const storageState = await operator.storageState();
        const localized = await browser.newContext({
          locale: languageTag(locale),
          storageState,
        });
        try {
          const cookie = { name: "wasalx_locale", value: locale, url: origin };
          await localized.addCookies([cookie]);
          const page = await localized.newPage();
          const reads = [];
          page.on("request", (request) => {
            const url = new URL(request.url());
            if (!url.pathname.endsWith(listPath)) return;
            reads.push(url.searchParams.get("cursor"));
            scope = request.headers()["x-wasalx-platform-recovery-scope"];
          });
          await page.goto(`${origin}/platform#tenants`);
          await expect(page.locator("html")).toHaveAttribute("lang", locale);
          const dir = textDirection(locale);
          await expect(page.locator("html")).toHaveAttribute("dir", dir);
          const tenantText = page.getByText(tenantName, { exact: true });
          const row = page.getByRole("row").filter({ has: tenantText });
          const openOpts = {
            name: copy["platform.metaTransition.open"],
            exact: true,
          };
          await row.getByRole("button", openOpts).click();
          const titleOpts = {
            name: copy["platform.metaTransition.title"],
            exact: true,
          };
          const title = page.getByRole("heading", titleOpts);
          const dialog = page.getByRole("dialog").filter({ has: title });
          const planOpts = {
            name: copy["platform.metaTransition.plan"],
            exact: true,
          };
          const select = dialog.getByRole("combobox", planOpts);
          const options = select.locator("option:not([value=''])");
          const moreOpts = {
            name: copy["platform.metaTransition.more"],
            exact: true,
          };
          const more = dialog.getByRole("button", moreOpts);
          await expect(options).toHaveCount(50);
          await more.click();
          await expect(options).toHaveCount(plans);
          await expect(more).toHaveCount(0);
          const readValues = (items) => items.map((item) => item.value);
          const rendered = await options.evaluateAll(readValues);
          assert.deepEqual(rendered, expected);
          assert.deepEqual(reads, [null, expected[49]]);
          // A refresh keeps the later page listed.
          const refreshOpts = {
            name: copy["platform.metaTransition.refreshList"],
            exact: true,
          };
          await dialog.getByRole("button", refreshOpts).click();
          await expect.poll(() => reads.length).toBe(4);
          assert.deepEqual(reads, [null, expected[49], null, expected[49]]);
          await expect(options).toHaveCount(plans);
        } finally {
          await localized.close();
        }
      });
    }

    const httpCase = "signed platform transition list continues by cursor";
    await t.test(httpCase, async () => {
      const scopeMsg = "the browser sent its recovery scope";
      assert.match(scope ?? "", /^[a-f0-9]{64}$/u, scopeMsg);
      const endpoint = `${origin}/api/platform-console${listPath}`;
      const read = async (query, status = 200) => {
        const response = await operator.request.get(`${endpoint}${query}`, {
          headers: { "x-wasalx-platform-recovery-scope": scope },
          maxRedirects: 0,
        });
        assert.equal(response.status(), status, query);
        assert.equal(response.headers()["cache-control"], "no-store");
        return response.json();
      };
      const first = await read("");
      assert.equal(first.tenantId, tenantId);
      const firstIds = first.plans.map((plan) => plan.id);
      assert.deepEqual(firstIds, expected.slice(0, 50));
      assert.equal(first.nextCursor, expected[49]);
      const last = await read(`?cursor=${first.nextCursor}`);
      const lastIds = last.plans.map((plan) => plan.id);
      assert.deepEqual(lastIds, expected.slice(50));
      assert.equal(last.nextCursor, null);
      const badQueries = [
        "?cursor=bad",
        `?cursor=${expected[0]}&cursor=${expected[1]}`,
        `?requestKey=${expected[0]}`,
        `?cursor=${expected[0]}&limit=1`,
      ];
      for (const query of badQueries) {
        await read(query, 400);
      }
      await read(`?cursor=${randomUUID()}`, 404);
    });
  } finally {
    identity.profile = previousProfile;
    await operator.close();
    await withTenantTransaction(admin, async (client) => {
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query(
        `DELETE FROM meta_account_transitions
         WHERE tenant_id = $1 AND initiating_connection_id = $2`,
        [tenantId, connectionId],
      );
      await client.query(
        "DELETE FROM connection_operations WHERE tenant_id = $1 AND id = $2",
        [tenantId, operationId],
      );
      await client.query(
        "DELETE FROM connections WHERE tenant_id = $1 AND id = $2",
        [tenantId, connectionId],
      );
    });
  }
}
