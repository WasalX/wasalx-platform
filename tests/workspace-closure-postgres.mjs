import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client, Pool } from "pg";
import { PrivacyProcessor } from "../services/connector-worker/dist/services/connector-worker/src/privacy-processor.js";
import { PrivacyRepository } from "../services/connector-worker/dist/services/connector-worker/src/privacy-repository.js";

const owner = "closure-owner";
const newcomer = "closure-newcomer";

/** Operator roles and the whole closing of a workspace, on real functions and the real privacy worker. */
export async function verifyWorkspaceClosure({
  adminUrl,
  platformUrl,
  provisioningUrl,
  workerUrl,
}) {
  const admin = new Client({ connectionString: adminUrl });
  const platform = new Client({
    connectionString: platformUrl,
    options: "-c role=wasalx_platform_operations_client",
  });
  const provisioning = new Client({
    connectionString: provisioningUrl,
    options: "-c role=wasalx_provisioning_client",
  });
  const repository = new PrivacyRepository(
    new Pool({
      connectionString: workerUrl,
      options: "-c role=wasalx_connector_worker",
    }),
  );
  const objects = new Map();
  const processor = new PrivacyProcessor(
    repository,
    { resolve: async () => ({ token: "synthetic" }) },
    {
      put: async (key, bytes) => void objects.set(key, bytes),
      delete: async (key) => void objects.delete(key),
    },
  );
  const call = async (client, name, ...values) =>
    (
      await client.query(
        `SELECT app.${name}(${values.map((_, index) => `$${index + 1}`).join(",")}) AS result`,
        values,
      )
    ).rows[0].result;
  const refused = async (promise, code) => {
    await assert.rejects(promise, (error) => error.code === code);
    // The error arrives before the refused statement lets go of its row locks, and a closing step skips locked rows.
    await Promise.all(
      [platform, provisioning].map((client) => client.query("SELECT 1")),
    );
  };
  const asTenant = async (tenantId, sql, values = []) => {
    await admin.query("BEGIN");
    try {
      await admin.query("SELECT set_config('app.tenant_id',$1,true)", [
        tenantId,
      ]);
      const result = await admin.query(sql, values);
      await admin.query("COMMIT");
      return result.rows;
    } catch (error) {
      await admin.query("ROLLBACK");
      throw error;
    }
  };
  // Each pass handles every closing, so one call is one minute of the service.
  const advance = async () => {
    const result = await call(platform, "advance_workspace_closures");
    assert.equal(
      result.failed,
      0,
      `Closing step failed with ${result.error_code}`,
    );
    return result.advanced;
  };
  // The worker takes a few jobs per pass and adds its own maintenance job.
  const drain = async (tenantId) => {
    while ((await processor.drainTenant(tenantId)).claimed > 0);
  };
  const closureOf = async (tenantId) =>
    (await call(platform, "operator_workspace_closure", tenantId, owner, "r"))
      .closure;

  await Promise.all([
    admin.connect(),
    platform.connect(),
    provisioning.connect(),
  ]);
  try {
    await verifyRoles({ admin, platform, call, refused });
    await verifySendingStop({ admin, repository, call });

    const tenantId = await seedWorkspace(asTenant);
    const other = await seedWorkspace(asTenant);
    for (const id of [tenantId, other]) {
      await asTenant(
        id,
        `INSERT INTO tenant_settings (tenant_id,contact_email) VALUES ($1,'help@example.test')
         ON CONFLICT (tenant_id) DO UPDATE SET contact_email=EXCLUDED.contact_email`,
        [id],
      );
      await asTenant(
        id,
        "INSERT INTO workspace_logos (tenant_id,image,sha256) VALUES ($1,'\\x01',repeat('a',64))",
        [id],
      );
    }
    const presentation = async (id) =>
      (
        await asTenant(
          id,
          `SELECT contact_email,(SELECT count(*)::int FROM workspace_logos WHERE tenant_id=$1) AS logos
             FROM tenant_settings WHERE tenant_id=$1`,
          [id],
        )
      )[0];
    const slug = `closure-${tenantId.slice(0, 8)}`;
    const key = randomUUID();
    const close = (requestKey = key, confirmation = slug, days = 7) =>
      call(
        platform,
        "operator_close_workspace",
        tenantId,
        confirmation,
        days,
        "Contract ended",
        requestKey,
        owner,
        "close",
      );

    await refused(close(key, "another-workspace"), "22023");
    const requested = (await close()).closure;
    assert.equal(requested.state, "EXPORTING");
    assert.equal(
      (await close()).closure.id,
      requested.id,
      "The same request closes once",
    );
    await refused(close(key, slug, 8), "23505");
    await refused(close(randomUUID()), "23505");
    assert.equal(
      await advance(),
      0,
      "Nothing moves before the export is ready",
    );

    await drain(tenantId);
    assert.equal(objects.size, 1);
    assert.equal(await advance(), 1);
    const grace = await closureOf(tenantId);
    assert.equal(grace.state, "GRACE");
    assert.equal(
      grace.export_ready_until,
      grace.delete_after,
      "The export stays available for the whole grace period",
    );
    assert.ok(Date.parse(grace.delete_after) - Date.now() > 6.9 * 86_400_000);
    assert.equal(
      await advance(),
      0,
      "Nothing is deleted during the grace period",
    );

    // Cancelling keeps everything and allows a new closing later.
    const change = (action, version) =>
      call(
        platform,
        "operator_change_workspace_closure",
        tenantId,
        action,
        version,
        owner,
        "change",
      );
    await refused(change("CANCEL", grace.version - 1), "40001");
    assert.equal(
      (await change("CANCEL", grace.version)).closure.state,
      "CANCELLED",
    );
    assert.equal(await closureOf(tenantId), null);
    assert.equal(
      (
        await asTenant(tenantId, "SELECT state FROM tenants WHERE id=$1", [
          tenantId,
        ])
      )[0].state,
      "ACTIVE",
    );

    await close(randomUUID());
    await drain(tenantId);
    await advance();
    const expire = () =>
      asTenant(
        tenantId,
        "UPDATE workspace_closures SET delete_after=now() WHERE tenant_id=$1 AND state='GRACE'",
        [tenantId],
      );
    await expire();

    // A legal hold stops the erasure even after the grace period.
    const [{ id: userId }] = await asTenant(
      tenantId,
      "SELECT user_id AS id FROM tenant_memberships WHERE tenant_id=$1",
      [tenantId],
    );
    const [hold] = await asTenant(
      tenantId,
      `INSERT INTO privacy_legal_holds (tenant_id,scope_type,scope_value,scope_sha256,reason,created_by)
       VALUES ($1::uuid,'TENANT',($1::uuid)::text,repeat('a',64),'Synthetic hold',$2) RETURNING id`,
      [tenantId, userId],
    );
    assert.equal(await advance(), 0);
    assert.equal((await closureOf(tenantId)).attention, "LEGAL_HOLD");
    await asTenant(
      tenantId,
      "UPDATE privacy_legal_holds SET state='RELEASED',released_by=$2,released_at=now() WHERE id=$1",
      [hold.id, userId],
    );

    const admitted = async () =>
      (
        await asTenant(
          tenantId,
          "SELECT app.lock_current_active_tenant_for_event_admission() AS open",
        )
      )[0].open;
    assert.equal(await admitted(), true);
    assert.equal(await advance(), 1);
    const deleting = await closureOf(tenantId);
    assert.equal(deleting.state, "DELETING");
    assert.equal(
      await admitted(),
      false,
      "No new message enters once erasure starts",
    );
    await refused(change("CANCEL", deleting.version), "55000");

    await drain(tenantId);
    assert.equal(objects.size, 0, "The erasure removes the exports too");
    assert.equal(await advance(), 1);
    assert.equal((await closureOf(tenantId)).state, "STOPPING");

    const lease = randomUUID();
    const tasks = (
      await provisioning.query(
        "SELECT app.claim_tenant_provisioning_tasks($1,25) AS task",
        [lease],
      )
    ).rows;
    const task = tasks
      .map((row) => row.task)
      .find((row) => row.tenantId === tenantId);
    assert.equal(task.action, "SUSPEND");
    assert.equal(
      await call(
        provisioning,
        "complete_tenant_suspension",
        tenantId,
        lease,
        task.fencingToken,
        JSON.stringify({
          suspended: true,
          credentials_disabled: true,
          workloads_scaled_to_zero: true,
          ingress_disabled: true,
          suspended_at: new Date().toISOString(),
        }),
      ),
      true,
    );
    const resume = () =>
      call(
        provisioning,
        "operator_resume_tenant",
        tenantId,
        randomUUID(),
        "b".repeat(64),
        owner,
        "Mistake",
        "resume",
      );
    await refused(resume(), "55000");
    assert.equal(await advance(), 1);
    const closed = await closureOf(tenantId);
    assert.equal(closed.state, "CLOSED");
    assert.ok(closed.closed_at);
    assert.deepEqual(await presentation(tenantId), {
      contact_email: null,
      logos: 0,
    });
    assert.deepEqual(await presentation(other), {
      contact_email: "help@example.test",
      logos: 1,
    });
    await refused(resume(), "55000");
    assert.equal(await advance(), 0);

    const actions = (
      await asTenant(
        tenantId,
        "SELECT action FROM audit_events WHERE tenant_id=$1 AND action LIKE 'workspace.%' ORDER BY created_at,id",
        [tenantId],
      )
    ).map(({ action }) => action);
    assert.deepEqual([...new Set(actions)].sort(), [
      "workspace.closed",
      "workspace.closing_cancelled",
      "workspace.closing_requested",
      "workspace.data_deleted",
      "workspace.deletion_started",
      "workspace.grace_period_started",
    ]);

    assert.equal(
      (
        await asTenant(other, "SELECT state FROM tenants WHERE id=$1", [other])
      )[0].state,
      "ACTIVE",
    );
    assert.equal(
      await closureOf(other),
      null,
      "The other workspace is untouched",
    );
    return { actions: actions.length };
  } finally {
    await Promise.all([
      admin.end(),
      platform.end(),
      provisioning.end(),
      repository.close(),
    ]);
  }
}

/** The worker sees the operators' stop and its end. */
async function verifySendingStop({ admin, repository, call }) {
  const sendingEnabled = async () =>
    (
      await repository.pool.query(
        "SELECT app.platform_sending_enabled() AS enabled",
      )
    ).rows[0].enabled;
  for (const enabled of [false, true]) {
    const { version } = await call(admin, "get_waha_platform_outbound_control");
    await call(
      admin,
      "set_waha_platform_outbound_control",
      version,
      enabled,
      owner,
      "Synthetic check",
      "sending",
    );
    assert.equal(await sendingEnabled(), enabled);
  }
}

async function verifyRoles({ admin, platform, call, refused }) {
  await admin.query("DELETE FROM platform_operators");
  const signIn = (subject, namedOwner = false) =>
    call(
      platform,
      "resolve_platform_operator",
      subject,
      `${subject}@example.invalid`,
      subject,
      namedOwner,
      "sign-in",
    );
  assert.deepEqual(
    await signIn(newcomer),
    [],
    "Signing in first does not make an owner",
  );
  assert.deepEqual(
    await signIn(owner, true),
    ["platform_owner"],
    "The named operator becomes the owner",
  );
  assert.deepEqual(
    await signIn(newcomer, true),
    [],
    "Naming someone else changes nothing once there is an owner",
  );
  const setRoles = (subject, version, roles, actor) =>
    call(
      platform,
      "operator_set_platform_operator_roles",
      subject,
      version,
      roles,
      actor,
      "roles",
    );
  await refused(setRoles(newcomer, 1, ["platform_owner"], newcomer), "42501");
  await refused(setRoles(owner, 2, ["viewer"], owner), "55000");
  assert.equal(
    (await setRoles(newcomer, 1, ["support", "finance"], owner)).version,
    2,
  );
  await refused(setRoles(newcomer, 1, ["viewer"], owner), "40001");
  assert.deepEqual(await signIn(newcomer), ["support", "finance"]);
  const page = await call(
    platform,
    "operator_list_platform_operators",
    owner,
    "list",
    null,
    1,
  );
  assert.equal(page.items.length, 1);
  const next = await call(
    platform,
    "operator_list_platform_operators",
    owner,
    "list",
    page.next_cursor,
    1,
  );
  assert.equal(next.next_cursor, null);
  assert.notEqual(next.items[0].subject, page.items[0].subject);
  await refused(platform.query("SELECT * FROM platform_operators"), "42501");
}

const syntheticRelease = {
  packageVersion: "1.0.0",
  packageSha256: "a".repeat(64),
  images: Object.fromEntries(
    ["zammad", "configurator", "nginx", "redis", "memcached"].map((name) => [
      name,
      `registry.example.test/${name}@sha256:${"b".repeat(64)}`,
    ]),
  ),
};
const releasePackage = {
  package_version: syntheticRelease.packageVersion,
  package_sha256: syntheticRelease.packageSha256,
};

async function seedWorkspace(asTenant) {
  const tenantId = randomUUID();
  const userId = randomUUID();
  const short = tenantId.slice(0, 8);
  await asTenant(
    tenantId,
    "INSERT INTO tenants (id,name,slug,state) VALUES ($1,'Closing workspace',$2,'ACTIVE')",
    [tenantId, `closure-${short}`],
  );
  await asTenant(
    tenantId,
    "INSERT INTO users (id,oidc_subject,email,display_name) VALUES ($1,$2,$3,'Synthetic owner')",
    [userId, `closure-${userId}`, `${short}@example.invalid`],
  );
  await asTenant(
    tenantId,
    "INSERT INTO tenant_memberships (tenant_id,user_id,role) VALUES ($1,$2,'tenant_owner')",
    [tenantId, userId],
  );
  await asTenant(
    tenantId,
    `INSERT INTO zammad_instances (tenant_id,base_url,version,state,database_reference,search_namespace,storage_prefix,
       service_secret_reference,privacy_secret_reference,last_healthy_at)
     VALUES ($1::uuid,$2,'7.0.1','WORKING',$3,$3,$3||'/','secret://tenants/'||$1::uuid::text||'/zammad/service',
       'secret://tenants/'||$1::uuid::text||'/zammad/privacy',now())`,
    [tenantId, `https://${short}.example.invalid`, `closure-${short}`],
  );
  await asTenant(
    tenantId,
    `INSERT INTO provisioning_operations (tenant_id,status,action,spec,step_results,completed_at)
     VALUES ($1,'COMPLETE','PROVISION',$2::jsonb,$3::jsonb,now())`,
    [
      tenantId,
      JSON.stringify({ deployment: { release: syntheticRelease } }),
      JSON.stringify({
        zammad: {
          runtime_image: syntheticRelease.images.zammad,
          ...releasePackage,
        },
        package: releasePackage,
      }),
    ],
  );
  return tenantId;
}
