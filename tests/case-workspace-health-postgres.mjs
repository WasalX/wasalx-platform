import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { DatabaseService } from "../services/control-api/dist/database.service.js";
import { CaseWorkspaceHealthWorker } from "../services/control-api/dist/case-workspace-health.worker.js";
import { TenantHealthController } from "../services/control-api/dist/tenant-health.controller.js";

const previous = new Date("2000-01-01T00:00:00Z");
const config = { intervalSeconds: 60, staleAfterSeconds: 180 };
const fixtureOrigin = "https://workspace.example.test";

function instance() {
  return { tenant_id: randomUUID(), instance_id: randomUUID() };
}

function secretReference(value) {
  return `secret://tenants/${value.tenant_id}/zammad/service`;
}

async function seed(admin, value, state = "ACTIVE") {
  const { tenant_id: tenantId, instance_id: instanceId } = value;
  await admin.query("BEGIN");
  try {
    await admin.query("SELECT set_config('app.tenant_id', $1, true)", [
      tenantId,
    ]);
    await admin.query(
      "INSERT INTO tenants(id,name,slug,state) VALUES ($1,'Health fixture',$2,$3)",
      [tenantId, `health-${tenantId}`, state],
    );
    await admin.query(
      `INSERT INTO zammad_instances
      (id,tenant_id,base_url,version,state,database_reference,search_namespace,storage_prefix,
       service_secret_reference,privacy_secret_reference,last_healthy_at)
      VALUES ($1,$2,$3,'test','WORKING','fixture',$4,$5,$6,$7,$8)`,
      [
        instanceId,
        tenantId,
        fixtureOrigin,
        `wasalx_${tenantId.replaceAll("-", "")}`,
        `tenants/${tenantId}/`,
        secretReference(value),
        `secret://tenants/${tenantId}/zammad/privacy`,
        previous,
      ],
    );
    await admin.query("COMMIT");
  } catch (error) {
    await admin.query("ROLLBACK");
    throw error;
  }
}

export async function verifyCaseWorkspaceHealth(adminUrl, appUrl) {
  const priorUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = appUrl;
  let database;
  try {
    database = new DatabaseService();
  } finally {
    if (priorUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = priorUrl;
  }

  const admin = new Client({ connectionString: adminUrl });
  const originalFetch = globalThis.fetch;
  const firstProbe = Promise.withResolvers();
  const releaseProbe = Promise.withResolvers();
  const healthy = instance();
  const unhealthy = instance();
  const suspended = instance();
  const fixtureToken = (instanceId) => `fixture-token-${instanceId}`;
  let activeCheck;
  const seen = [];
  const resolved = [];
  const secrets = {
    async resolveApiToken(reference, owner) {
      const expected = `secret://tenants/${owner.tenantId}/zammad/service`;
      assert.equal(reference, expected);
      resolved.push(owner.instanceId);
      return fixtureToken(owner.instanceId);
    },
  };
  const worker = new CaseWorkspaceHealthWorker(database, secrets, config);
  const replica = new CaseWorkspaceHealthWorker(database, secrets, config);
  const controller = new TenantHealthController(database, config);
  const tenantHealth = async (value) =>
    (await controller.health({ principal: { tenantId: value.tenant_id } }))
      .zammad;
  const read = async (value) =>
    (
      await admin.query(
        `SELECT state, last_healthy_at, health_check_failed_at, health_check_lease_id
       FROM zammad_instances WHERE id=$1`,
        [value.instance_id],
      )
    ).rows[0];

  try {
    await admin.connect();
    await seed(admin, healthy);
    await seed(admin, unhealthy);
    await seed(admin, suspended, "SUSPENDED");
    const fixtureIds = new Set([
      healthy.instance_id,
      unhealthy.instance_id,
      suspended.instance_id,
    ]);
    const dueFixtureIds = [];
    let cursor = null;
    for (;;) {
      const due = await database.dueZammadHealthChecks(
        cursor,
        config.intervalSeconds,
        2,
      );
      for (const value of due) {
        if (fixtureIds.has(value.instance_id))
          dueFixtureIds.push(value.instance_id);
      }
      if (due.length < 2) break;
      cursor = due.at(-1).tenant_id;
    }
    assert.deepEqual(
      dueFixtureIds.sort(),
      [healthy.instance_id, unhealthy.instance_id].sort(),
    );
    assert.equal((await tenantHealth(healthy)).stale, true);

    globalThis.fetch = async (target, options) => {
      seen.push({ target: String(target), options });
      if (
        options.headers.authorization ===
        `Token token=${fixtureToken(healthy.instance_id)}`
      ) {
        firstProbe.resolve();
        await releaseProbe.promise;
      }
      // The second workspace deliberately returns the first workspace's proof.
      return Response.json({ ...healthy, package: { state: "installed" } });
    };
    activeCheck = worker.checkInstance(healthy);
    await Promise.race([
      firstProbe.promise,
      activeCheck.then(() => assert.fail("The worker never reached readiness")),
    ]);
    const leaseId = (await read(healthy)).health_check_lease_id;
    assert.ok(leaseId);
    await replica.checkInstance(healthy);
    assert.equal(seen.length, 1);
    assert.deepEqual(resolved, [healthy.instance_id]);
    assert.equal(
      seen[0].target,
      `${fixtureOrigin}/api/v1/wasalx/service/readiness`,
    );
    assert.equal(seen[0].options.redirect, "error");
    assert.ok(seen[0].options.signal instanceof AbortSignal);
    await database.withTenant(unhealthy.tenant_id, async (client) => {
      assert.equal(
        (
          await client.query("SELECT id FROM zammad_instances WHERE id=$1", [
            healthy.instance_id,
          ])
        ).rowCount,
        0,
      );
      assert.equal(
        (
          await client.query(
            "SELECT * FROM app.claim_zammad_health_check($1,$2,$3)",
            [healthy.instance_id, randomUUID(), config.intervalSeconds],
          )
        ).rowCount,
        0,
      );
      assert.equal(
        (
          await client.query(
            "SELECT app.complete_zammad_health_check($1,$2,true) AS completed",
            [healthy.instance_id, leaseId],
          )
        ).rows[0].completed,
        false,
      );
    });

    releaseProbe.resolve();
    await activeCheck;
    const refreshed = await read(healthy);
    assert.ok(refreshed.last_healthy_at > previous);
    assert.equal(refreshed.health_check_lease_id, null);
    assert.equal(refreshed.health_check_failed_at, null);
    assert.deepEqual(await tenantHealth(healthy), {
      state: "WORKING",
      last_healthy_at: refreshed.last_healthy_at,
      check_interval_seconds: config.intervalSeconds,
      stale_after_seconds: config.staleAfterSeconds,
      stale: false,
    });
    await worker.checkInstance(healthy);
    await worker.checkInstance(suspended);
    assert.equal(seen.length, 1);

    await worker.checkInstance(unhealthy);
    const failed = await read(unhealthy);
    assert.deepEqual(failed.last_healthy_at, previous);
    assert.ok(failed.health_check_failed_at > previous);
    assert.equal(failed.health_check_lease_id, null);
    assert.equal(failed.state, "WORKING");
    assert.equal((await tenantHealth(unhealthy)).state, "DEGRADED");
    await worker.checkInstance(unhealthy);
    assert.equal(seen.length, 2);
    assert.deepEqual(resolved, [healthy.instance_id, unhealthy.instance_id]);

    const expiredLease = randomUUID();
    await admin.query("BEGIN");
    try {
      await admin.query("SELECT set_config('app.tenant_id', $1, true)", [
        unhealthy.tenant_id,
      ]);
      await admin.query(
        `UPDATE zammad_instances SET health_check_started_at=$2,
           health_check_lease_id=$3, health_check_lease_expires_at=$2::timestamptz + interval '60 seconds'
         WHERE id=$1`,
        [unhealthy.instance_id, previous, expiredLease],
      );
      await admin.query("COMMIT");
    } catch (error) {
      await admin.query("ROLLBACK");
      throw error;
    }
    const [expired] = await database.rows(
      unhealthy.tenant_id,
      "SELECT app.complete_zammad_health_check($1,$2,true) AS completed",
      [unhealthy.instance_id, expiredLease],
    );
    assert.equal(expired.completed, false);

    globalThis.fetch = async () =>
      Response.json({ ...unhealthy, package: { state: "installed" } });
    await replica.checkInstance(unhealthy);
    assert.equal((await tenantHealth(unhealthy)).state, "WORKING");
    const recovered = await read(unhealthy);
    assert.ok(recovered.last_healthy_at > previous);
    assert.equal(recovered.health_check_failed_at, null);

    return {
      refresh: "passed",
      failure: "passed",
      lease: "passed",
      tenant_isolation: "passed",
    };
  } finally {
    releaseProbe.resolve();
    await activeCheck;
    globalThis.fetch = originalFetch;
    await Promise.all([admin.end(), database.onModuleDestroy()]);
  }
}
