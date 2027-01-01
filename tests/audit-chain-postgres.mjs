import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { verifyClosureAttribution, verifyPrivacyJobAudit } from "./privacy-job-audit-postgres.mjs";

/** Verifies both streams and proves a changed row is rejected by the verifier. */
export async function verifyAuditChains(adminUrl, appUrl, workerConfig) {
  const admin = new Client({ connectionString: adminUrl });
  const app = new Client({ connectionString: appUrl });
  const tenant = randomUUID();
  const otherTenant = randomUUID();
  const legacyEmail = `legacy-${tenant}@example.invalid`;
  await admin.connect();
  await app.connect();
  try {
    await admin.query("BEGIN");
    await admin.query(
      "INSERT INTO tenants(id,name,slug,state) VALUES($1::uuid,'Synthetic audit chain',$1::text,'ACTIVE')",
      [tenant],
    );
    await admin.query("SELECT set_config('app.tenant_id',$1,true)", [tenant]);
    await admin.query(
      `INSERT INTO audit_events(tenant_id,actor_type,actor_id,action,target_type,target_id,request_id)
      VALUES($1,'SYSTEM','chain-test','audit.chain_test','fixture','fixture','chain-request')`,
      [tenant],
    );
    await verifyClosureAttribution(admin, tenant);
    const good = (
      await admin.query("SELECT app.verify_audit_chain($1) AS result", [tenant])
    ).rows[0].result;
    assert.equal(good.valid, true);
    await admin.query("ALTER TABLE audit_events DISABLE TRIGGER USER");
    await admin.query(
      "UPDATE audit_events SET new_value=$2::jsonb WHERE tenant_id=$1",
      [tenant, JSON.stringify({ tampered: true })],
    );
    const bad = (
      await admin.query("SELECT app.verify_audit_chain($1) AS result", [tenant])
    ).rows[0].result;
    assert.equal(bad.valid, false);
    await admin.query("ROLLBACK");

    await app.query("SELECT set_config('app.tenant_id',$1,false)", [tenant]);
    const appResult = (
      await app.query("SELECT app.verify_audit_chain($1) AS result", [tenant])
    ).rows[0].result;
    assert.equal(appResult.valid, true);
    await assert.rejects(
      app.query("SELECT app.verify_audit_chain($1) AS result", [otherTenant]),
      (error) => error.code === "42501",
      "a tenant cannot verify another tenant's chain",
    );
    await app.query("SELECT set_config('app.tenant_id','',false)");
    await assert.rejects(
      app.query("SELECT app.verify_audit_chain($1) AS result", [tenant]),
      (error) => error.code === "42501",
      "verification fails closed without tenant context",
    );

    const beforeLegacy = (
      await admin.query(
        "SELECT count(*)::int AS count FROM platform_operations_audit_events WHERE action='access_request.submitted'",
      )
    ).rows[0].count;
    await app.query("SELECT app.submit_access_request($1,$2,$3,$4,$5,$6)", [
      "Legacy Synthetic",
      legacyEmail,
      "Example",
      "1-5",
      null,
      "en",
    ]);
    const legacyAudit = (
      await admin.query(
        `SELECT request_id,event_source FROM platform_operations_audit_events
         WHERE action='access_request.submitted' AND request_id LIKE 'legacy-access-request-%'`,
      )
    ).rows;
    assert.equal(legacyAudit.length, 1);
    assert.equal(legacyAudit[0].event_source, "public_api");
    assert.equal(
      (
        await admin.query(
          "SELECT count(*)::int AS count FROM platform_operations_audit_events WHERE action='access_request.submitted'",
        )
      ).rows[0].count,
      beforeLegacy + 1,
    );
    await admin.query("DELETE FROM access_requests WHERE email=$1", [
      legacyEmail,
    ]);
    await verifyPrivacyJobAudit(admin, app, workerConfig);
    return {
      privacy_job_audit: true,
      closure_attribution: true,
      tenant_chain: true,
      tamper_rejected: true,
      cross_tenant_denied: true,
      missing_tenant_denied: true,
      legacy_audited: true,
    };
  } finally {
    await admin.end();
    await app.end();
  }
}
