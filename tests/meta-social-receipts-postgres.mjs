import { withFixtureTenant } from "./meta-routing-fixture.mjs";
import { verifyMetaSocialGrants } from "./meta-social-grants-postgres.mjs";
import { deepEqual, equal, rejects } from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { reconcileMetaSocialReceipts as reconcile } from "../services/connector-worker/dist/services/connector-worker/src/meta-social-receipts.js";
import { signedReceipts, when, peer } from "./meta-social-receipt-fixture.mjs";

const expiry = "2099-01-01T00:00:00.000Z";
const read = (mid) => ({ read: { mid } });
const mark = (watermark) => ({ read: { watermark } });
const denied = /Meta receipt scope unavailable/u;

async function bind(db, tenantId, provider, accountId) {
  const channelType = provider.toUpperCase();
  const connectionId = randomUUID(),
    revisionId = randomUUID(),
    routeId = randomUUID();
  const {
    rows: [{ id: channelId }],
  } = await db.query(
    `INSERT INTO messaging_channel_types(tenant_id,channel_key,display_name)
     VALUES ($1,$2,'Synthetic social') ON CONFLICT (tenant_id,channel_key)
     DO UPDATE SET state='ACTIVE' RETURNING id`,
    [tenantId, channelType],
  );
  const {
    rows: [{ id: adapterId }],
  } = await db.query(
    `INSERT INTO messaging_provider_adapters(tenant_id,channel_type_id,provider_key,display_name,capability_snapshot)
     VALUES ($1,$2,$3,'Synthetic adapter','{}') ON CONFLICT (tenant_id,channel_type_id,provider_key)
     DO UPDATE SET state='ACTIVE' RETURNING id`,
    [tenantId, channelId, provider],
  );
  await db.query(
    `INSERT INTO messaging_connections
      (id,tenant_id,channel_type_id,provider_adapter_id,provider_connection_id,name,secret_reference,state)
     VALUES ($1,$2,$3,$4,$5,'Synthetic connection','secret://synthetic/social','WORKING')`,
    [connectionId, tenantId, channelId, adapterId, accountId],
  );
  await db.query(
    `INSERT INTO messaging_connection_revisions
      (id,tenant_id,connection_id,revision_no,state,configuration,capability_snapshot,activated_at)
     VALUES ($1,$2,$3,1,'ACTIVE',$4,'{}',now())`,
    [revisionId, tenantId, connectionId, { accountId }],
  );
  await db.query(
    `UPDATE messaging_connections SET active_revision_id=$1,version=version+1
    WHERE tenant_id=$2 AND id=$3`,
    [revisionId, tenantId, connectionId],
  );
  await db.query(
    `INSERT INTO messaging_webhook_routes(id,tenant_id,connection_id,provider_path,route_token_hash)
     VALUES ($1,$2,$3,$4,encode(digest($5,'sha256'),'hex'))`,
    [routeId, tenantId, connectionId, provider, randomUUID()],
  );
  return {
    tenantId,
    connectionId,
    provider,
    accountId,
    channelType,
    channelId,
    revisionId,
    routeId,
    connectionVersion: "2",
    routeVersion: "1",
  };
}

export async function seedIsolationMessages(db, tenantId) {
  await withFixtureTenant(db, tenantId, async () => {
    const scope = await bind(db, tenantId, "synthetic", "123");
    await messages(db, scope, [["isolation"]]);
  });
}

export async function messages(db, scope, fixtures) {
  const { tenantId, connectionId, channelId, accountId } = scope;
  const thread = randomUUID();
  const externalId = scope.conversationId ?? randomUUID();
  await db.query(
    `INSERT INTO messaging_conversations(id,tenant_id,connection_id,channel_type_id,external_conversation_id)
     VALUES ($1,$2,$3,$4,$5)`,
    [thread, tenantId, connectionId, channelId, externalId],
  );
  await db.query(
    `INSERT INTO messaging_participant_addresses(tenant_id,conversation_id,address_type,address_value,address_sha256)
     SELECT $1,$2,'EXTERNAL_ID',value,encode(digest(value,'sha256'),'hex')
     FROM unnest($3::text[]) AS a(value)`,
    [tenantId, thread, [peer, "789", accountId, "999"]],
  );
  await appendMessages(db, scope, thread, fixtures);
  return thread;
}

export async function appendMessages(db, scope, thread, fixtures) {
  const { tenantId, accountId } = scope;
  const rows = fixtures.map(([id, options = {}]) => ({
    id,
    sender: accountId,
    target: peer,
    sent: new Date(when),
    direction: "OUTBOUND",
    kind: "TEXT",
    expires: expiry,
    ...options,
  }));
  await db.query(
    `INSERT INTO messaging_messages(tenant_id,conversation_id,external_message_id,direction,
       sender_address_id,recipient_addresses,message_type,sent_at,retention_expires_at,content,redacted_at)
     SELECT $1,$2,f.id,f.direction,s.id,
       coalesce(f.recipients,jsonb_build_array(jsonb_build_object('type','EXTERNAL_ID','value',f.target))),
       f.kind,f.sent,f.expires,CASE WHEN f.redacted THEN '{"redacted":true}' ELSE coalesce(f.content,'{}') END,
       CASE WHEN f.redacted THEN now() END
     FROM jsonb_to_recordset($3::jsonb) AS f(id text,sender text,target text,sent timestamptz,direction text,
       kind text,expires timestamptz,redacted boolean,recipients jsonb,content jsonb)
     JOIN messaging_participant_addresses s ON s.tenant_id=$1 AND s.conversation_id=$2 AND s.address_value=f.sender`,
    [tenantId, thread, JSON.stringify(rows)],
  );
}

export async function verifyMetaSocialReceipts(db, tenant, other) {
  await verifyMetaSocialGrants(db, tenant, other);
  const asTenant = (id) =>
    db.query("SELECT set_config('app.tenant_id',$1,true)", [id]);
  const apply = async (scope, rows) =>
    reconcile(db, scope, await signedReceipts(scope, rows));
  const count = async (scope, rows, inserted) =>
    deepEqual(await apply(scope, rows), { inserted });
  const receipts = async () =>
    (
      await db.query(
        `SELECT r.external_message_id AS id,v.connection_id,r.status,r.received_at AS at,r.retention_expires_at AS expires,r.safe_metadata
         FROM messaging_receipts r
         JOIN messaging_messages m ON m.tenant_id=r.tenant_id AND m.id=r.message_id
         JOIN messaging_conversations v ON v.tenant_id=m.tenant_id AND v.id=m.conversation_id
         ORDER BY r.external_message_id,r.status`,
      )
    ).rows;
  await db.query("BEGIN");
  try {
    await asTenant(other);
    const foreign = await bind(db, other, "instagram", "123");
    await messages(db, foreign, [["match"]]);
    await asTenant(tenant);
    const ig = await bind(db, tenant, "instagram", "123");
    const sibling = await bind(db, tenant, "instagram", "321");
    const fb = await bind(db, tenant, "messenger", "123");
    await messages(db, sibling, [["match"]]);
    await messages(db, ig, [
      ["match"],
      ["duplicate"],
      ["wrong-peer", { target: "789" }],
      ["later", { sent: new Date(when + 1) }],
    ]);
    await messages(db, ig, [["duplicate", { redacted: true }]]);
    const past = new Date(when - 1);
    const thread = await messages(db, fb, [
      ["before", { sent: past }],
      ["boundary", { kind: "MEDIA" }],
      ["future", { sent: new Date(when + 1) }],
      ["wrong-account", { sender: "999" }],
      ["wrong-destination", { target: "789" }],
      ["inbound", { direction: "INBOUND" }],
      ["redacted", { redacted: true }],
      ["expired", { expires: past }],
      ["pending"],
      ["unsupported", { kind: "UNSUPPORTED" }],
      [
        "public-thread",
        { content: { commentId: "100", threadExternalId: "200" } },
      ],
      [
        "many",
        {
          recipients: [
            { type: "EXTERNAL_ID", value: peer },
            { type: "EXTERNAL_ID", value: "789" },
          ],
        },
      ],
    ]);
    const job = randomUUID();
    await db.query(
      `INSERT INTO privacy_jobs(id,tenant_id,job_type,scope_type,scope_value,disposition,
         idempotency_key,unmatched_diagnostic_hours_snapshot)
       VALUES ($1::uuid,$2::uuid,'RETENTION_SWEEP','TENANT',$2::text,'RETENTION_DELETE',$1::text,24)`,
      [job, tenant],
    );
    await db.query(
      `INSERT INTO privacy_job_targets(tenant_id,job_id,target_type,target_id,target_sha256)
       SELECT tenant_id,$1,'MESSAGING_MESSAGE',id::text,encode(digest(id::text,'sha256'),'hex')
       FROM messaging_messages WHERE conversation_id=$2 AND external_message_id='pending'`,
      [job, thread],
    );

    // Current foundation grants the catalog reads to the app tenant role.
    await db.query("SET LOCAL ROLE wasalx_app");
    equal(
      (
        await db.query(
          "SELECT row_security_active('messaging_receipts') AS active",
        )
      ).rows[0].active,
      true,
    );
    for (const override of [
      { revisionId: randomUUID() },
      { routeId: randomUUID() },
      { connectionVersion: "3" },
      { routeVersion: "2" },
      { accountId: "999" },
      { connectionId: sibling.connectionId },
      { channelType: "MESSENGER", provider: "messenger" },
    ])
      await rejects(apply({ ...ig, ...override }, [read("match")]), denied);
    await rejects(apply(foreign, [read("match")]), denied);
    await rejects(
      apply(ig, [{ ...read("match"), timestamp: Date.parse(expiry) }]),
      denied,
    );
    await count(
      ig,
      ["duplicate", "missing", "later", "wrong-peer"].map(read),
      0,
    );
    await count(ig, [{ ...read("match"), sender: { id: "789" } }], 0);
    await count(ig, [read("match"), read("match")], 1);
    await count(ig, [read("match")], 0);
    const delivered = {
      delivery: { mids: ["before", "before"], watermark: when - 1 },
      timestamp: when - 1,
    };
    await count(fb, [delivered], 1);
    await count(fb, [mark(when), mark(when - 1)], 2);
    await count(fb, [mark(when), delivered], 0);
    await count(fb, [{ delivery: { watermark: when } }], 0);
    const result = (id, status = "READ", at = when) => ({
      id,
      connection_id: id === "match" ? ig.connectionId : fb.connectionId,
      status,
      at: new Date(at),
      expires: new Date(expiry),
      safe_metadata: {},
    });
    deepEqual(await receipts(), [
      result("before", "DELIVERED", when - 1),
      result("before"),
      result("boundary"),
      result("match"),
    ]);
    const snapshots = await db.query(
      `SELECT (SELECT count(*)::int FROM delivery_outbox) AS outbox,
         (SELECT count(*)::int FROM messaging_conversations WHERE version<>1 OR last_message_at IS NOT NULL) AS touched,
         (SELECT count(*)::int FROM messaging_messages WHERE external_message_id='missing') AS shadows,
         (SELECT count(*)::int FROM audit_events WHERE target_type='messaging_receipts'
           AND new_value='{"table":"messaging_receipts","operation":"INSERT"}'::jsonb) AS audited`,
    );
    deepEqual(snapshots.rows, [
      { outbox: 0, touched: 0, shadows: 0, audited: 4 },
    ]);
    await asTenant(other);
    deepEqual(await receipts(), []);
    await rejects(apply(ig, [read("match")]), denied);
    await count(foreign, [read("match")], 1);
    await asTenant(tenant);
    await db.query(
      "UPDATE messaging_connections SET state='PAUSED',version=version+1 WHERE id=$1",
      [ig.connectionId],
    );
    await rejects(
      apply({ ...ig, connectionVersion: "3" }, [read("later")]),
      denied,
    );
    await db.query(
      `INSERT INTO privacy_jobs(tenant_id,job_type,scope_type,scope_value,disposition,idempotency_key)
       VALUES ($1::uuid,'DELETE','TENANT',$1::text,'DELETE_TICKETS',$2)`,
      [tenant, randomUUID()],
    );
    await rejects(apply(fb, [mark(when)]), denied);
  } finally {
    await db.query("ROLLBACK");
  }
}
