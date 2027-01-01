import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client, Pool } from "pg";
import { PrivacyProcessor } from "../services/connector-worker/dist/services/connector-worker/src/privacy-processor.js";
import { PrivacyRepository } from "../services/connector-worker/dist/services/connector-worker/src/privacy-repository.js";
import { WorkspaceClosureService } from "../services/control-api/dist/workspace-closure.service.js";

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
  const advance = async (removeStorage = true) => {
    const result = await call(
      platform,
      "advance_workspace_closures",
      20,
      removeStorage,
    );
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
    for (const id of [tenantId, other]) await seedGroupDetails(asTenant, id);
    const groupDetails = async (id) =>
      asTenant(id, "SELECT note FROM group_details WHERE tenant_id=$1", [id]);
    const groupNotes = async (id) =>
      (
        await asTenant(
          id,
          "SELECT body FROM group_notes WHERE tenant_id=$1 ORDER BY body",
          [id],
        )
      ).map((row) => row.body);
    const presentation = async (id) =>
      (
        await asTenant(
          id,
          `SELECT contact_email,(SELECT count(*)::int FROM workspace_logos WHERE tenant_id=$1) AS logos
             FROM tenant_settings WHERE tenant_id=$1`,
          [id],
        )
      )[0];
    const alerts = async (id) =>
      (
        await asTenant(
          id,
          `SELECT action,dedupe_key,params FROM notification_events
            WHERE tenant_id=$1 AND kind='workspace.closing' ORDER BY id`,
          [id],
        )
      ).map((row) => [row.action, row.dedupe_key, row.params]);
    const slug = `closure-${tenantId.slice(0, 8)}`;
    await seedCompanySignIn(asTenant, tenantId);
    await seedCompanySignIn(asTenant, other);
    const signIns = companySignInRemoval(admin);
    await signIns.tick();
    assert.deepEqual(signIns.removed, [], "Open workspaces keep their sign-in");
    await signIns.refusesOpenWorkspace(tenantId);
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
    const [bytes] = objects.values();
    const exported = JSON.parse(new TextDecoder().decode(bytes)).local;
    const [exportedGroup] = exported.groupDetails;
    assert.equal(exportedGroup.group_name, "Closing group");
    assert.deepEqual(exportedGroup.tags, ["VIP"]);
    assert.equal(exportedGroup.note, "Private group note");
    // The worker also ran the daily cleanup: a note leaves with the group's messages, unless a legal hold keeps the group.
    assert.deepEqual(await groupNotes(tenantId), [
      "Kept by a legal hold",
      "Recent note",
    ]);
    const recent = exported.groupNotes.find(
      (item) => item.body === "Recent note",
    );
    assert.equal(recent.author_name, "Synthetic writer");
    assert.equal(
      recent.whatsapp_group_id,
      exportedGroup.whatsapp_group_id,
      "The export holds the notes too",
    );
    await asTenant(
      tenantId,
      `UPDATE privacy_legal_holds SET state='RELEASED',released_at=now(),released_by=created_by
        WHERE tenant_id=$1 AND scope_type='WHATSAPP_GROUP'`,
      [tenantId],
    );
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

    const raised = [
      "RAISE",
      requested.id,
      { date: new Date(grace.delete_after).toISOString().slice(0, 10) },
    ];
    assert.deepEqual(await alerts(tenantId), [raised], "Staff are told once");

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
    assert.deepEqual(await alerts(tenantId), [
      raised,
      ["RESOLVE", requested.id, {}],
    ]);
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
    await asTenant(
      tenantId,
      `WITH seeded AS (
       INSERT INTO mailbox_oauth_grants(tenant_id,actor_id,instance_id,mailbox_id,grant_id,generation,binding_digest,sealed_grant,expires_at,retain_until)
       SELECT tenant_id,$2,id,'42',gen_random_uuid(),1,sha256(id::text::bytea),'synthetic',now()+interval '1 hour',now()+interval '1 day'
       FROM zammad_instances WHERE tenant_id=$1 RETURNING tenant_id,actor_id,instance_id,binding_digest)
       INSERT INTO mailbox_oauth_attempts(tenant_id,actor_id,instance_id,binding_digest,state_digest,issued_at,expires_at,sealed_state)
       SELECT tenant_id,actor_id,instance_id,binding_digest,repeat('a',43),date_trunc('second',now()),date_trunc('second',now())+interval '5 minutes','synthetic' FROM seeded`,
      [tenantId, userId],
    );
    await asTenant(
      tenantId,
      `INSERT INTO mailbox_oauth_slots(tenant_id,instance_id,mailbox_id,retain_until)
       SELECT tenant_id,id,'42',now()+interval '1 day' FROM zammad_instances WHERE tenant_id=$1`,
      [tenantId],
    );
    const credentials = () =>
      asTenant(
        tenantId,
        `SELECT 1 FROM mailbox_oauth_grants WHERE tenant_id=$1
         UNION ALL SELECT 1 FROM mailbox_oauth_attempts WHERE tenant_id=$1
         UNION ALL SELECT 1 FROM mailbox_oauth_slots WHERE tenant_id=$1`,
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
    assert.deepEqual(await groupDetails(tenantId), []);
    assert.equal((await groupDetails(other)).length, 1);
    assert.deepEqual(await groupNotes(tenantId), []);
    assert.equal((await groupNotes(other)).length, 3);
    assert.equal((await credentials()).length, 3);
    assert.equal(await advance(), 1);
    assert.equal((await closureOf(tenantId)).state, "STOPPING");
    assert.deepEqual(await credentials(), []);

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
    // Check the already-enabled path, then exercise the default and later enablement.
    await platform.query("BEGIN");
    assert.equal(await advance(), 1);
    assert.equal((await closureOf(tenantId)).state, "REMOVING");
    await platform.query("ROLLBACK");

    assert.deepEqual(await call(platform, "advance_workspace_closures"), {
      advanced: 1,
      failed: 0,
      error_code: null,
    });
    const blocked = await closureOf(tenantId);
    assert.equal(blocked.deletion_state, "SUCCEEDED");
    assert.equal(blocked.state, "STORAGE_REMOVAL_BLOCKED");
    assert.deepEqual(await credentials(), []);
    assert.equal(blocked.attention, "STORAGE_REMOVAL_BLOCKED");
    assert.equal(blocked.storage_removal, false);
    assert.equal(blocked.closed_at, null);
    await refused(resume(), "55000");
    assert.equal(await advance(false), 0);
    assert.deepEqual(await closureOf(tenantId), blocked);

    // Exercise manual retry on the real erased and suspended workspace, then
    // roll back so the same blocked record also proves automatic recovery.
    assert.equal(blocked.can_retry, false);
    const retryStorage = (ready) =>
      call(
        platform,
        "operator_change_workspace_closure",
        tenantId,
        "RETRY",
        blocked.version,
        owner,
        "retry-storage",
        ready,
      );
    await refused(retryStorage(false), "55000");
    await platform.query("BEGIN");
    try {
      const { closure: queued } = await retryStorage(true);
      assert.equal(queued.state, "REMOVING");
      assert.equal(queued.version, blocked.version + 1);
      assert.equal(queued.deletion_state, "SUCCEEDED");
      assert.equal(queued.closed_at, null);
      assert.equal(await advance(), 0, "Retry still needs removal evidence");
    } finally {
      await platform.query("ROLLBACK");
    }
    assert.deepEqual(await closureOf(tenantId), blocked);
    await refused(resume(), "55000");

    assert.equal(await advance(), 1);
    const removing = await closureOf(tenantId);
    assert.equal(removing.state, "REMOVING");
    assert.equal(removing.storage_removal, true);
    assert.equal(removing.closed_at, null);
    await refused(resume(), "55000");
    assert.equal(await advance(), 0, "Closed only once the storage is gone");

    const claimRemoval = async () => {
      const removalLease = randomUUID();
      const { rows } = await provisioning.query(
        "SELECT app.claim_tenant_provisioning_tasks($1,25) AS task",
        [removalLease],
      );
      return {
        lease: removalLease,
        ...rows.map((row) => row.task).find((row) => row.tenantId === tenantId),
      };
    };
    const failed = await claimRemoval();
    assert.equal(failed.action, "REMOVE");
    assert.notEqual(failed.operationId, task.operationId);
    assert.equal(
      await call(
        provisioning,
        "fail_tenant_provisioning_task",
        tenantId,
        failed.lease,
        failed.fencingToken,
        false,
        "SYNTHETIC",
        "Synthetic failure",
        null,
      ),
      true,
    );
    assert.equal((await closureOf(tenantId)).attention, "REMOVE_FAILED");
    assert.equal(
      (
        await call(
          provisioning,
          "operator_retry_tenant_provisioning",
          tenantId,
          randomUUID(),
          "c".repeat(64),
          owner,
          "retry",
        )
      ).status,
      "REMOVE_PENDING",
    );
    const removal = await claimRemoval();
    const removed = (evidence, fence = removal.fencingToken) =>
      call(
        provisioning,
        "complete_tenant_removal",
        tenantId,
        removal.lease,
        fence,
        JSON.stringify(evidence),
      );
    const evidence = {
      removed: true,
      volumes_removed: true,
      removed_at: new Date().toISOString(),
    };
    await refused(removed({ ...evidence, volumes_removed: false }), "22023");
    await refused(
      removed({ ...evidence, removed_at: "2020-01-01T00:00:00Z" }),
      "22023",
    );
    assert.equal(await removed(evidence, failed.fencingToken), false);
    assert.equal(
      await advance(),
      0,
      "Rejected evidence cannot close the workspace",
    );
    assert.equal(await removed(evidence), true);
    assert.equal(await removed(evidence), false, "The lease was consumed");
    assert.equal(await advance(), 1);
    const closed = await closureOf(tenantId);
    assert.equal(closed.state, "CLOSED");
    assert.equal(closed.storage_removal, true);
    assert.equal(closed.deletion_state, "SUCCEEDED");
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

    // The identity provider is down once, so the next pass finds the workspace again.
    const signInRows = async (id) =>
      (
        await asTenant(
          id,
          `SELECT (SELECT count(*) FROM tenant_sign_in_providers WHERE tenant_id=$1)::int AS providers,
             (SELECT count(*) FROM tenant_sign_in_domains WHERE tenant_id=$1)::int AS domains`,
          [id],
        )
      )[0];
    signIns.down = true;
    await signIns.tick();
    assert.deepEqual(await signInRows(tenantId), { providers: 1, domains: 1 });
    signIns.down = false;
    await signIns.tick();
    await signIns.tick();
    assert.deepEqual(signIns.removed, [`ws-${tenantId}`]);
    assert.deepEqual(await signInRows(tenantId), { providers: 0, domains: 0 });
    assert.deepEqual(await signInRows(other), { providers: 1, domains: 1 });
    assert.equal(
      (
        await asTenant(
          tenantId,
          "SELECT 1 FROM audit_events WHERE tenant_id=$1 AND action='settings.company_sign_in_removed'",
          [tenantId],
        )
      ).length,
      1,
    );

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
      "workspace.storage_removal_blocked",
      "workspace.turned_off",
    ]);
    for (const action of [
      "workspace.storage_removal_blocked",
      "workspace.closed",
    ]) {
      assert.equal(
        actions.filter((value) => value === action).length,
        1,
        action,
      );
    }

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
    assert.deepEqual(await alerts(other), []);
    assert.deepEqual(
      (await alerts(tenantId)).map(([action]) => action),
      ["RAISE", "RESOLVE", "RAISE", "RESOLVE"],
      "The alert ends when the deletion starts",
    );
    await verifyExportParts({
      admin,
      platform,
      call,
      asTenant,
      drain,
      advance,
      closureOf,
      objects,
    });
    const cancelledExports = await verifyCancelledExports({
      platform,
      call,
      refused,
      asTenant,
      repository,
      drain,
      closureOf,
      advance,
    });
    return { actions: actions.length, cancelledExports };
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

/** A workspace over the single-file limits is exported in parts that miss and repeat nothing. */
async function verifyExportParts({
  admin,
  platform,
  call,
  asTenant,
  drain,
  advance,
  closureOf,
  objects,
}) {
  const tenantId = await seedWorkspace(asTenant);
  const expected = { messages: 4_100, tickets: 230 };
  await admin.query("BEGIN");
  // Synthetic rows without their provider events, connection and group.
  await admin.query("SET LOCAL session_replication_role=replica");
  await admin.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId]);
  await admin.query(
    `INSERT INTO normalized_messages (tenant_id,event_inbox_id,connection_id,external_message_id,external_group_id,
       external_participant_id,message_text,provider_timestamp,provider_metadata,processing_status)
     SELECT $1,gen_random_uuid(),$1,'part-message-'||n,'part-group','part-person','Synthetic '||n,
       now()-make_interval(secs=>n%7),'{}','COMPLETE' FROM generate_series(1,$2::integer) n`,
    [tenantId, expected.messages],
  );
  await admin.query(
    `INSERT INTO case_correlations (tenant_id,group_binding_id,normalized_reference,zammad_ticket_id,zammad_ticket_number,state)
     SELECT $1,$1,'PART'||n,(n+900)::text,(n+900)::text,'OPEN' FROM generate_series(1,$2::integer) n`,
    [tenantId, expected.tickets],
  );
  await admin.query("COMMIT");

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    const { operation, native_id: id } = JSON.parse(init.body);
    return Response.json(operation === "READ_TICKET" ? { id: Number(id) } : []);
  };
  objects.clear();
  try {
    await call(
      platform,
      "operator_close_workspace",
      tenantId,
      `closure-${tenantId.slice(0, 8)}`,
      7,
      "Contract ended",
      randomUUID(),
      owner,
      "close",
    );
    await drain(tenantId);
  } finally {
    globalThis.fetch = originalFetch;
  }
  const parts = [...objects.values()].map((bytes) =>
    JSON.parse(new TextDecoder().decode(bytes)),
  );
  assert.deepEqual(
    parts.map(({ part }) => part),
    [
      { number: 1, last: false },
      { number: 2, last: false },
      { number: 3, last: true },
    ],
  );
  const messages = parts.flatMap(({ local }) =>
    local.messages.map(({ id }) => id),
  );
  const tickets = parts.flatMap(({ zammad }) =>
    zammad.tickets.map(({ ticket }) => ticket.id),
  );
  assert.equal(messages.length, expected.messages);
  assert.equal(new Set(messages).size, expected.messages);
  assert.equal(tickets.length, expected.tickets);
  assert.equal(new Set(tickets).size, expected.tickets);

  assert.equal(await advance(), 1);
  const grace = await closureOf(tenantId);
  assert.equal(grace.state, "GRACE");
  assert.equal(grace.export_parts, 3);
  const files = () =>
    asTenant(
      tenantId,
      "SELECT expires_at,downloaded_at FROM privacy_export_artifacts WHERE tenant_id=$1",
      [tenantId],
    );
  for (const file of await files())
    assert.equal(
      new Date(file.expires_at).getTime(),
      Date.parse(grace.delete_after),
      "Every part stays for the whole grace period",
    );

  await asTenant(
    tenantId,
    `UPDATE privacy_export_artifacts SET downloaded_at=now() WHERE id IN
    (SELECT id FROM privacy_export_artifacts WHERE tenant_id=$1 LIMIT 2)`,
    [tenantId],
  );
  assert.equal(
    (await closureOf(tenantId)).export_downloaded_at,
    null,
    "Downloaded means every part",
  );
  await asTenant(
    tenantId,
    "UPDATE privacy_export_artifacts SET downloaded_at=now() WHERE tenant_id=$1",
    [tenantId],
  );
  assert.ok((await closureOf(tenantId)).export_downloaded_at);

  await call(
    platform,
    "operator_change_workspace_closure",
    tenantId,
    "CANCEL",
    grace.version,
    owner,
    "change",
  );
  for (const file of await files())
    assert.ok(
      new Date(file.expires_at).getTime() <
        Date.parse(grace.delete_after) - 86_400_000,
      "Cancelling shortens every part",
    );
}

/** Exercise the real worker write on each side of the cancellation commit. */
async function verifyCancelledExports({
  platform,
  call,
  refused,
  asTenant,
  repository,
  drain,
  closureOf,
  advance,
}) {
  const open = async (id) =>
    (
      await call(
        platform,
        "operator_close_workspace",
        id,
        `closure-${id.slice(0, 8)}`,
        7,
        "Contract ended",
        randomUUID(),
        owner,
        "close",
      )
    ).closure;
  const change = async (id, action, version) =>
    (
      await call(
        platform,
        "operator_change_workspace_closure",
        id,
        action,
        version,
        owner,
        "change",
      )
    ).closure;
  const policy = (id, hours) =>
    asTenant(
      id,
      "UPDATE retention_policies SET export_ttl_hours=$2 WHERE tenant_id=$1",
      [id, hours],
    );
  const files = (id, closing, hours) =>
    asTenant(
      id,
      `SELECT part.part_number, request.state, file.object_key,
            file.expires_at=closure.updated_at+make_interval(hours=>$3) AS exact_expiry,
            file.expires_at>now() AS available
       FROM workspace_closures closure
       JOIN privacy_export_parts latest ON latest.tenant_id=closure.tenant_id AND latest.request_id=closure.export_request_id
       JOIN privacy_export_parts part ON part.tenant_id=latest.tenant_id AND part.export_id=latest.export_id
       JOIN privacy_requests request ON request.tenant_id=part.tenant_id AND request.id=part.request_id
       LEFT JOIN privacy_export_artifacts file ON file.tenant_id=part.tenant_id AND file.request_id=part.request_id
      WHERE closure.tenant_id=$1 AND closure.id=$2 AND closure.state='CANCELLED'
      ORDER BY part.part_number`,
      [id, closing.id, hours],
    );

  // Cancellation can precede even the first claim. A subsequent policy change
  // must not start another download window when the queue drains.
  const queued = await seedWorkspace(asTenant);
  await policy(queued, 3);
  const first = await open(queued);
  assert.equal(first.export_state, "QUEUED");
  await change(queued, "CANCEL", first.version);
  await policy(queued, 48);
  await drain(queued);
  const queuedFiles = await files(queued, first, 3);
  assert.equal(queuedFiles.length, 1);
  assert.equal(queuedFiles[0].state, "SUCCEEDED");
  assert.equal(
    queuedFiles[0].exact_expiry,
    true,
    "Late upload uses the original cancellation deadline",
  );

  // An ordinary export in this same workspace keeps the normal policy.
  await asTenant(
    queued,
    `WITH request AS (
       INSERT INTO privacy_requests (tenant_id,request_type,scope_type,scope_value,scope_sha256,
         disposition,idempotency_key,request_sha256,requested_by)
       SELECT tenant_id,'EXPORT','TENANT',tenant_id::text,repeat('a',64),
         'EXPORT_ONLY','ordinary-export',repeat('b',64),user_id FROM tenant_memberships WHERE tenant_id=$1
       RETURNING tenant_id,id,request_type,scope_type,scope_value,disposition
     )
     INSERT INTO privacy_jobs (tenant_id,request_id,job_type,scope_type,scope_value,disposition,idempotency_key)
     SELECT tenant_id,id,request_type,scope_type,scope_value,disposition,'request:'||id::text FROM request`,
    [queued],
  );
  await drain(queued);
  assert.deepEqual(
    await asTenant(
      queued,
      `SELECT request.state,file.expires_at=file.created_at+interval '48 hours' AS ordinary_expiry
       FROM privacy_requests request JOIN privacy_export_artifacts file
         ON file.tenant_id=request.tenant_id AND file.request_id=request.id
      WHERE request.tenant_id=$1 AND request.idempotency_key='ordinary-export'`,
      [queued],
    ),
    [{ state: "SUCCEEDED", ordinary_expiry: true }],
  );

  const id = await seedWorkspace(asTenant);
  const closing = await open(id);
  const claim = async (number) => {
    const lease = randomUUID();
    const [job] = await repository.claim(id, lease);
    assert.equal(job.exportPart.number, number);
    await repository.discover(job, lease);
    const objectKey = `tenants/${id}/privacy-exports/${job.requestId}-${job.fencingToken}.json`;
    await repository.reserveArtifactUpload(job, lease, objectKey);
    return {
      job,
      lease,
      objectKey,
      persist: () =>
        repository.persistArtifact(job, lease, {
          objectKey,
          sha256: "c".repeat(64),
          byteSize: 2,
          nextCursors: { messages: "more" },
        }),
      complete: async () => {
        const summary = await repository.finalize(job, lease);
        assert.equal(await repository.complete(job, lease, summary), true);
      },
    };
  };

  // First file committed while active. The real continuation queues part two.
  const completed = await claim(1);
  await completed.persist();
  await completed.complete();
  assert.equal((await closureOf(id)).export_parts, 2);
  assert.deepEqual(
    await asTenant(
      id,
      "SELECT expires_at=created_at+interval '90 days' AS temporary FROM privacy_export_artifacts WHERE tenant_id=$1",
      [id],
    ),
    [{ temporary: true }],
  );

  const snapshots = () =>
    asTenant(
      id,
      `SELECT id,requested_by,requested_by_operator,received_at::text,due_days,due_day_source,due_at::text,
            due_at=received_at+make_interval(days=>due_days) AS original_window
       FROM privacy_requests WHERE tenant_id=$1 ORDER BY id`,
      [id],
    );
  const admitted = await snapshots();
  assert.equal(admitted.length, 2);
  for (const request of admitted) {
    assert.equal(request.requested_by, null);
    assert.equal(request.requested_by_operator, owner);
    assert.equal(request.due_day_source, "LEGACY_DEFAULT");
    assert.equal(request.due_days, 30);
    assert.equal(request.original_window, true);
  }

  const failedLease = randomUUID();
  const [failed] = await repository.claim(id, failedLease);
  assert.equal(failed.exportPart.number, 2);
  assert.equal(
    await repository.fail(failed, failedLease, {
      retryable: false,
      code: "SYNTHETIC",
      safeError: "Synthetic failure",
    }),
    true,
  );
  assert.equal((await closureOf(id)).can_retry, true);
  const retried = await change(id, "RETRY", closing.version);
  assert.equal(retried.export_state, "QUEUED");
  assert.equal(retried.version, closing.version + 1);
  await refused(change(id, "CANCEL", closing.version), "40001");
  assert.deepEqual(await closureOf(id), retried);

  const uploading = await claim(2);
  assert.equal(uploading.job.requestId, failed.requestId);
  await policy(id, 5);
  await platform.query("BEGIN");
  try {
    const cancelled = await change(id, "CANCEL", retried.version);
    assert.equal(cancelled.state, "CANCELLED");
    assert.equal(cancelled.export_state, "RUNNING");
    // A second connection cannot pass the worker's lock until this commits.
    assert.deepEqual(
      await asTenant(
        id,
        "SELECT pg_try_advisory_xact_lock(hashtextextended('privacy:'||$1::text,0)) AS acquired",
        [id],
      ),
      [{ acquired: false }],
    );
    await platform.query("COMMIT");
  } catch (error) {
    await platform.query("ROLLBACK");
    throw error;
  }
  await policy(id, 72);
  const saved = await uploading.persist();
  const both = await files(id, closing, 5);
  assert.deepEqual(
    both.map((file) => [
      file.part_number,
      file.state,
      file.exact_expiry,
      file.object_key,
    ]),
    [
      [1, "SUCCEEDED", true, completed.objectKey],
      [2, "RUNNING", true, uploading.objectKey],
    ],
  );
  await assert.rejects(
    uploading.persist(),
    /Export upload cleanup intent is unavailable/u,
  );

  // A crash after persistence can leave the worker replacing an expired file
  // with a new fenced key. It must not restore access or lose cleanup intent.
  await asTenant(
    id,
    "UPDATE privacy_export_artifacts SET expires_at=now()-interval '1 hour' WHERE tenant_id=$1 AND id=$2",
    [id, saved.id],
  );
  assert.equal(
    await repository.fail(uploading.job, uploading.lease, {
      retryable: true,
      code: "SYNTHETIC",
      safeError: "Synthetic failure",
      retryAt: "2020-01-01T00:00:00Z",
    }),
    true,
  );
  const replacement = await claim(2);
  assert.notEqual(replacement.objectKey, uploading.objectKey);
  const rewritten = await replacement.persist();
  assert.equal(rewritten.id, saved.id);
  await replacement.complete();
  assert.deepEqual(
    await asTenant(
      id,
      "SELECT object_key,state FROM privacy_object_cleanup WHERE tenant_id=$1",
      [id],
    ),
    [{ object_key: uploading.objectKey, state: "PENDING" }],
  );
  const finished = await files(id, closing, 5);
  assert.deepEqual(
    finished.map((file) => [
      file.part_number,
      file.state,
      file.available,
      file.object_key,
    ]),
    [
      [1, "SUCCEEDED", true, completed.objectKey],
      [2, "SUCCEEDED", false, replacement.objectKey],
    ],
  );
  assert.equal(finished[0].exact_expiry, true);
  assert.deepEqual(
    await snapshots(),
    admitted,
    "No continuation or snapshot changes after cancellation",
  );
  assert.equal(await closureOf(id), null);
  assert.equal(await advance(), 0);
  assert.deepEqual(await files(queued, first, 3), queuedFiles);
  return { queued: queuedFiles.length, multipart: finished.length };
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

async function seedCompanySignIn(asTenant, tenantId) {
  await asTenant(
    tenantId,
    `INSERT INTO tenant_sign_in_providers (tenant_id,name,issuer,client_id,updated_by)
     SELECT $1,'Synthetic company','https://identity.example.invalid','wasalx',user_id
       FROM tenant_memberships WHERE tenant_id=$1`,
    [tenantId],
  );
  await asTenant(
    tenantId,
    `INSERT INTO tenant_sign_in_domains (tenant_id,domain,verification_code,verified_at,created_by)
     SELECT $1,$2,$3,now(),user_id FROM tenant_memberships WHERE tenant_id=$1`,
    [
      tenantId,
      `${tenantId.slice(0, 8)}.example.invalid`,
      tenantId.replaceAll("-", ""),
    ],
  );
}

/** The closing service with real database functions and an identity provider that can be down. */
function companySignInRemoval(admin) {
  const asApp = async (sql, values) => {
    await admin.query("SET ROLE wasalx_app");
    try {
      return (await admin.query(sql, values)).rows;
    } finally {
      await admin.query("RESET ROLE");
    }
  };
  const forget = (tenantId) =>
    asApp("SELECT app.forget_closed_company_sign_in($1)", [tenantId]);
  const removed = [];
  const state = {
    down: false,
    removed,
    tick: () => service.tick(),
    refusesOpenWorkspace: (tenantId) =>
      assert.rejects(forget(tenantId), (error) => error.code === "55000"),
  };
  const service = new WorkspaceClosureService(
    { advanceWorkspaceClosures: async () => ({ failed: 0 }) },
    {
      closedCompanySignIns: async () =>
        (await asApp("SELECT app.closed_company_sign_ins() AS id")).map(
          ({ id }) => id,
        ),
      forgetClosedCompanySignIn: forget,
    },
    {
      enabled: true,
      remove: async (alias) => {
        if (state.down) throw new Error("The identity provider is down");
        removed.push(alias);
      },
    },
  );
  return state;
}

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

async function seedGroupDetails(asTenant, tenantId) {
  const connectionId = randomUUID();
  const groupId = randomUUID();
  await asTenant(
    tenantId,
    "INSERT INTO connections (id,tenant_id,name,provider,engine,state,secret_reference) VALUES ($1,$2,'Closing number','WAHA','GOWS','WORKING',$3)",
    [
      connectionId,
      tenantId,
      `secret://${tenantId}/connections/${connectionId}/waha`,
    ],
  );
  await asTenant(
    tenantId,
    "INSERT INTO whatsapp_groups (id,tenant_id,connection_id,external_group_id,display_name) VALUES ($1,$2,$3,$4,'Closing group')",
    [groupId, tenantId, connectionId, `${groupId}@g.us`],
  );
  await asTenant(
    tenantId,
    "INSERT INTO group_details (tenant_id,whatsapp_group_id,tags,note) VALUES ($1,$2,'{VIP}','Private group note')",
    [tenantId, groupId],
  );

  const heldGroupId = randomUUID();
  await asTenant(
    tenantId,
    "INSERT INTO whatsapp_groups (id,tenant_id,connection_id,external_group_id,display_name) VALUES ($1,$2,$3,$4,'Held group')",
    [heldGroupId, tenantId, connectionId, `${heldGroupId}@g.us`],
  );
  for (const [id, body, days] of [
    [groupId, "Recent note", 1],
    [groupId, "Expired note", 31],
    [heldGroupId, "Kept by a legal hold", 31],
  ]) {
    await asTenant(
      tenantId,
      `INSERT INTO group_workspace_settings (tenant_id,whatsapp_group_id,capture_enabled,enabled_at,retention_days,visibility,updated_by)
       SELECT $1,$2,true,now()-interval '60 days',30,'ALL_AGENTS',user_id FROM tenant_memberships WHERE tenant_id=$1 LIMIT 1
       ON CONFLICT DO NOTHING`,
      [tenantId, id],
    );
    await asTenant(
      tenantId,
      `INSERT INTO group_notes (tenant_id,id,whatsapp_group_id,author_name,body,created_at)
       VALUES ($1,$2,$3,'Synthetic writer',$4,now()-make_interval(days=>$5))`,
      [tenantId, randomUUID(), id, body, days],
    );
  }
  await asTenant(
    tenantId,
    `INSERT INTO privacy_legal_holds (tenant_id,scope_type,scope_value,scope_sha256,reason,created_by)
     SELECT $1,'WHATSAPP_GROUP',$2,repeat('b',64),'Synthetic hold',user_id FROM tenant_memberships WHERE tenant_id=$1 LIMIT 1`,
    [tenantId, heldGroupId],
  );
  await asTenant(
    tenantId,
    `INSERT INTO retention_policies (tenant_id,resolved_case_days,media_days,next_sweep_at) VALUES ($1,30,30,now()-interval '1 hour')
     ON CONFLICT (tenant_id) DO UPDATE SET next_sweep_at=EXCLUDED.next_sweep_at`,
    [tenantId],
  );
}
