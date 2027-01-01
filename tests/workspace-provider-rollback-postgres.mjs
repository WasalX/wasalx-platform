import assert from "node:assert/strict";
import { WorkspaceProviderService } from "../services/workspace-provider/dist/service.js";
import { ProviderError } from "../services/workspace-provider/dist/types.js";

export async function verifyProviderRollback(
  runtime,
  store,
  workspaceA,
  workspaceB,
) {
  const a = { ...workspaceA, idempotency_key: "same-rollback-key" };
  const b = { ...workspaceB, idempotency_key: a.idempotency_key };
  async function scoped(input, run) {
    await runtime.query("BEGIN");
    try {
      await runtime.query("SELECT set_config('app.tenant_id',$1,true)", [
        input.tenant_id,
      ]);
      const result = await run();
      await runtime.query("COMMIT");
      return result;
    } catch (error) {
      await runtime.query("ROLLBACK");
      throw error;
    }
  }
  async function pending(input) {
    const claim = await store.claim(input);
    await store.fail(input, claim.token, "DENIED", true);
    return claim.token;
  }
  async function expire(input, attempts = 2) {
    const result = await scoped(input, () =>
      runtime.query(
        `UPDATE workspace_provider.operations
       SET claim_expires_at=statement_timestamp()-interval '1 second',rollback_max_attempts=$3
       WHERE tenant_id=$1 AND idempotency_key=$2 AND state='ROLLBACK_PENDING' AND claim_token IS NOT NULL`,
        [input.tenant_id, input.idempotency_key, attempts],
      ),
    );
    assert.equal(result.rowCount, 1);
  }
  async function contendThroughExpiry(input, token, check) {
    const key = [input.tenant_id, input.idempotency_key];
    const snapshot = async () =>
      (
        await runtime.query(
          `SELECT op.xmin,op.claim_token,
                (SELECT count(*) FROM workspace_provider.audit_events WHERE tenant_id=$1) AS audits
         FROM workspace_provider.operations op
         WHERE tenant_id=$1 AND idempotency_key=$2 FOR UPDATE OF op`,
          key,
        )
      ).rows;
    const expired = await scoped(input, async () => {
      const before = await snapshot();
      assert.equal(before[0].claim_token, token);
      // The worker sees a live lease but cannot acquire the operation lock.
      await check();
      assert.deepEqual(await snapshot(), before);
      const result = await runtime.query(
        `UPDATE workspace_provider.operations SET claim_expires_at=statement_timestamp()
         WHERE tenant_id=$1 AND idempotency_key=$2 AND claim_expires_at>clock_timestamp()`,
        key,
      );
      assert.equal(result.rowCount, 1);
      return snapshot();
    });
    await check();
    assert.deepEqual(await scoped(input, snapshot), expired);
  }
  async function expectState(input, state, attempts, event, code) {
    const result = await scoped(input, () =>
      runtime.query(
        `SELECT op.state,op.rollback_attempts,op.claim_token,op.claim_expires_at,
              ev.event_type,ev.safe_details->>'state' AS audited,ev.safe_details->>'code' AS code
       FROM workspace_provider.operations op JOIN workspace_provider.audit_events ev
         ON op.tenant_id=ev.tenant_id AND op.operation_id=ev.operation_id
       WHERE op.tenant_id=$1 AND op.idempotency_key=$2
         AND ev.safe_details->>'idempotency_key_sha256'=encode(sha256(convert_to(op.idempotency_key,'UTF8')),'hex')
       ORDER BY ev.event_id DESC LIMIT 1`,
        [input.tenant_id, input.idempotency_key],
      ),
    );
    assert.deepEqual(result.rows, [
      {
        state,
        rollback_attempts: attempts,
        claim_token: null,
        claim_expires_at: null,
        event_type: event,
        audited: state,
        code,
      },
    ]);
  }

  const privileges = await runtime.query(`
    SELECT current_user AS role, r.rolsuper, r.rolbypassrls, p.prosecdef,
      owner.rolname AS reader, owner.rolcanlogin, owner.rolbypassrls AS reader_bypass,
      pg_has_role(current_user,owner.oid,'MEMBER') AS member,
      has_function_privilege('public',p.oid,'EXECUTE') AS public_exec,
      has_function_privilege('wasalx_app',p.oid,'EXECUTE') AS app_exec,
      has_column_privilege(owner.oid,op.oid,'request_json','SELECT') AS payload,
      has_column_privilege(owner.oid,op.oid,'claim_token','SELECT') AS token,
      has_any_column_privilege(owner.oid,op.oid,'UPDATE') AS writer,
      op.relrowsecurity,op.relforcerowsecurity
    FROM pg_proc p JOIN pg_roles owner ON owner.oid=p.proowner,
      pg_roles r,pg_class op
    WHERE p.oid='workspace_provider.due_rollback_tenants(integer)'::regprocedure
      AND r.rolname=current_user AND op.oid='workspace_provider.operations'::regclass`);
  assert.deepEqual(privileges.rows, [
    {
      role: "wasalx_workspace_provider_runtime",
      rolsuper: false,
      rolbypassrls: false,
      prosecdef: true,
      reader: "wasalx_provider_rollback_reader",
      rolcanlogin: false,
      reader_bypass: false,
      member: false,
      public_exec: false,
      app_exec: false,
      payload: false,
      token: false,
      writer: false,
      relrowsecurity: true,
      relforcerowsecurity: true,
    },
  ]);
  for (const limit of [null, 0, 26]) {
    await assert.rejects(
      runtime.query(
        "SELECT * FROM workspace_provider.due_rollback_tenants($1)",
        [limit],
      ),
      { code: "22023" },
    );
    await assert.rejects(
      store.claimRollbackPending(limit),
      /Invalid rollback claim limit/u,
    );
  }

  const initial = await pending(a);
  await pending(b);
  assert.deepEqual(await store.claimRollbackPending(2), []);
  await expire(a);
  await expire(b);
  await assert.rejects(store.claim(a), { code: "OPERATION_IN_PROGRESS" });
  const due = await runtime.query(
    "SELECT * FROM workspace_provider.due_rollback_tenants(1)",
  );
  assert.deepEqual(due.rows, [{ tenant_id: a.tenant_id }]);
  await assert.rejects(
    runtime.query("SELECT * FROM workspace_provider.operations"),
    { code: "42501" },
  );

  // A competing connection holding the oldest operation must not stall B.
  const [taskB] = await scoped(a, async () => {
    await runtime.query(
      "SELECT 1 FROM workspace_provider.operations WHERE idempotency_key=$1 FOR UPDATE",
      [a.idempotency_key],
    );
    return store.claimRollbackPending(2);
  });
  assert.deepEqual(taskB.input, b);
  const claims = (
    await Promise.all([
      store.claimRollbackPending(1),
      store.claimRollbackPending(1),
    ])
  ).flat();
  assert.equal(claims.length, 1);
  const [taskA] = claims;
  assert.deepEqual(taskA.input, a);
  assert.notEqual(taskA.claimToken, initial);
  assert.deepEqual(await store.claimRollbackPending(25), []);

  const called = [];
  const rollback = async () => {
    called.push("rollback");
  };
  for (const [input, token] of [
    [a, initial],
    [a, taskB.claimToken],
    [b, taskA.claimToken],
    [{ ...a, operation_id: b.operation_id }, taskA.claimToken],
    [{ ...a, desired: b.desired }, taskA.claimToken],
    [{ ...a, fencing_token: 2 }, taskA.claimToken],
    [{ ...a, action: "suspend" }, taskA.claimToken],
  ]) {
    assert.equal(
      await store.rollbackIfAuthoritative(input, token, rollback),
      false,
    );
    await assert.rejects(store.failRollback(input, token, "WRONG"), {
      code: "CLAIM_LOST",
    });
  }
  await assert.rejects(store.release(a, taskA.claimToken, "WRONG"), {
    code: "CLAIM_LOST",
  });
  assert.deepEqual(called, []);
  assert.equal(
    await store.rollbackIfAuthoritative(a, taskA.claimToken, async () => {
      // The destructive callback must run while the fence is locked.
      await assert.rejects(
        scoped(a, () =>
          runtime.query(
            "SELECT 1 FROM workspace_provider.tenants WHERE tenant_id=$1 FOR UPDATE NOWAIT",
            [a.tenant_id],
          ),
        ),
        { code: "55P03" },
      );
      await rollback();
    }),
    true,
  );
  assert.equal(
    await store.rollbackIfAuthoritative(a, taskA.claimToken, rollback),
    false,
  );
  assert.deepEqual(called, ["rollback"]);
  await expectState(a, "ROLLED_BACK", 1, "ROLLED_BACK", null);
  await assert.rejects(store.claim(a), { code: "OPERATION_TERMINAL" });

  await store.failRollback(b, taskB.claimToken, "UNAVAILABLE");
  await expectState(
    b,
    "ROLLBACK_PENDING",
    1,
    "REPLAY_ROLLBACK_FAILED",
    "UNAVAILABLE",
  );
  const gateway = {
    async rollback(input) {
      called.push(input.tenant_id);
      throw new ProviderError(503, "UNAVAILABLE", "Unavailable.", true);
    },
  };
  const service = new WorkspaceProviderService(store, gateway);
  assert.equal(await service.replayRollbackOnce(1), 1);
  assert.deepEqual(called, ["rollback", b.tenant_id]);
  await expectState(b, "FAILED", 2, "REPLAY_ROLLBACK_FAILED", "UNAVAILABLE");
  await assert.rejects(store.claim(b), { code: "OPERATION_TERMINAL" });

  const expired = { ...a, idempotency_key: "lost-final-attempt" };
  await pending(expired);
  await expire(expired, 1);
  const [final] = await store.claimRollbackPending(1);
  await contendThroughExpiry(expired, final.claimToken, async () => {
    assert.equal(
      await store.rollbackIfAuthoritative(expired, final.claimToken, rollback),
      false,
    );
    await assert.rejects(
      store.failRollback(expired, final.claimToken, "WRONG"),
      {
        code: "CLAIM_LOST",
      },
    );
    assert.deepEqual(called, ["rollback", b.tenant_id]);
  });
  assert.equal(await service.replayRollbackOnce(1), 0);
  await expectState(
    expired,
    "FAILED",
    1,
    "REPLAY_ROLLBACK_FAILED",
    "ROLLBACK_LEASE_EXPIRED",
  );

  const corrupt = { ...b, idempotency_key: "foreign-payload" };
  await pending(corrupt);
  await expire(corrupt);
  await scoped(corrupt, () =>
    runtime.query(
      "UPDATE workspace_provider.operations SET request_json=$2 WHERE idempotency_key=$1",
      [corrupt.idempotency_key, { ...corrupt, desired: a.desired }],
    ),
  );
  assert.equal(await service.replayRollbackOnce(1), 0);
  await expectState(
    corrupt,
    "FAILED",
    1,
    "REPLAY_ROLLBACK_FAILED",
    "REQUEST_INVALID",
  );

  const stale = { ...a, idempotency_key: "outdated" };
  await pending(stale);
  await expire(stale);
  const [old] = await store.claimRollbackPending(1);
  const newer = { ...a, idempotency_key: "newer", fencing_token: 2 };
  const next = await store.claim(newer);
  assert.equal(
    await store.rollbackIfAuthoritative(stale, old.claimToken, rollback),
    false,
  );
  await assert.rejects(store.failRollback(stale, old.claimToken, "WRONG"), {
    code: "CLAIM_LOST",
  });
  const response = {
    status: "READY",
    tenant_id: newer.tenant_id,
    action: newer.action,
    idempotency_key: newer.idempotency_key,
    fencing_token: newer.fencing_token,
    evidence: {},
  };
  await assert.rejects(
    store.complete(newer, next.token, { ...response, tenant_id: b.tenant_id }),
    { code: "CLAIM_LOST" },
  );
  assert.equal(
    await store.rollbackIfAuthoritative(newer, next.token, rollback),
    false,
  );
  await assert.rejects(store.failRollback(newer, next.token, "WRONG"), {
    code: "CLAIM_LOST",
  });
  await contendThroughExpiry(newer, next.token, async () => {
    const lost = { code: "CLAIM_LOST" };
    await assert.rejects(store.complete(newer, next.token, response), lost);
    await assert.rejects(store.release(newer, next.token, "WRONG"), lost);
    await assert.rejects(store.fail(newer, next.token, "WRONG", true), lost);
  });
  assert.deepEqual(await store.claimRollbackPending(25), []);
  assert.deepEqual(called, ["rollback", b.tenant_id]);
}
