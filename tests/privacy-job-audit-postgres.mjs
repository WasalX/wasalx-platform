import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { PrivacyRepository } from "../services/connector-worker/dist/services/connector-worker/src/privacy-repository.js";
import { AuditController } from "../services/control-api/dist/audit.controller.js";
import { withFixtureTenant } from "./meta-routing-fixture.mjs";

// Exercise the real dual writer inside the audit-chain scenario's rolled-back transaction.
export async function verifyClosureAttribution(admin, tenantId) {
  const operator = "synthetic-operator";
  const request = randomUUID();
  const id = randomUUID();
  const systemRequest = `workspace-closure:${id}`;
  await admin.query(
    `INSERT INTO workspace_closures (tenant_id,id,grace_days,reason,idempotency_key,requested_by)
     VALUES ($1,$2,7,'Private synthetic reason',$3,$4)`,
    [tenantId, id, request, operator],
  );
  await admin.query(
    `SELECT app.audit_workspace_closure(c,'workspace.closing_requested',c.requested_by,$2)
       FROM workspace_closures c WHERE id=$1`,
    [id, request],
  );
  await admin.query(
    `UPDATE workspace_closures SET state='GRACE',delete_after=now()+interval '7 days' WHERE id=$1`,
    [id],
  );
  await admin.query(
    `SELECT app.audit_workspace_closure(c,'workspace.grace_period_started',NULL,$2)
       FROM workspace_closures c WHERE id=$1`,
    [id, systemRequest],
  );
  const tenant = (
    await admin.query(
      `SELECT actor_type,actor_id,action,request_id,new_value AS details FROM audit_events
      WHERE tenant_id=$1 AND target_type='workspace' AND target_id=$1::uuid::text ORDER BY chain_seq`,
      [tenantId],
    )
  ).rows;
  const platform = (
    await admin.query(
      `SELECT operator_subject,action,request_id,safe_metadata AS details FROM platform_operations_audit_events
      WHERE target_type='workspace' AND target_id=$1 ORDER BY chain_seq`,
      [tenantId],
    )
  ).rows;
  assert.deepEqual(
    tenant.map(({ actor_type, actor_id, action, request_id }) => [
      actor_type,
      actor_id,
      action,
      request_id,
    ]),
    [
      ["PLATFORM_OPERATOR", operator, "workspace.closing_requested", request],
      [
        "SYSTEM",
        "workspace-closure",
        "workspace.grace_period_started",
        systemRequest,
      ],
    ],
  );
  assert.deepEqual(
    platform,
    tenant.map(({ action, request_id, details }, index) => ({
      operator_subject: index === 0 ? operator : "system:workspace-closure",
      action,
      request_id,
      details,
    })),
  );
  assert.deepEqual(
    tenant.map(({ details }) => [details.closure_id, details.state]),
    [
      [id, "EXPORTING"],
      [id, "GRACE"],
    ],
  );
  assert.doesNotMatch(JSON.stringify(platform), /Private synthetic reason/u);
  assert.equal(
    (await admin.query("SELECT app.verify_platform_audit_chain() AS chain"))
      .rows[0].chain.valid,
    true,
  );
}

async function seedExport(admin, tenantId, maxAttempts) {
  return withFixtureTenant(admin, tenantId, async () => {
    const { rows } = await admin.query(
      `WITH request AS (
         INSERT INTO privacy_requests
           (tenant_id,request_type,scope_type,scope_value,scope_sha256,disposition,idempotency_key,request_sha256,requested_by_operator)
         VALUES ($1,'EXPORT','TENANT',$1::uuid::text,repeat('a',64),'EXPORT_ONLY',$2,repeat('b',64),'synthetic-operator')
         RETURNING id
       )
       INSERT INTO privacy_jobs
         (tenant_id,request_id,job_type,scope_type,scope_value,disposition,idempotency_key,max_attempts)
       SELECT $1,id,'EXPORT','TENANT',$1::uuid::text,'EXPORT_ONLY',$2,$3 FROM request
       RETURNING id`,
      [tenantId, randomUUID(), maxAttempts],
    );
    return rows[0].id;
  });
}

export async function verifyPrivacyJobAudit(admin, app, workerConfig) {
  const repository = new PrivacyRepository(
    new Pool({ ...workerConfig, max: 1 }),
  );
  const tenant = randomUUID();
  const other = randomUUID();
  const rows = (tenantId, sql, values) =>
    withFixtureTenant(
      app,
      tenantId,
      async () => (await app.query(sql, values)).rows,
    );
  const audit = new AuditController({ rows });
  const list = async (tenantId, targetId, outcome, action) =>
    (
      await audit.list(
        { principal: { tenantId } },
        undefined,
        undefined,
        undefined,
        targetId,
        { action, targetType: "privacy_job", outcome },
      )
    ).map((entry) => entry.request_id);
  const claim = async (tenantId, expected) => {
    const lease = randomUUID();
    const jobs = await repository.claim(tenantId, lease);
    assert.deepEqual(
      jobs.map((job) => job.id),
      [expected],
    );
    return [jobs[0], lease];
  };
  try {
    for (const id of [tenant, other]) {
      await withFixtureTenant(admin, id, () =>
        admin.query(
          "INSERT INTO tenants(id,name,slug,state) VALUES ($1,'Synthetic audit jobs',$1::uuid::text,'ACTIVE')",
          [id],
        ),
      );
    }
    const first = await seedExport(admin, tenant, 2);
    const [job, lease] = await claim(tenant, first);
    const failure = {
      code: "MEDIA_STORAGE_HTTP",
      retryable: true,
      retryAt: "2000-01-01T00:00:00Z",
      safeError: "Synthetic private detail outside audit history",
    };
    assert.equal(await repository.fail(job, randomUUID(), failure), false);
    assert.equal(await repository.fail(job, lease, failure), true);
    const [retry, nextLease] = await claim(tenant, first);
    const summary = { normalizedMessages: 3 };
    assert.equal(await repository.complete(retry, nextLease, summary), true);
    assert.equal(await repository.complete(retry, nextLease, summary), true);

    const last = await seedExport(admin, tenant, 1);
    await claim(tenant, last);
    await withFixtureTenant(admin, tenant, () =>
      admin.query(
        "UPDATE privacy_jobs SET lease_expires_at=now()-interval '1 second' WHERE tenant_id=$1 AND id=$2",
        [tenant, last],
      ),
    );
    const foreign = await seedExport(admin, other, 1);
    const [foreignJob, foreignLease] = await claim(other, foreign);
    assert.equal(
      await repository.fail(foreignJob, foreignLease, {
        retryable: false,
        code: "PRIVACY_STORAGE_person@example.invalid",
        safeError: "Synthetic private detail",
      }),
      true,
    );
    assert.deepEqual(await repository.claim(tenant, randomUUID()), []);
    assert.deepEqual(await repository.claim(tenant, randomUUID()), []);
    const exhausted = "PRIVACY_ATTEMPTS_EXHAUSTED";
    assert.deepEqual(
      await rows(
        tenant,
        `SELECT j.state,j.error_code,r.state AS request_state,r.error_code AS request_code
         FROM privacy_jobs j JOIN privacy_requests r ON r.tenant_id=j.tenant_id AND r.id=j.request_id
        WHERE j.tenant_id=$1 AND j.id=$2`,
        [tenant, last],
      ),
      [
        {
          state: "FAILED_TERMINAL",
          error_code: exhausted,
          request_state: "FAILED_TERMINAL",
          request_code: exhausted,
        },
      ],
    );

    const attempts = (tenantId) =>
      rows(
        tenantId,
        `SELECT actor_type,actor_id,action,target_id,new_value,request_id,trace_id,outcome,failure_code,event_source
         FROM audit_events WHERE target_type='privacy_job' ORDER BY chain_seq`,
      );
    const event = (target, token, outcome, code, value) => ({
      actor_type: "SYSTEM",
      actor_id: "privacy-worker",
      target_id: target,
      event_source: "connector_worker",
      action:
        outcome === "FAILED" ? "privacy.job_failed" : "privacy.job_succeeded",
      request_id: `privacy:${target}:${token}`,
      trace_id: `privacy:${target}:${token}`,
      outcome,
      failure_code: code,
      new_value: value,
    });
    const failed = event(first, 1, "FAILED", failure.code, {
      code: failure.code,
      retryable: true,
      legal_hold: false,
    });
    const succeeded = event(first, 2, "SUCCESS", null, summary);
    const expired = event(last, "exhausted", "FAILED", exhausted, {
      code: exhausted,
      retryable: false,
    });
    assert.deepEqual(await attempts(tenant), [failed, succeeded, expired]);
    const fallback = "PRIVACY_UNEXPECTED_FAILURE";
    const rejected = event(foreign, 1, "FAILED", fallback, {
      code: fallback,
      retryable: false,
      legal_hold: false,
    });
    assert.deepEqual(await attempts(other), [rejected]);
    assert.deepEqual(
      (await list(tenant, undefined, "FAILED", failed.action)).sort(),
      [failed.request_id, expired.request_id].sort(),
    );
    assert.deepEqual(await list(tenant, first, "FAILED", failed.action), [
      failed.request_id,
    ]);
    assert.deepEqual(await list(tenant, first, "SUCCESS", succeeded.action), [
      succeeded.request_id,
    ]);
    assert.deepEqual(await list(tenant, first, "SUCCESS", failed.action), []);
    assert.deepEqual(await list(tenant, last, "FAILED", failed.action), [
      expired.request_id,
    ]);
    assert.deepEqual(await list(other, first, "FAILED", failed.action), []);
    assert.deepEqual(await list(other, foreign, "FAILED", failed.action), [
      rejected.request_id,
    ]);
    for (const id of [tenant, other]) {
      const [{ chain }] = await rows(
        id,
        "SELECT app.verify_audit_chain($1) AS chain",
        [id],
      );
      assert.equal(chain.valid, true);
      assert.ok(chain.entries >= (id === tenant ? 3 : 1));
    }
  } finally {
    await repository.close();
  }
}
