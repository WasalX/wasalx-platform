import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { withFixtureTenant } from "./meta-routing-fixture.mjs";

const snapshot = {
  text: true,
  media: false,
  location: false,
  choices: "NONE",
  templates: false,
  flows: false,
  reactions: false,
  groups: false,
  direct: true,
  customerServiceWindowSeconds: null,
};

export async function seedEffectInstance(admin, tenant) {
  const instance = randomUUID();
  await admin.query(
    `INSERT INTO zammad_instances(id,tenant_id,base_url,version,state,database_reference,
      search_namespace,storage_prefix,service_secret_reference,privacy_secret_reference)
    VALUES ($1,$2::uuid,'https://zammad.example.invalid','test','WORKING','fixture','search-'||$2::text,'storage-'||$2::text,
      'secret://tenants/'||$2::text||'/zammad/service','secret://tenants/'||$2::text||'/zammad/privacy')`,
    [instance, tenant],
  );
  return instance;
}

async function seedRoute(admin, tenant, connection, conversation) {
  const channel = randomUUID(),
    adapter = randomUUID(),
    revision = randomUUID();
  const sender = randomUUID();
  await admin.query(
    "INSERT INTO tenants(id,name,slug,state) VALUES($1,'Synthetic effects',$2,'ACTIVE')",
    [tenant, `effects-${tenant}`],
  );
  const instance = await seedEffectInstance(admin, tenant);
  await admin.query(
    `INSERT INTO messaging_channel_types(id,tenant_id,channel_key,display_name)
    VALUES ($1,$2,'SMS','SMS')`,
    [channel, tenant],
  );
  await admin.query(
    `INSERT INTO messaging_provider_adapters(id,tenant_id,channel_type_id,provider_key,display_name,capability_snapshot)
    VALUES ($1,$2,$3,'custom','Synthetic gateway',$4)`,
    [adapter, tenant, channel, snapshot],
  );
  await admin.query(
    `INSERT INTO messaging_connections(id,tenant_id,channel_type_id,provider_adapter_id,name,secret_reference,state)
    VALUES ($1,$2,$3,$4,'Synthetic route','secret://synthetic/effects','WORKING')`,
    [connection, tenant, channel, adapter],
  );
  await admin.query(
    `INSERT INTO messaging_connection_revisions(id,tenant_id,connection_id,revision_no,state,activated_at,capability_snapshot)
    VALUES ($1,$2,$3,1,'ACTIVE',now(),$4)`,
    [revision, tenant, connection, snapshot],
  );
  await admin.query(
    "UPDATE messaging_connections SET active_revision_id=$1,version=version+1 WHERE id=$2",
    [revision, connection],
  );
  await admin.query(
    `INSERT INTO messaging_conversations(id,tenant_id,connection_id,channel_type_id,external_conversation_id)
    VALUES ($1,$2,$3,$4,'conversation')`,
    [conversation, tenant, connection, channel],
  );
  await admin.query(
    `INSERT INTO messaging_participant_addresses(id,tenant_id,conversation_id,address_type,address_value,address_sha256)
    SELECT id,$1,$2,'PHONE',phone,encode(digest(phone,'sha256'),'hex')
    FROM (VALUES ($3::uuid,'+12025550121'),(gen_random_uuid(),'+12025550122')) AS addresses(id,phone)`,
    [tenant, conversation, sender],
  );
  await admin.query(
    `INSERT INTO messaging_messages(tenant_id,conversation_id,external_message_id,direction,sender_address_id,
      recipient_addresses,message_type,sent_at)
    VALUES ($1,$2,'inbound','INBOUND',$3,'[{"type":"PHONE","value":"+12025550122"}]','TEXT',now())`,
    [tenant, conversation, sender],
  );
  await admin.query(
    `INSERT INTO messaging_ticket_handoffs(tenant_id,messaging_connection_id,messaging_conversation_id,
      channel_type_id,zammad_instance_id,zammad_ticket_id) VALUES ($1,$2,$3,$4,$5,'23')`,
    [tenant, connection, conversation, channel, instance],
  );
}

// Commit the lease first. The successful outbox update and attempt update are
// one statement, as in the worker, so the trigger must see the CTE's new row.
async function claim(worker, tenant, delivery, lease) {
  const result = await worker.query(
    `WITH sending AS (
    UPDATE delivery_outbox SET state='SENDING',attempts=attempts+1,lease_id=$3,
      lease_expires_at=now()+interval '60 seconds',manual_retry_allowed=false,safe_error=NULL,updated_at=now()
    WHERE tenant_id=$1 AND id=$2 AND state='QUEUED' RETURNING id,attempts
  ) INSERT INTO delivery_attempts(tenant_id,delivery_id,attempt_number,state)
      SELECT $1,id,attempts,'SENDING' FROM sending RETURNING id`,
    [tenant, delivery, lease],
  );
  assert.equal(result.rowCount, 1);
  return result.rows[0].id;
}

function finish(
  client,
  tenant,
  delivery,
  lease,
  external = "accepted",
  attemptEffect = external,
  attemptState = "SENT",
) {
  return client.query(
    `WITH finished AS (
    UPDATE delivery_outbox SET state='SENT',lease_id=NULL,lease_expires_at=NULL,external_message_id=$4,
      safe_error=NULL,updated_at=now(),available_at=now()
    WHERE tenant_id=$1 AND id=$2 AND lease_id=$3 AND attempts=1 AND state='SENDING'
      AND content_redacted_at IS NULL RETURNING id
    )
    UPDATE delivery_attempts SET state=$6,external_message_id=$5,safe_error=NULL,finished_at=now()
    FROM finished WHERE tenant_id=$1 AND delivery_id=finished.id AND attempt_number=1
      AND state='SENDING' AND finished_at IS NULL RETURNING delivery_attempts.id`,
    [tenant, delivery, lease, external, attemptEffect, attemptState],
  );
}

export async function verifyCanonicalAttemptEffect(
  admin,
  app,
  worker,
  otherTenant,
) {
  const tenant = randomUUID(),
    connection = randomUUID(),
    conversation = randomUUID(),
    lease = randomUUID();
  const delivery = randomUUID();
  const asWorker = (work) => withFixtureTenant(worker, tenant, work);
  await withFixtureTenant(admin, tenant, async () => {
    await seedRoute(admin, tenant, connection, conversation);
    const admitted = await admin.query(
      `INSERT INTO delivery_outbox(id,tenant_id,zammad_ticket_id,zammad_article_id,message_body,
      content_type,idempotency_key,request_sha256,state,channel_type,messaging_connection_id,
      messaging_conversation_record_id,messaging_conversation_id,messaging_message_id)
      VALUES ($1,$2,'23','45','Reply','text/plain',$3,repeat('a',64),'QUEUED','SMS',$4,$5,'conversation','inbound')
      RETURNING connection_id,messaging_capability_snapshot`,
      [delivery, tenant, randomUUID(), connection, conversation],
    );
    assert.deepEqual(admitted.rows, [
      { connection_id: null, messaging_capability_snapshot: snapshot },
    ]);
  });
  const attempt = await asWorker(async () => {
    assert.deepEqual(
      (await worker.query("SELECT current_user, session_user")).rows,
      [
        {
          current_user: "wasalx_connector_worker",
          session_user: "wasalx_connector_worker_runtime",
        },
      ],
    );
    return claim(worker, tenant, delivery, lease);
  });
  const complete = (...args) =>
    finish(worker, tenant, delivery, lease, ...args);
  // Reach 0170's original 23514 before any assertions on the new helper.
  await asWorker(async () => {
    await worker.query("SAVEPOINT valid_effect");
    assert.deepEqual((await complete()).rows, [{ id: attempt }]);
    await worker.query("ROLLBACK TO SAVEPOINT valid_effect");
  });
  await withFixtureTenant(worker, otherTenant, async () => {
    assert.equal((await complete()).rowCount, 0);
    assert.equal(
      (
        await worker.query(
          "SELECT app.canonical_attempt_route_matches($1) AS allowed",
          [delivery],
        )
      ).rows[0].allowed,
      false,
    );
  });
  await assert.rejects(
    withFixtureTenant(app, tenant, () =>
      app.query(
        "UPDATE delivery_attempts SET state='SENT',external_message_id='accepted',finished_at=now() WHERE id=$1",
        [attempt],
      ),
    ),
    {
      code: "23514",
      message: "Only the connector worker may record provider effect evidence",
    },
  );
  await assert.rejects(
    withFixtureTenant(app, tenant, () => finish(app, tenant, delivery, lease)),
    {
      code: "23514",
      message: "Canonical provider evidence requires a worker success",
    },
  );
  await assert.rejects(
    withFixtureTenant(app, tenant, () =>
      app.query("SELECT app.canonical_attempt_route_matches($1)", [delivery]),
    ),
    { code: "42501" },
  );

  const immutable = {
    code: "23514",
    message: "Provider effect evidence is immutable",
  };
  const unpaired = {
    code: "23514",
    message: "Canonical success requires a matching accepted attempt",
  };
  const outboxOnly = async () => {
    const sent = await worker.query(
      `UPDATE delivery_outbox SET state='SENT',lease_id=NULL,lease_expires_at=NULL,
        external_message_id='accepted',updated_at=now()
       WHERE tenant_id=$1 AND id=$2 AND state='SENDING' AND lease_id=$3 RETURNING id`,
      [tenant, delivery, lease],
    );
    assert.deepEqual(sent.rows, [{ id: delivery }]);
  };
  // withFixtureTenant commits after the callback. Even a valid route
  // cannot leave the provider ID only on the outbox.
  await assert.rejects(asWorker(outboxOnly), unpaired);
  await assert.rejects(
    asWorker(() => complete("accepted", null)),
    unpaired,
  );
  const detach = async () => {
    const changed = await worker.query(
      "UPDATE messaging_ticket_handoffs SET state='DETACHED' WHERE tenant_id=$1",
      [tenant],
    );
    assert.equal(changed.rowCount, 1);
  };
  for (const fence of [
    detach,
    () => targetDelivery(worker, tenant, delivery),
  ]) {
    await assert.rejects(
      asWorker(async () => {
        await fence();
        await outboxOnly();
      }),
      unpaired,
    );
    await assert.rejects(
      asWorker(async () => {
        assert.deepEqual((await complete()).rows, [{ id: attempt }]);
        await fence();
      }),
      unpaired,
    );
  }
  await assert.rejects(
    asWorker(() =>
      worker.query("UPDATE delivery_outbox SET state='SENT' WHERE id=$1", [
        delivery,
      ]),
    ),
    { code: "23514", message: "Canonical success requires provider evidence" },
  );
  await assert.rejects(
    asWorker(() => complete("accepted", "different")),
    immutable,
  );
  await assert.rejects(
    asWorker(() => complete("accepted", "accepted", "DELIVERED")),
    immutable,
  );
  for (const invalid of ["", delivery, "bad\nvalue", "x".repeat(513)]) {
    await assert.rejects(
      asWorker(() => complete(invalid)),
      {
        code: "23514",
        message: "Canonical provider evidence requires a worker success",
      },
    );
  }
  const setAdapter = (provider, capabilities) =>
    withFixtureTenant(app, tenant, () =>
      app.query(
        "UPDATE messaging_provider_adapters SET provider_key=$1,capability_snapshot=$2,version=version+1 WHERE tenant_id=$3",
        [provider, capabilities, tenant],
      ),
    );
  for (const [key, caps] of [
    ["meta", snapshot],
    ["waha", snapshot],
    ["custom", { ...snapshot, text: false }],
  ]) {
    assert.equal((await setAdapter(key, caps)).rowCount, 1);
    await assert.rejects(
      asWorker(() => complete()),
      immutable,
    );
  }
  await setAdapter("custom", snapshot);
  await assert.rejects(
    asWorker(async () => {
      await targetDelivery(worker, tenant, delivery);
      return complete();
    }),
    immutable,
    "An active retention target fences success",
  );
  for (const update of [
    "UPDATE messaging_connections SET active_revision_id=NULL,version=version+1",
    "UPDATE messaging_connections SET state='PAUSED',version=version+1",
    "UPDATE messaging_conversations SET external_conversation_id='different',version=version+1",
    "UPDATE messaging_ticket_handoffs SET state='DETACHED'",
    "UPDATE delivery_outbox SET messaging_message_id='missing'",
    "UPDATE delivery_outbox SET channel_type='EMAIL'",
  ]) {
    await assert.rejects(
      asWorker(async () => {
        assert.equal(
          (await worker.query(update + " WHERE tenant_id=$1", [tenant]))
            .rowCount,
          1,
        );
        return complete();
      }),
      immutable,
      update,
    );
  }
  await asWorker(async () => {
    assert.deepEqual((await complete()).rows, [{ id: attempt }]);
    assert.equal(
      (
        await worker.query(
          "SELECT app.project_delivery_status($1,'SENT','accepted',NULL) AS projected",
          [delivery],
        )
      ).rows[0].projected,
      1,
    );
  });
  // Read after COMMIT (including deferred Meta cost triggers).
  await withFixtureTenant(admin, tenant, async () => {
    assert.deepEqual(
      (
        await admin.query(
          `SELECT a.state,a.external_message_id,
      d.external_message_id_sha256=app.delivery_external_message_sha256(d.tenant_id,d.messaging_connection_id,a.external_message_id) AS bound,
      a.meta_billing_admission, d.meta_billing_snapshot,
      EXISTS (SELECT 1 FROM meta_cost_assessments WHERE tenant_id=d.tenant_id AND delivery_id=d.id) AS charged
      FROM delivery_attempts a JOIN delivery_outbox d ON d.tenant_id=a.tenant_id AND d.id=a.delivery_id
      AND d.state=a.state AND d.external_message_id=a.external_message_id AND d.attempts=a.attempt_number
      WHERE a.id=$1 AND a.finished_at IS NOT NULL`,
          [attempt],
        )
      ).rows,
      [
        {
          state: "SENT",
          external_message_id: "accepted",
          bound: true,
          meta_billing_admission: null,
          meta_billing_snapshot: null,
          charged: false,
        },
      ],
    );
  });
  for (const change of [
    "external_message_id='changed'",
    "external_message_id=NULL",
    "attempt_number=2",
    "id=gen_random_uuid()",
    "state='SENDING',finished_at=NULL",
    "finished_at=finished_at+interval '1 second'",
  ]) {
    await assert.rejects(
      asWorker(() =>
        worker.query(`UPDATE delivery_attempts SET ${change} WHERE id=$1`, [
          attempt,
        ]),
      ),
      { code: "23514" },
    );
  }
  await assert.rejects(
    asWorker(() =>
      worker.query(
        "UPDATE delivery_outbox SET external_message_id='changed' WHERE id=$1",
        [delivery],
      ),
    ),
    { code: "23514" },
  );
  await assert.rejects(
    asWorker(() =>
      worker.query(
        "UPDATE delivery_outbox SET external_message_id=NULL WHERE id=$1",
        [delivery],
      ),
    ),
    { code: "23514" },
  );
  await asWorker(() =>
    worker.query(
      `INSERT INTO delivery_attempts(tenant_id,delivery_id,attempt_number,state)
      VALUES ($1,$2,2,'SENDING')`,
      [tenant, delivery],
    ),
  );
  const secondAcceptance = () =>
    worker.query(
      `UPDATE delivery_attempts SET state='SENT',finished_at=now(),external_message_id='accepted'
    WHERE delivery_id=$1 AND attempt_number=2`,
      [delivery],
    );
  await assert.rejects(
    asWorker(async () => {
      const moved = await worker.query(
        "UPDATE delivery_outbox SET attempts=2,updated_at=now() WHERE id=$1",
        [delivery],
      );
      assert.equal(moved.rowCount, 1);
      await secondAcceptance();
    }),
    {
      code: "23514",
      message: "Canonical effect cannot be reassigned or reopened",
    },
  );
  await assert.rejects(asWorker(secondAcceptance), immutable);
  const retained = {
    code: "55000",
    message: "Canonical attempted request evidence must be retained",
  };
  const deleteAccepted = () =>
    worker.query("DELETE FROM delivery_attempts WHERE id=$1", [attempt]);
  await assert.rejects(asWorker(deleteAccepted), retained);
  // The ordinary cleanup path can still remove an unaccepted attempt.
  await asWorker(async () => {
    const removed = await worker.query(
      "DELETE FROM delivery_attempts WHERE delivery_id=$1 AND attempt_number=2 AND external_message_id IS NULL",
      [delivery],
    );
    assert.equal(removed.rowCount, 1);
  });
  for (const change of [
    "canonical_effect_attempt_id=NULL",
    "external_message_id_sha256=repeat('0',64)",
    "state='QUEUED'",
  ]) {
    await assert.rejects(
      asWorker(() =>
        worker.query(`UPDATE delivery_outbox SET ${change} WHERE id=$1`, [
          delivery,
        ]),
      ),
      { code: "23514" },
    );
  }

  await asWorker(async () => {
    const job = await targetDelivery(worker, tenant, delivery);
    await worker.query("UPDATE privacy_jobs SET stage='LOCAL' WHERE id=$1", [
      job,
    ]);
    const removed = await worker.query(
      "UPDATE delivery_attempts SET external_message_id=NULL WHERE id=$1 RETURNING external_message_id",
      [attempt],
    );
    assert.deepEqual(removed.rows, [{ external_message_id: null }]);
    const redacted = await worker.query(
      `UPDATE delivery_outbox SET content_redacted_at=now(),message_body='',
        zammad_ticket_id=NULL,zammad_article_id=NULL,messaging_conversation_record_id=NULL,channel_type=NULL,
        messaging_conversation_id=NULL,messaging_message_id=NULL,external_message_id=NULL
      WHERE id=$1 RETURNING external_message_id,external_message_id_sha256=
        app.delivery_external_message_sha256(tenant_id,messaging_connection_id,'accepted') AS retained`,
      [delivery],
    );
    assert.deepEqual(redacted.rows, [
      { external_message_id: null, retained: true },
    ]);
    await worker.query(
      "UPDATE privacy_job_targets SET state='COMPLETE',completed_at=now() WHERE job_id=$1",
      [job],
    );
    await worker.query(
      "UPDATE privacy_jobs SET state='SUCCEEDED',stage='DONE',completed_at=now(),lease_id=NULL,lease_expires_at=NULL WHERE id=$1",
      [job],
    );
  });
  await assert.rejects(asWorker(deleteAccepted), retained);
  for (const change of [
    "attempt_number=2",
    "state='SENDING',finished_at=NULL",
  ]) {
    await assert.rejects(
      asWorker(() =>
        worker.query(`UPDATE delivery_attempts SET ${change} WHERE id=$1`, [
          attempt,
        ]),
      ),
      { code: "23514", message: "Canonical accepted attempt is immutable" },
    );
  }
  await asWorker(async () => {
    const evidence = await worker.query(
      `SELECT a.id,a.state,a.attempt_number FROM delivery_outbox d
       JOIN delivery_attempts a ON a.tenant_id=d.tenant_id AND a.delivery_id=d.id AND a.id=d.canonical_effect_attempt_id
       WHERE d.id=$1 AND d.state='SENT' AND d.attempts=a.attempt_number AND a.finished_at IS NOT NULL
         AND d.external_message_id IS NULL AND a.external_message_id IS NULL
         AND d.external_message_id_sha256=app.delivery_external_message_sha256(d.tenant_id,d.messaging_connection_id,'accepted')`,
      [delivery],
    );
    assert.deepEqual(evidence.rows, [
      { id: attempt, state: "SENT", attempt_number: 1 },
    ]);
  });
  for (const [provider, engine] of [
    ["WAHA", "GOWS"],
    ["META", "CLOUD_API"],
  ]) {
    const legacy = randomUUID(),
      group = randomUUID(),
      id = randomUUID(),
      legacyLease = randomUUID();
    await withFixtureTenant(admin, tenant, async () => {
      await admin.query(
        `INSERT INTO connections(id,tenant_id,name,provider,engine,state,secret_reference)
        VALUES ($1,$2,'Synthetic legacy',$3,$4,'PAUSED',$5)`,
        [
          legacy,
          tenant,
          provider,
          engine,
          `secret://${tenant}/connections/${legacy}/${provider.toLowerCase()}`,
        ],
      );
      await admin.query(
        `INSERT INTO whatsapp_groups(id,tenant_id,connection_id,external_group_id,display_name)
        VALUES ($1,$2,$3,'group','Synthetic group')`,
        [group, tenant, legacy],
      );
      await admin.query(
        `INSERT INTO delivery_outbox(id,tenant_id,connection_id,group_workspace_group_id,delivery_origin,
          message_body,content_type,idempotency_key,state) VALUES ($1,$2,$3,$4,'GROUP_WORKSPACE','Reply','text/plain',$5,'QUEUED')`,
        [id, tenant, legacy, group, randomUUID()],
      );
    });
    const legacyAttempt = await asWorker(() =>
      claim(worker, tenant, id, legacyLease),
    );
    const sent = asWorker(() =>
      finish(worker, tenant, id, legacyLease, "legacy-accepted"),
    );
    if (provider === "META")
      await assert.rejects(sent, immutable, "Missing Meta admission");
    else assert.deepEqual((await sent).rows, [{ id: legacyAttempt }]);
  }
}

async function targetDelivery(worker, tenant, delivery) {
  const job = randomUUID();
  await worker.query(
    `INSERT INTO privacy_jobs(id,tenant_id,job_type,scope_type,scope_value,disposition,
    idempotency_key,state,stage,attempts,lease_id,lease_expires_at,fencing_token,unmatched_diagnostic_hours_snapshot)
    VALUES ($1::uuid,$2::uuid,'RETENTION_SWEEP','TENANT',$2::text,'RETENTION_DELETE',
       $1::text,'RUNNING','DISCOVER',1,$3,now()+interval '10 minutes',1,24)`,
    [job, tenant, randomUUID()],
  );
  await worker.query(
    `INSERT INTO privacy_job_targets(tenant_id,job_id,target_type,target_id,target_sha256)
    VALUES ($1,$2,'DELIVERY',$3,encode(digest($3::text,'sha256'),'hex'))`,
    [tenant, job, delivery],
  );
  return job;
}
