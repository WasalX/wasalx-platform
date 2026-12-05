import assert from "node:assert/strict";
import { createMetaTransitionExecutionFixture } from "./meta-account-transition-execution-fixture-postgres.mjs";

const pageSize = 50;

/** The platform plan selector reaches plan 51 through a keyset cursor in the service's stable order. */
export async function verifyMetaTransitionListPaging(options) {
  const f = await createMetaTransitionExecutionFixture(options, {
    requestedMode: "CUSTOMER",
  });
  try {
    const id = await f.createPreview();
    const plan = await f.plan(id);
    await f.admin.query("BEGIN");
    try {
      const setTenant = "SELECT set_config('app.tenant_id', $1, true)";
      await f.admin.query(setTenant, [f.tenantId]);
      // Cancelled list rows beside the real preview; pairs share a creation time so the plan ID decides their order.
      await f.admin.query("SET LOCAL session_replication_role = replica");
      await f.admin.query(
        `INSERT INTO meta_account_transitions
          (id, tenant_id, source_account_id, initiating_connection_id, initiating_binding_id, requested_mode, target_currency, request_sha256,
           idempotency_key, initial_account_revision, initial_binding_revision, state, cancelled_at, current_observation_operation_id, created_at, updated_at)
         SELECT gen_random_uuid(), tenant_id, source_account_id, initiating_connection_id, initiating_binding_id, requested_mode, target_currency, request_sha256,
           'list-page-' || n, initial_account_revision, initial_binding_revision, 'CANCELLED', created_at, current_observation_operation_id,
           created_at - (n / 2) * interval '1 second', created_at
         FROM meta_account_transitions, generate_series(1, 50) AS sequence(n) WHERE tenant_id = $1 AND id = $2`,
        [f.tenantId, id],
      );
      await f.admin.query("COMMIT");
    } catch (error) {
      await f.admin.query("ROLLBACK");
      throw error;
    }
    const orderQuery = await f.admin.query(
      `SELECT id FROM meta_account_transitions
       WHERE tenant_id = $1 AND transition_kind = 'CURRENCY'
       ORDER BY created_at DESC, id`,
      [f.tenantId],
    );
    const expected = orderQuery.rows.map((row) => row.id);
    assert.equal(expected.length, 51);
    assert.equal(plan.id, id);
    const list = (cursor, tenant = f.tenantId, role = f.platform) => {
      const sql = "SELECT app.operator_meta_transition_list($1, $2) AS value";
      return f.sqlValue(role, sql, [tenant, cursor]);
    };
    const first = await list(null);
    assert.equal(first.tenantId, f.tenantId);
    const firstIds = first.plans.map((row) => row.id);
    assert.deepEqual(firstIds, expected.slice(0, pageSize));
    assert.equal(first.nextCursor, expected[pageSize - 1]);
    const last = await list(first.nextCursor);
    const lastIds = last.plans.map((row) => row.id);
    assert.deepEqual(lastIds, expected.slice(pageSize));
    assert.equal(last.nextCursor, null);
    assert.deepEqual((await list(expected.at(-1))).plans, []);
    const legacySql = "SELECT app.operator_meta_transition_list($1) AS value";
    const legacy = await f.sqlValue(f.platform, legacySql, [f.tenantId]);
    const legacyIds = legacy.plans.map((row) => row.id);
    const legacyMsg = "the one-argument list still serves older API instances";
    assert.deepEqual(legacyIds, expected.slice(0, pageSize), legacyMsg);
    const foreignMsg = "a plan from another workspace is not a cursor";
    await assert.rejects(
      () => list(first.nextCursor, f.foreignTenantId),
      (error) => error.code === "P0002",
      foreignMsg,
    );
    for (const role of [f.app, f.worker]) {
      await assert.rejects(
        () => list(null, f.tenantId, role),
        (error) => error.code === "42501",
      );
    }
    return { plans: expected.length, pages: 2 };
  } finally {
    await f.close();
  }
}
