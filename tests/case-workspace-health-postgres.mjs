import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { withFixtureTenant } from "./meta-routing-fixture.mjs";
import {
  AuditController,
  auditCsv,
} from "../services/control-api/dist/audit.controller.js";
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

async function seed(admin, value, state = "ACTIVE", checkedAt = previous) {
  const { tenant_id: tenantId, instance_id: instanceId } = value;
  await withFixtureTenant(admin, tenantId, async () => {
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
        checkedAt,
      ],
    );
  });
}

export async function rehearseCaseWorkspaceUpgrade(admin, migrations) {
  const [other, legacy] = [instance(), instance()].sort((a, b) =>
    a.tenant_id.localeCompare(b.tenant_id),
  );
  const column = async () =>
    (
      await admin.query(
        "SELECT 1 FROM pg_attribute WHERE attrelid='public.zammad_instances'::regclass AND attname='health_check_lease_id' AND NOT attisdropped",
      )
    ).rowCount;
  // The second migration adds this function, so it proves both files applied.
  const discovery = async () =>
    (
      await admin.query(
        "SELECT to_regprocedure('app.next_zammad_health_checks(uuid[],integer,integer)') IS NOT NULL AS present",
      )
    ).rows[0].present;
  assert.equal(await column(), 0);
  assert.equal(await discovery(), false);
  await seed(admin, legacy);
  await seed(admin, other, "ACTIVE", new Date("2001-01-01T00:00:00Z"));
  const snapshot = async () =>
    (
      await admin.query(
        "SELECT id,tenant_id,state,last_healthy_at FROM zammad_instances WHERE id=ANY($1) ORDER BY id",
        [[legacy.instance_id, other.instance_id]],
      )
    ).rows;
  const before = await snapshot();
  assert.equal(before.length, 2);
  await admin.query("BEGIN");
  try {
    for (const sql of migrations) await admin.query(sql);
    assert.equal(await column(), 1);
    assert.equal(await discovery(), true);
    assert.deepEqual(await snapshot(), before);
  } finally {
    await admin.query("ROLLBACK");
  }
  assert.equal(await column(), 0);
  assert.equal(await discovery(), false);
  assert.deepEqual(await snapshot(), before);
  return async (appUrl) => {
    assert.equal(await column(), 1);
    assert.equal(await discovery(), true);
    assert.deepEqual(await snapshot(), before);
    const runtime = new Client({ connectionString: appUrl });
    await runtime.connect();
    try {
      await runtime.query("BEGIN");
      await runtime.query("SELECT set_config('app.tenant_id', $1, true)", [
        legacy.tenant_id,
      ]);
      const visible = await runtime.query(
        "SELECT id,last_healthy_at FROM zammad_instances",
      );
      assert.deepEqual(visible.rows, [
        { id: legacy.instance_id, last_healthy_at: previous },
      ]);
      const due = await runtime.query(
        "SELECT * FROM app.next_zammad_health_checks($1,60,100)",
        [[]],
      );
      assert.deepEqual(
        due.rows.filter((row) =>
          [legacy.tenant_id, other.tenant_id].includes(row.tenant_id),
        ),
        [legacy, other],
      );
      const lease = randomUUID();
      const claim = (value) =>
        runtime.query("SELECT * FROM app.claim_zammad_health_check($1,$2,$3)", [
          value.instance_id,
          lease,
          config.intervalSeconds,
        ]);
      assert.equal((await claim(other)).rowCount, 0);
      assert.equal((await claim(legacy)).rowCount, 1);
      assert.equal((await claim(legacy)).rowCount, 0);
      const complete = (id) =>
        runtime
          .query(
            "SELECT app.complete_zammad_health_check($1,$2,false) AS completed",
            [legacy.instance_id, id],
          )
          .then((result) => result.rows[0].completed);
      assert.equal(await complete(randomUUID()), false);
      assert.equal(await complete(lease), true);
      assert.equal(await complete(lease), false);
      assert.deepEqual(
        (
          await runtime.query(
            "SELECT request_id FROM audit_events WHERE target_id=$1",
            [legacy.instance_id],
          )
        ).rows,
        [{ request_id: lease }],
      );
    } finally {
      await runtime.query("ROLLBACK");
      await runtime.end();
    }
    assert.deepEqual(await snapshot(), before);
    assert.equal(
      (
        await admin.query("SELECT 1 FROM audit_events WHERE target_id=$1", [
          legacy.instance_id,
        ])
      ).rowCount,
      0,
    );
    // The shared scheduler scenario enumerates every active tenant. Remove
    // only the two disposable upgrade fixtures after checking the rollback.
    for (const { tenant_id } of [legacy, other]) {
      await withFixtureTenant(admin, tenant_id, async () => {
        const removed = await admin.query(
          "DELETE FROM tenants WHERE id=$1 AND slug=$2",
          [tenant_id, `health-${tenant_id}`],
        );
        assert.equal(removed.rowCount, 1);
      });
    }
    assert.deepEqual(await snapshot(), []);
  };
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
    const excluded = [];
    for (;;) {
      const due = await database.dueZammadHealthChecks(
        excluded,
        config.intervalSeconds,
        2,
      );
      for (const value of due) {
        if (fixtureIds.has(value.instance_id))
          dueFixtureIds.push(value.instance_id);
      }
      if (due.length < 2) break;
      excluded.push(...due.map((row) => row.tenant_id));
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

    const transitions = (scope) =>
      database.rows(
        scope,
        `SELECT actor_type,action,target_type,target_id,previous_value,new_value,request_id
         FROM audit_events WHERE target_id=$1 ORDER BY created_at,id`,
        [unhealthy.instance_id],
      );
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

    const [failure] = await transitions(unhealthy.tenant_id);
    assert.ok(failure, "a failed probe must commit its transition");
    assert.deepEqual(await transitions(healthy.tenant_id), []);
    const event = (from, to, request_id) => ({
      actor_type: "SYSTEM",
      action: "workspace.health_changed",
      target_type: "zammad_instance",
      target_id: unhealthy.instance_id,
      previous_value: { state: from },
      new_value: { state: to },
      request_id,
    });
    assert.deepEqual(failure, event("WORKING", "DEGRADED", failure.request_id));
    const expiredLease = randomUUID();
    await withFixtureTenant(admin, unhealthy.tenant_id, async () => {
      await admin.query(
        `UPDATE zammad_instances SET health_check_started_at=$2,
           health_check_lease_id=$3, health_check_lease_expires_at=$2::timestamptz + interval '60 seconds'
         WHERE id=$1`,
        [unhealthy.instance_id, previous, expiredLease],
      );
    });
    const [expired] = await database.rows(
      unhealthy.tenant_id,
      "SELECT app.complete_zammad_health_check($1,$2,true) AS completed",
      [unhealthy.instance_id, expiredLease],
    );
    assert.equal(expired.completed, false);

    assert.deepEqual(await transitions(unhealthy.tenant_id), [failure]);
    // An actual second failure at a later interval is not a transition.
    await replica.checkInstance(unhealthy);
    assert.deepEqual(await transitions(unhealthy.tenant_id), [failure]);
    await withFixtureTenant(admin, unhealthy.tenant_id, async () => {
      await admin.query(
        "UPDATE zammad_instances SET health_check_started_at=$2 WHERE id=$1",
        [unhealthy.instance_id, previous],
      );
    });
    globalThis.fetch = async () =>
      Response.json({ ...unhealthy, package: { state: "installed" } });
    await replica.checkInstance(unhealthy);
    assert.equal((await tenantHealth(unhealthy)).state, "WORKING");
    const recovered = await read(unhealthy);
    assert.ok(recovered.last_healthy_at > previous);
    assert.equal(recovered.health_check_failed_at, null);
    const history = await transitions(unhealthy.tenant_id);
    assert.equal(history.length, 2);
    assert.notEqual(history[1].request_id, failure.request_id);
    assert.deepEqual(history, [
      failure,
      event("DEGRADED", "WORKING", history[1].request_id),
    ]);
    assert.deepEqual(await transitions(healthy.tenant_id), []);

    const audit = new AuditController(database);
    const listed = await audit.list(
      { principal: { tenantId: unhealthy.tenant_id } },
      undefined,
      undefined,
      undefined,
      unhealthy.instance_id,
    );
    assert.deepEqual(
      listed.map((row) => [
        row.action,
        row.target_type,
        row.previous_value.state,
        row.new_value.state,
      ]),
      [
        [
          "workspace.health_changed",
          "workspace_instance",
          "DEGRADED",
          "WORKING",
        ],
        [
          "workspace.health_changed",
          "workspace_instance",
          "WORKING",
          "DEGRADED",
        ],
      ],
    );
    assert.doesNotMatch(
      auditCsv(listed),
      /zammad|fixture-token|secret:|https:/iu,
    );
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
