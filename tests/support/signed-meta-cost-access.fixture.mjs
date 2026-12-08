import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

// Signed portal sessions against the real control API and PostgreSQL. The
// browser specs mock /api/meta-costs, so server authority is proven here.
const period = new URLSearchParams({
  from: "2026-10-01T00:00:00.000Z",
  to: "2026-11-01T00:00:00.000Z",
});

function routes(accountId, statementId) {
  const query = new URLSearchParams({
    accountId,
    ...Object.fromEntries(period),
  });
  return [
    {
      portal: "/api/meta-costs/accounts",
      control: "/v1/meta/costs/accounts",
      permission: "billing:read",
    },
    {
      portal: `/api/meta-costs/usage?${query}`,
      control: `/v1/meta/costs/usage?${query}`,
      permission: "billing:read",
    },
    {
      portal: `/api/meta-costs/export?${query}`,
      control: `/v1/meta/costs/export?${query}`,
      permission: "billing:export",
    },
    {
      portal: `/api/meta-costs/statements?${query}`,
      control: `/v1/meta/costs/statements?${query}`,
      permission: "billing:read",
    },
    {
      portal: `/api/meta-costs/statement-export?${query}`,
      control: `/v1/meta/costs/statements/export?${query}`,
      permission: "billing:export",
    },
    {
      portal: `/api/meta-costs/statements/${statementId}`,
      control: `/v1/meta/costs/statements/${statementId}`,
      permission: "billing:read",
    },
  ];
}

const actor = "30000000-0000-4000-8000-000000000003";

export async function assertSignedMetaCostAccess(
  t,
  { admin, browser, redis },
  origin,
  controlOrigin,
  { portalSession, readEffects, tenantId, foreignTenantId },
) {
  const withRole = async (role, run, tenant = tenantId) => {
    const membership = await admin.query(
      "UPDATE tenant_memberships SET role=$1 WHERE tenant_id=$2 AND user_id=$3",
      [role, tenant, actor],
    );
    assert.equal(membership.rowCount, 1);
    const context = await browser.newContext();
    try {
      const login = await context.request.get(
        `${origin}/auth/login?tenant_id=${tenant}&return_to=/app`,
      );
      assert.equal(login.status(), 200);
      const { value: session } = await portalSession(context, redis, origin);
      assert.equal(session.tenantId, tenant);
      assert.equal(session.role, role);
      await run({
        context,
        session,
        get: (path) =>
          context.request.get(`${origin}${path}`, { maxRedirects: 0 }),
      });
    } finally {
      await context.close();
    }
  };
  const foreignAccount = randomUUID();
  const {
    rows: [{ role: restoreRole }],
  } = await admin.query(
    "SELECT role FROM tenant_memberships WHERE tenant_id=$1 AND user_id=$2",
    [tenantId, actor],
  );
  await admin.query("BEGIN");
  try {
    await admin.query("SELECT set_config('app.tenant_id',$1,true)", [
      foreignTenantId,
    ]);
    await admin.query(
      "INSERT INTO meta_messaging_accounts(id,tenant_id,provider_account_id) VALUES($1,$2,'941700000001')",
      [foreignAccount, foreignTenantId],
    );
    await admin.query("COMMIT");
  } catch (error) {
    await admin.query("ROLLBACK");
    throw error;
  }

  try {
    for (const role of ["supervisor", "agent"]) {
      await t.test(
        `signed Meta cost reads and exports are denied to ${role} on every route`,
        async () => {
          await withRole(role, async ({ context, get, session }) => {
            const before = await readEffects();
            for (const route of routes(foreignAccount, randomUUID())) {
              const portal = await get(route.portal);
              assert.equal(portal.status(), 403, `${role} ${route.portal}`);
              assert.deepEqual(
                await portal.json(),
                { error: `Role ${role} lacks ${route.permission}` },
                route.portal,
              );
              // The control API enforces the same boundary without the portal in front.
              const direct = await context.request.get(
                `${controlOrigin}${route.control}`,
                {
                  headers: {
                    authorization: `Bearer ${session.accessToken}`,
                    "x-wasalx-tenant-id": tenantId,
                  },
                },
              );
              assert.equal(direct.status(), 403, `${role} ${route.control}`);
              assert.match(
                await direct.text(),
                new RegExp(`Missing permission ${route.permission}`, "u"),
                route.control,
              );
            }
            assert.deepEqual(
              await readEffects(),
              before,
              `${role} Meta cost denial wrote tenant state or audit`,
            );
          });
        },
      );
    }

    await t.test(
      "signed Meta cost reads stay inside the session tenant",
      async () => {
        // Positive control: the owning workspace sees its own account.
        await withRole(
          "tenant_owner",
          async ({ get }) => {
            const accounts = await get("/api/meta-costs/accounts");
            assert.equal(accounts.status(), 200);
            assert.ok(
              (await accounts.json()).some(({ id }) => id === foreignAccount),
            );
          },
          foreignTenantId,
        );

        await withRole("tenant_admin", async ({ get }) => {
          const accounts = await get("/api/meta-costs/accounts");
          assert.equal(accounts.status(), 200);
          assert.equal(
            accounts.headers()["cache-control"],
            "private, no-store",
          );
          const visible = await accounts.json();
          assert.ok(Array.isArray(visible));
          assert.equal(
            visible.some(({ id }) => id === foreignAccount),
            false,
            "foreign Meta account is listed",
          );

          const [, usage, usageExport, statements, statementExport] = routes(
            foreignAccount,
            randomUUID(),
          );
          const snapshot = await get(usage.portal);
          assert.equal(snapshot.status(), 200);
          const value = await snapshot.json();
          assert.equal(value.complete, true);
          assert.deepEqual(
            [value.selectedCount, value.rows, value.totals, value.coverage],
            [0, [], [], []],
          );

          const csv = await get(usageExport.portal);
          assert.equal(csv.status(), 200);
          assert.equal(
            (await csv.text()).trim().split(/\r?\n/u).length,
            1,
            "foreign usage export has rows",
          );

          const history = await get(statements.portal);
          assert.equal(history.status(), 200);
          assert.deepEqual(await history.json(), []);

          const historyCsv = await get(statementExport.portal);
          assert.equal(historyCsv.status(), 200);
          assert.equal(
            (await historyCsv.text()).trim().split(/\r?\n/u).length,
            1,
            "foreign statement export has rows",
          );

          const detail = await get(
            `/api/meta-costs/statements/${randomUUID()}`,
          );
          assert.equal(detail.status(), 404);
          assert.equal((await detail.text()).includes(foreignTenantId), false);
        });
      },
    );
  } finally {
    await admin.query(
      "UPDATE tenant_memberships SET role=$1 WHERE tenant_id=$2 AND user_id=$3",
      [restoreRole, tenantId, actor],
    );
  }
}
