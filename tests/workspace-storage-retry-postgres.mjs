import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

// Isolated upgrade case: two closures were already blocked before rollout.
// Exercise the platform role, including the old API signature, then roll back.
export async function verifyWorkspaceStorageRetry(admin, release) {
  const target = randomUUID();
  const sibling = randomUUID();
  const operator = "storage-retry-owner";
  const query = async (sql, values = []) =>
    (await admin.query(sql, values)).rows;
  const asTenant = (id) =>
    query("SELECT set_config('app.tenant_id',$1,true)", [id]);
  const status = async (id, ready) =>
    (
      await query(
        "SELECT app.operator_workspace_closure($1,$2,'inspect',$3) AS result",
        [id, operator, ready],
      )
    )[0].result.closure;
  const retry = async (ready, version = 5) =>
    (
      await query(
        "SELECT app.operator_change_workspace_closure($1,'RETRY',$2,$3,'retry',$4) AS result",
        [target, version, operator, ready],
      )
    )[0].result.closure;
  const reject = async (operation, code) => {
    await query("SAVEPOINT refusal");
    await assert.rejects(operation, { code });
    await query("ROLLBACK TO refusal");
    await query("RELEASE refusal");
  };
  const privacy = () =>
    query(
      `SELECT to_jsonb(r) AS request, to_jsonb(j) AS job FROM privacy_requests r
     JOIN privacy_jobs j ON j.tenant_id=r.tenant_id AND j.request_id=r.id
     WHERE r.tenant_id=$1 ORDER BY r.id`,
      [target],
    );
  await query("BEGIN");
  try {
    for (const id of [target, sibling]) {
      await asTenant(id);
      await query(
        "INSERT INTO tenants(id,name,slug,state) VALUES ($1,'Storage retry',$2,'SUSPENDED')",
        [id, `storage-${id.slice(0, 8)}`],
      );
      await query(
        `INSERT INTO provisioning_operations(tenant_id,action,status,spec,completed_at)
        VALUES ($1,'SUSPEND','SUSPENDED',$2,now())`,
        [id, { deployment: { release } }],
      );
      await query(
        `INSERT INTO workspace_closures(tenant_id,state,grace_days,reason,idempotency_key,requested_by,version,delete_after)
        VALUES ($1,'STORAGE_REMOVAL_BLOCKED',7,'Contract ended',$2,$3,5,now())`,
        [id, randomUUID(), operator],
      );
      await query(
        `UPDATE workspace_closures c
        SET delete_request_id=app.queue_workspace_closure_privacy(c,'DELETE','delete:'||c.id::text)
        WHERE c.tenant_id=$1`,
        [id],
      );
      await query(
        "UPDATE privacy_requests SET state='SUCCEEDED',completed_at=now() WHERE tenant_id=$1",
        [id],
      );
      await query(
        "UPDATE privacy_jobs SET state='SUCCEEDED',stage='DONE',completed_at=now() WHERE tenant_id=$1",
        [id],
      );
    }
    await asTenant(target);
    const before = await privacy();
    assert.equal(before.length, 1);
    await query("SET LOCAL ROLE wasalx_platform_operations_client");
    const other = await status(sibling, true);
    assert.equal(other.can_retry, true);
    const blocked = await status(target, false);
    assert.equal(blocked.can_retry, false);
    assert.equal(blocked.attention, "STORAGE_REMOVAL_BLOCKED");
    assert.equal(
      (
        await query(
          "SELECT app.operator_workspace_closure($1,$2,'legacy') AS result",
          [target, operator],
        )
      )[0].result.closure.can_retry,
      false,
    );
    await reject(() => retry(false), "55000");
    await reject(() => retry(null), "55000");
    await reject(() => retry(true, 4), "40001");
    assert.deepEqual(await status(target, false), blocked);

    for (const change of [
      "UPDATE tenants SET state='ACTIVE' WHERE id=$1",
      "UPDATE provisioning_operations SET action='PROVISION' WHERE tenant_id=$1",
      "UPDATE workspace_closures SET delete_request_id=gen_random_uuid() WHERE tenant_id=$1",
    ]) {
      await query("SAVEPOINT unproven");
      await query("RESET ROLE");
      await query(change, [target]);
      await query("SET LOCAL ROLE wasalx_platform_operations_client");
      assert.equal((await status(target, true)).can_retry, false);
      await reject(() => retry(true), "55000");
      await query("ROLLBACK TO unproven");
      await query("RELEASE unproven");
    }

    assert.equal((await status(target, true)).can_retry, true);
    const removing = await retry(true);
    assert.equal(removing.state, "REMOVING");
    assert.equal(removing.version, 6);
    assert.equal(removing.closed_at, null);
    assert.equal(removing.storage_removal, true);
    assert.equal(removing.can_retry, false);
    await reject(() => retry(true), "40001");
    await reject(() => retry(true, 6), "55000");
    assert.deepEqual(await status(sibling, true), other);
    const [pass] = await query(
      "SELECT app.advance_workspace_closures(20,false) AS result",
    );
    assert.deepEqual(pass.result, { advanced: 0, failed: 0, error_code: null });
    assert.deepEqual(await status(target, true), removing);
    await query("RESET ROLE");
    assert.deepEqual(await privacy(), before);
    assert.deepEqual(
      await query(
        `SELECT t.state,p.action,p.status FROM tenants t
      JOIN provisioning_operations p ON p.tenant_id=t.id WHERE t.id=$1`,
        [target],
      ),
      [{ state: "DELETING", action: "REMOVE", status: "REMOVE_PENDING" }],
    );
    const audit = await query(
      `SELECT 'tenant' AS source, actor_id AS actor, new_value->>'state' AS state FROM audit_events
        WHERE tenant_id=$1 AND action='workspace.closing_retried' AND request_id='retry'
      UNION ALL SELECT 'platform', operator_subject, safe_metadata->>'state' FROM platform_operations_audit_events
        WHERE target_id=$1::uuid::text AND action='workspace.closing_retried' AND request_id='retry' ORDER BY source`,
      [target],
    );
    assert.deepEqual(
      audit,
      ["platform", "tenant"].map((source) => ({
        source,
        actor: operator,
        state: "REMOVING",
      })),
    );
  } finally {
    await query("ROLLBACK");
  }
}
