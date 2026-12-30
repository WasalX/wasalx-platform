import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client } from "pg";

/** Verifies both streams and proves a changed row is rejected by the verifier. */
export async function verifyAuditChains(adminUrl, appUrl) {
  const admin = new Client({ connectionString: adminUrl });
  const app = new Client({ connectionString: appUrl });
  const tenant = randomUUID();
  await admin.connect();
  await app.connect();
  try {
    await admin.query("BEGIN");
    await admin.query(
      "INSERT INTO tenants(id,name,slug,state) VALUES($1,'Synthetic audit chain',$1,'ACTIVE')",
      [tenant],
    );
    await admin.query("SELECT set_config('app.tenant_id',$1,true)", [tenant]);
    await admin.query(
      `INSERT INTO audit_events(tenant_id,actor_type,actor_id,action,target_type,target_id,request_id)
      VALUES($1,'SYSTEM','chain-test','audit.chain_test','fixture','fixture','chain-request')`,
      [tenant],
    );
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
    return { tenant_chain: true, tamper_rejected: true };
  } finally {
    await admin.end();
    await app.end();
  }
}
