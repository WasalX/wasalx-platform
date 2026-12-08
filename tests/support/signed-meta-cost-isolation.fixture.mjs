import assert from "node:assert/strict";
import { createMetaStatementScenario } from "../meta-cost-statements-postgres.mjs";
import { syntheticMetaManagedRuntimeEvidence } from "../meta-managed-software-postgres.mjs";

// Tenant A's usage and published statement come from the actual P08/P10
// producers on the suite's PostgreSQL. Signed portal sessions then read every
// /api/meta-costs route as tenant A and as tenant B with A's identifiers.
const actor = "30000000-0000-4000-8000-000000000003";

export async function assertSignedMetaCostIsolation(
  t,
  { admin, browser, redis },
  origin,
  { portalSession, tenantId, scenario },
) {
  const signedAs = async (role, tenant, run) => {
    const membership = await admin.query(
      `INSERT INTO tenant_memberships (tenant_id,user_id,role) VALUES ($1,$2,$3)
       ON CONFLICT (tenant_id,user_id) DO UPDATE SET role=EXCLUDED.role`,
      [tenant, actor, role],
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
      await run((path) =>
        context.request.get(`${origin}${path}`, { maxRedirects: 0 }),
      );
    } finally {
      await context.close();
    }
  };

  const {
    rows: [{ role: restoreRole }],
  } = await admin.query(
    "SELECT role FROM tenant_memberships WHERE tenant_id=$1 AND user_id=$2",
    [tenantId, actor],
  );
  // The PostgreSQL integration runner admits synthetic recipients the same way.
  const priorAllowlist = process.env.WASALX_TEST_RECIPIENT_ALLOWLIST;
  process.env.WASALX_TEST_RECIPIENT_ALLOWLIST = "*";
  let f;
  try {
    f = await createMetaStatementScenario({
      ...scenario,
      runtimeEvidence: syntheticMetaManagedRuntimeEvidence(),
    });
    const effect = await f.deliver();
    const source = await f.reserve();
    await f.finish(source);
    const deliveryId = effect.job.id;
    const statementId = source.id;
    const query = new URLSearchParams({
      accountId: f.accountId,
      from: f.from,
      to: f.to,
    });
    const read = async (get, path, status = 200) => {
      const response = await get(path);
      assert.equal(response.status(), status, path);
      return response.text();
    };

    await t.test(
      "signed Meta cost reads return tenant A's own usage and statement",
      async () => {
        await signedAs("tenant_admin", f.tenantId, async (get) => {
          const accounts = JSON.parse(
            await read(get, "/api/meta-costs/accounts"),
          );
          assert.ok(accounts.some(({ id }) => id === f.accountId));
          const usage = JSON.parse(
            await read(get, `/api/meta-costs/usage?${query}`),
          );
          assert.equal(usage.complete, true);
          assert.ok(usage.rows.some((row) => row.deliveryId === deliveryId));
          assert.ok(
            (await read(get, `/api/meta-costs/export?${query}`)).includes(
              deliveryId,
            ),
          );
          const statements = JSON.parse(
            await read(get, `/api/meta-costs/statements?${query}`),
          );
          assert.ok(statements.some(({ id }) => id === statementId));
          const detail = JSON.parse(
            await read(get, `/api/meta-costs/statements/${statementId}`),
          );
          assert.equal(detail.id, statementId);
          assert.ok(
            (
              await read(get, `/api/meta-costs/statement-export?${query}`)
            ).includes(statementId),
          );
        });
      },
    );

    await t.test(
      "signed Meta cost reads never return tenant A's rows to tenant B",
      async () => {
        await signedAs("tenant_admin", tenantId, async (get) => {
          const accounts = await read(get, "/api/meta-costs/accounts");
          assert.equal(accounts.includes(f.accountId), false, "account leaked");
          const usage = await read(get, `/api/meta-costs/usage?${query}`);
          assert.deepEqual(JSON.parse(usage).rows, []);
          assert.equal(usage.includes(deliveryId), false, "usage leaked");
          const usageCsv = await read(get, `/api/meta-costs/export?${query}`);
          assert.equal(
            usageCsv.includes(deliveryId),
            false,
            "usage export leaked",
          );
          const statements = await read(
            get,
            `/api/meta-costs/statements?${query}`,
          );
          assert.deepEqual(JSON.parse(statements), []);
          const detail = await read(
            get,
            `/api/meta-costs/statements/${statementId}`,
            404,
          );
          assert.equal(
            detail.includes(f.accountId),
            false,
            "statement detail leaked",
          );
          const statementCsv = await read(
            get,
            `/api/meta-costs/statement-export?${query}`,
          );
          assert.equal(
            statementCsv.includes(statementId),
            false,
            "statement export leaked",
          );
        });
      },
    );
  } finally {
    if (priorAllowlist === undefined)
      delete process.env.WASALX_TEST_RECIPIENT_ALLOWLIST;
    else process.env.WASALX_TEST_RECIPIENT_ALLOWLIST = priorAllowlist;
    await admin.query(
      "UPDATE tenant_memberships SET role=$1 WHERE tenant_id=$2 AND user_id=$3",
      [restoreRole, tenantId, actor],
    );
    // Later journeys count the subject's workspaces, so leave tenant A again.
    if (f) {
      await admin.query("BEGIN");
      try {
        await admin.query("SELECT set_config('app.tenant_id',$1,true)", [
          f.tenantId,
        ]);
        await admin.query(
          "DELETE FROM tenant_memberships WHERE tenant_id=$1 AND user_id=$2",
          [f.tenantId, actor],
        );
        await admin.query("COMMIT");
      } catch (error) {
        await admin.query("ROLLBACK");
        throw error;
      }
    }
    await f?.close();
  }
}
