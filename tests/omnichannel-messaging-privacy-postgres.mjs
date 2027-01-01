import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { Client, Pool } from "pg";
import {
  PrivacyLegalHoldError,
  PrivacyRepository,
} from "../services/connector-worker/dist/services/connector-worker/src/privacy-repository.js";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const holdKey = (scopeType, scopeValue) =>
  sha256(`${scopeType}\0${scopeValue}`);

/** Proves messaging redaction and privacy worker lifecycle enforce tenant, hold, secret, and audit boundaries. */
export async function verifyOmnichannelMessagingPrivacy(
  adminUrl,
  appUrl,
  workerConfig,
) {
  const admin = new Client({ connectionString: adminUrl });
  const app = new Client({ connectionString: appUrl });
  const tenantId = randomUUID();
  const otherTenantId = randomUUID();
  const userId = randomUUID();
  const otherUserId = randomUUID();
  const channelTypeId = randomUUID();
  const adapterId = randomUUID();
  const connectionId = randomUUID();
  const revisionId = randomUUID();
  const conversationId = randomUUID();
  const addressId = randomUUID();
  const messageId = randomUUID();
  const jobId = randomUUID();
  const holdId = randomUUID();
  const leaseId = randomUUID();
  const addressValue = "+15550100001";
  await Promise.all([admin.connect(), app.connect()]);
  try {
    await admin.query(
      `INSERT INTO tenants(id,name,slug,state)
       VALUES ($1,'Synthetic messaging privacy tenant',$2,'ACTIVE')`,
      [tenantId, `synthetic-messaging-privacy-${tenantId}`],
    );
    await admin.query(
      `INSERT INTO users(id,oidc_subject,email,display_name)
       VALUES ($1,$2,$3,'Synthetic messaging privacy user')`,
      [
        userId,
        `synthetic-messaging-privacy-${userId}`,
        `synthetic-messaging-privacy-${userId}@example.invalid`,
      ],
    );
    await admin.query(
      `INSERT INTO tenant_memberships(tenant_id,user_id,role)
       VALUES ($1,$2,'agent')`,
      [tenantId, userId],
    );
    await admin.query(
      `INSERT INTO tenants(id,name,slug,state)
       VALUES ($1,'Synthetic other messaging tenant',$2,'ACTIVE')`,
      [otherTenantId, `synthetic-messaging-other-${otherTenantId}`],
    );
    await admin.query(
      `INSERT INTO users(id,oidc_subject,email,display_name)
       VALUES ($1,$2,$3,'Synthetic other messaging user')`,
      [
        otherUserId,
        `synthetic-messaging-other-${otherUserId}`,
        `synthetic-messaging-other-${otherUserId}@example.invalid`,
      ],
    );
    await admin.query(
      `INSERT INTO tenant_memberships(tenant_id,user_id,role)
       VALUES ($1,$2,'agent')`,
      [otherTenantId, otherUserId],
    );
    await admin.query(
      `INSERT INTO messaging_channel_types(id,tenant_id,channel_key,display_name)
       VALUES ($1,$2,'SYNTHETIC','Synthetic messaging')`,
      [channelTypeId, tenantId],
    );
    await admin.query(
      `INSERT INTO messaging_provider_adapters(
         id,tenant_id,channel_type_id,provider_key,display_name,capability_snapshot
       ) VALUES ($1,$2,$3,'synthetic','Synthetic provider','{}'::jsonb)`,
      [adapterId, tenantId, channelTypeId],
    );
    await admin.query(
      `INSERT INTO messaging_connections(
         id,tenant_id,channel_type_id,provider_adapter_id,name,secret_reference
       ) VALUES ($1,$2,$3,$4,'Synthetic connection','secret://synthetic/messaging')`,
      [connectionId, tenantId, channelTypeId, adapterId],
    );
    await admin.query(
      `INSERT INTO messaging_connection_revisions(
         id,tenant_id,connection_id,revision_no,configuration,capability_snapshot,created_by
       ) VALUES ($1,$2,$3,1,'{}'::jsonb,'{}'::jsonb,$4)`,
      [revisionId, tenantId, connectionId, userId],
    );
    await assert.rejects(
      admin.query(
        `INSERT INTO messaging_connection_revisions(
           tenant_id,connection_id,revision_no,configuration,capability_snapshot,created_by
         ) VALUES ($1,$2,2,'{}'::jsonb,'{}'::jsonb,$3)`,
        [tenantId, connectionId, otherUserId],
      ),
      (error) => error?.code === "23503",
      "cross-tenant revision attribution is rejected by the composite membership foreign key",
    );
    await admin.query(
      `INSERT INTO messaging_conversations(
         id,tenant_id,connection_id,channel_type_id,external_conversation_id
       ) VALUES ($1,$2,$3,$4,'synthetic-conversation')`,
      [conversationId, tenantId, connectionId, channelTypeId],
    );
    await admin.query(
      `INSERT INTO messaging_participant_addresses(
         id,tenant_id,conversation_id,address_type,address_value,address_sha256
       ) VALUES ($1,$2,$3,'PHONE',$4,$5)`,
      [addressId, tenantId, conversationId, addressValue, sha256(addressValue)],
    );
    await admin.query(
      `INSERT INTO messaging_messages(
         id,tenant_id,conversation_id,external_message_id,direction,
         recipient_addresses,message_type,text_content,content,sent_at
       ) VALUES ($1,$2,$3,'synthetic-message','INBOUND','["+15550100001"]',
         'TEXT','retained message','{"body":"retained"}'::jsonb,clock_timestamp())`,
      [messageId, tenantId, conversationId],
    );
    await admin.query(
      `INSERT INTO privacy_legal_holds(
         id,tenant_id,scope_type,scope_value,scope_sha256,reason,created_by
       ) VALUES ($1,$2,'PARTICIPANT',$3,$4,'Synthetic messaging hold',$5)`,
      [
        holdId,
        tenantId,
        addressValue,
        holdKey("PARTICIPANT", addressValue),
        userId,
      ],
    );
    await admin.query(
      `INSERT INTO privacy_jobs(
         id,tenant_id,job_type,scope_type,scope_value,disposition,idempotency_key,
         state,stage,attempts,lease_id,lease_expires_at,fencing_token
       ) VALUES ($1::uuid,$2::uuid,'DELETE','PARTICIPANT',$3,'DELETE_TICKETS',$1::text,
         'RUNNING','DISCOVER',1,$4,clock_timestamp()+interval '10 minutes',1)`,
      [jobId, tenantId, addressValue, leaseId],
    );
    await admin.query(
      `INSERT INTO privacy_job_targets(
         tenant_id,job_id,target_type,target_id,target_sha256,state
       ) VALUES ($1,$2,'MESSAGING_MESSAGE',$3,$4,'PENDING')`,
      [tenantId, jobId, messageId, sha256(messageId)],
    );
    await admin.query("UPDATE privacy_jobs SET stage='LOCAL' WHERE id=$1", [
      jobId,
    ]);
    await admin.query("SELECT set_config('app.tenant_id',$1,false)", [
      tenantId,
    ]);
    const held = await admin.query(
      `SELECT app.messaging_privacy_hold_active($1,'MESSAGING_MESSAGE',$2) AS active,
              scope_sha256=encode(digest(convert_to(scope_type,'UTF8')||decode('00','hex')||convert_to(scope_value,'UTF8'),'sha256'),'hex') AS canonical
         FROM privacy_legal_holds
        WHERE id=$3`,
      [tenantId, messageId, holdId],
    );
    assert.deepEqual(held.rows[0], { active: true, canonical: true });
    const crossTenantProbe = await admin.query(
      `SELECT app.messaging_privacy_hold_active($1,'MESSAGING_MESSAGE',$2) AS active`,
      [otherTenantId, messageId],
    );
    assert.equal(
      crossTenantProbe.rows[0].active,
      false,
      "cross-tenant legal-hold probing fails closed",
    );

    await app.query("BEGIN");
    await app.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId]);
    await assert.rejects(
      app.query(
        `UPDATE messaging_messages
            SET text_content=NULL,content='{"redacted":true}'::jsonb,redacted_at=clock_timestamp()
          WHERE id=$1`,
        [messageId],
      ),
      (error) => error?.code === "55000",
      "a participant legal hold blocks admitted message redaction",
    );
    await app.query("ROLLBACK");
    assert.equal(
      (
        await admin.query(
          "SELECT text_content FROM messaging_messages WHERE id=$1",
          [messageId],
        )
      ).rows[0].text_content,
      "retained message",
    );

    await admin.query(
      "UPDATE privacy_legal_holds SET state='RELEASED',released_at=clock_timestamp(),released_by=$2 WHERE id=$1",
      [holdId, userId],
    );
    await app.query("BEGIN");
    await app.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId]);
    await app.query(
      `UPDATE messaging_messages
          SET text_content=NULL,content='{"redacted":true}'::jsonb,redacted_at=clock_timestamp()
        WHERE id=$1`,
      [messageId],
    );
    await app.query("COMMIT");
    assert.deepEqual(
      (
        await admin.query(
          "SELECT text_content,content->>'redacted' AS redacted FROM messaging_messages WHERE id=$1",
          [messageId],
        )
      ).rows[0],
      { text_content: null, redacted: "true" },
      "message redaction succeeds after the hold is released",
    );
    const workerLifecycle = await verifyWorkerLifecycle(admin, workerConfig);
    return {
      canonicalHold: true,
      heldRedactionBlocked: true,
      releasedRedactionSucceeded: true,
      workerLifecycle,
    };
  } finally {
    await app.query("ROLLBACK").catch(() => {});
    await admin.query("SET session_replication_role = replica");
    await admin.query("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [
      [tenantId, otherTenantId],
    ]);
    await Promise.all([admin.end(), app.end()]);
  }
}

const CAPS =
  '{"text":true,"media":true,"location":false,"templates":false,"flows":false,"reactions":false,"groups":false,"direct":true,"choices":"NONE","customerServiceWindowSeconds":null}';
const SEED_SQL = [
  "INSERT INTO tenants(id,name,slug,state) VALUES ($1,$2,$3,'ACTIVE')",
  "INSERT INTO users(id,oidc_subject,email,display_name) VALUES ($1,$2,$3,$4)",
  "INSERT INTO tenant_memberships(tenant_id,user_id,role) VALUES ($1,$2,'tenant_owner')",
  "INSERT INTO messaging_channel_types(id,tenant_id,channel_key,display_name) VALUES ($1,$2,'SYNTHETIC_CHANNEL','Synthetic channel')",
  `INSERT INTO messaging_provider_adapters(id,tenant_id,channel_type_id,provider_key,display_name,capability_snapshot) VALUES ($1,$2,$3,'synthetic-adapter','Synthetic adapter','${CAPS}'::jsonb)`,
  "INSERT INTO messaging_connections(id,tenant_id,channel_type_id,provider_adapter_id,name,secret_reference,state,provider_connection_id) VALUES ($1,$2,$3,$4,$5,$6,'WORKING','provider-fixture')",
  `INSERT INTO messaging_connection_revisions(id,tenant_id,connection_id,revision_no,state,configuration,capability_snapshot,created_by,activated_at) VALUES ($1,$2,$3,1,'ACTIVE','{"webhook_secret":"top-secret-config","authorization":"Bearer cfg-bearer"}'::jsonb,'${CAPS}'::jsonb,$4,clock_timestamp())`,
  "UPDATE messaging_connections SET active_revision_id=$2,version=version+1 WHERE id=$1",
  "INSERT INTO messaging_webhook_routes(id,tenant_id,connection_id,route_token_hash,provider_path) VALUES ($1,$2,$3,$4,'/webhooks/synthetic')",
];
const CONV_SQL =
  "INSERT INTO messaging_conversations(id,tenant_id,connection_id,channel_type_id,external_conversation_id,state,closed_at,retention_expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)";
const ADDR_SQL =
  "INSERT INTO messaging_participant_addresses(id,tenant_id,conversation_id,address_type,address_value,address_sha256) VALUES ($1,$2,$3,'PHONE',$4,$5)";
const MSG_SQL =
  "INSERT INTO messaging_messages(id,tenant_id,conversation_id,external_message_id,direction,sender_address_id,recipient_addresses,message_type,text_content,content,sent_at,retention_expires_at) VALUES ($1,$2,$3,$4,'INBOUND',$5,$6::jsonb,'TEXT',$4,$7::jsonb,clock_timestamp(),$8)";
const RCPT_SQL =
  "INSERT INTO messaging_receipts(id,tenant_id,message_id,external_message_id,status,received_at) VALUES ($1,$2,$3,$4,'DELIVERED',clock_timestamp())";
const JOB_SQL =
  "INSERT INTO privacy_jobs(id,tenant_id,job_type,scope_type,scope_value,disposition,idempotency_key,state,stage,attempts,lease_id,lease_expires_at,fencing_token,unmatched_diagnostic_hours_snapshot,created_at) VALUES ($1::uuid,$2::uuid,$3,$4,$5,$6,$1::text,'RUNNING','DISCOVER',1,$7,clock_timestamp()+interval '10 minutes',1,CASE WHEN $3='RETENTION_SWEEP' THEN 24 END,COALESCE($8::timestamptz,now())) RETURNING to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS created_at";
const OMNI_TABLES =
  "messaging_channel_types,messaging_provider_adapters,messaging_connections,messaging_connection_revisions,messaging_webhook_routes,messaging_conversations,messaging_participant_addresses,messaging_messages,messaging_receipts".split(
    ",",
  );

const JOB_DEFAULTS = JSON.parse(
  '{"state":"RUNNING","stage":"DISCOVER","attempts":1,"maxAttempts":25,"fencingToken":1,"zammadBaseUrl":"","zammadPrivacySecretReference":"","unmatchedDiagnosticHours":24,"exportTtlHours":24}',
);

async function verifyWorkerLifecycle(admin, workerConfig) {
  const pool = new Pool({ ...workerConfig, max: 2 });
  const repo = new PrivacyRepository(pool);
  const q = (sql, p) => admin.query(sql, p);
  const secretRef = "secret://synthetic/omnichannel-secret-ref";
  const routeHash = sha256("synthetic-route-token-material");
  const ph = {
    a: "+15550109001",
    b: "+15550109002",
    r: "+15550109003",
    p: "+15550109004",
    h: "+15550109005",
  };
  const eq = assert.equal;
  const seed = async (tag) => {
    const [t, u, ch, ad, cn, rv, rt] = Array.from({ length: 7 }, () =>
      randomUUID(),
    );
    const params = [
      [t, `Omni ${tag}`, `omni-${t}`],
      [u, `u-${u}`, `u-${u}@example.invalid`, tag],
      [t, u],
      [ch, t],
      [ad, t, ch],
      [cn, t, ch, ad, `Conn ${tag}`, secretRef],
      [rv, t, cn, u],
      [cn, rv],
      [rt, t, cn, routeHash],
    ];
    for (let i = 0; i < SEED_SQL.length; i += 1)
      await q(SEED_SQL[i], params[i]);
    return { t, u, ch, cn };
  };
  const [a, b] = [await seed("a"), await seed("b")];
  const mapped = await seed("mapped");
  const foreign = await seed("foreign");
  const past = "2000-01-01T00:00:00Z";
  const addConv = async (base, ext, st = "OPEN", cl = null, exp = null) => {
    const id = randomUUID();
    await q(CONV_SQL, [id, base.t, base.cn, base.ch, ext, st, cl, exp]);
    return id;
  };
  const addMsg = async (base, cid, phone, ext, opt = {}) => {
    const [aid, mid] = [randomUUID(), randomUUID()];
    const rid = opt.rcpt ? randomUUID() : null;
    const body = { body: ext };
    if (opt.secret) body.authorization = "Bearer nested-secret";
    await q(ADDR_SQL, [aid, base.t, cid, phone, sha256(phone)]);
    const rec = JSON.stringify([phone]);
    const args = [mid, base.t, cid, ext, aid, rec, JSON.stringify(body)];
    await q(MSG_SQL, [...args, opt.exp ?? null]);
    if (rid) await q(RCPT_SQL, [rid, base.t, mid, ext]);
    return { msgId: mid, rcptId: rid };
  };
  const mkJob = async (jt, st, sv, tid = a.t, cutoff = null) => {
    const [id, leaseId] = [randomUUID(), randomUUID()];
    const disp =
      jt === "EXPORT"
        ? "EXPORT_ONLY"
        : jt === "RETENTION_SWEEP"
          ? "RETENTION_DELETE"
          : "DELETE_TICKETS";
    const row = (await q(JOB_SQL, [id, tid, jt, st, sv, disp, leaseId, cutoff]))
      .rows[0];
    return {
      ...JOB_DEFAULTS,
      id,
      tenantId: tid,
      jobType: jt,
      scopeType: st,
      scopeValue: sv,
      disposition: disp,
      createdAt: row.created_at,
      leaseId,
    };
  };
  const setPolicy = (s) =>
    q("UPDATE retention_policies SET state=$2 WHERE tenant_id=$1", [a.t, s]);
  const run = async (jt, st, sv, tid = a.t, afterDiscover) => {
    const j = await mkJob(jt, st, sv, tid);
    await repo.discover(j, j.leaseId);
    if (afterDiscover) await afterDiscover(j);
    const summary = await repo.finalize({ ...j, stage: "EXTERNAL" }, j.leaseId);
    return { ...summary, jobId: j.id };
  };
  const cnt = async (tbl, col, val) =>
    (await q(`SELECT count(*)::int n FROM ${tbl} WHERE ${col}=$1`, [val]))
      .rows[0].n;
  const noLeaks = (json, items, label) => {
    for (const s of items)
      assert.equal(json.includes(s), false, `${label} leaked ${s}`);
  };

  try {
    const cSh = await addConv(a, "conv-shared");
    const cSo = await addConv(a, "conv-solo-ref");
    const cRed = await addConv(a, "conv-redact", "OPEN", null, "infinity");
    const cPrg = await addConv(a, "conv-purge", "CLOSED", past, past);
    const cHld = await addConv(a, "conv-held", "CLOSED", past, past);
    const cFgn = await addConv(b, "conv-foreign");
    const aSh = await addMsg(a, cSh, ph.a, "ext-a-sh", { rcpt: 1, secret: 1 });
    const bSh = await addMsg(a, cSh, ph.b, "ext-b-sh", { rcpt: 1 });
    const aSo = await addMsg(a, cSo, ph.a, "ext-a-so", { rcpt: 1 });
    const red = await addMsg(a, cRed, ph.r, "ext-red", { exp: past });
    await addMsg(a, cPrg, ph.p, "ext-prg", { exp: past, rcpt: 1 });
    await addMsg(a, cHld, ph.h, "ext-hld", { exp: past });
    const fgn = await addMsg(b, cFgn, ph.a, "ext-fgn", { rcpt: 1 });

    const exportScope = async (scope, value) => {
      const job = await mkJob("EXPORT", scope, value);
      await repo.discover(job, job.leaseId);
      return (await repo.exportData(job, job.leaseId)).omnichannelMessaging;
    };
    const pOut = await exportScope("PARTICIPANT", ph.a);
    const ids = (xs) => xs.map((r) => r.id).sort();
    assert.deepEqual(ids(pOut.messages), [aSh.msgId, aSo.msgId].sort());
    assert.deepEqual(ids(pOut.receipts), [aSh.rcptId, aSo.rcptId].sort());
    eq(pOut.connections.length + pOut.webhookRoutes.length, 0);
    const tOut = await exportScope("TENANT", a.t);
    eq(tOut.connections.length, 1);
    eq(tOut.connectionRevisions.length, 1);
    eq(tOut.webhookRoutes.length, 1);
    const hidden = ["ext-fgn", "nested-secret", "top-secret-config"];
    const secrets = [...hidden, "cfg-bearer", secretRef, routeHash];
    noLeaks(JSON.stringify(pOut), [...secrets, "ext-b-sh"], "part export");
    noLeaks(JSON.stringify(tOut), secrets, "tenant export");

    const [refHold, heldHold] = [randomUUID(), randomUUID()];
    const hSql =
      "INSERT INTO privacy_legal_holds(id,tenant_id,scope_type,scope_value,scope_sha256,reason,created_by) VALUES ($1,$2,'REFERENCE','conv-solo-ref',$3,'Ref hold',$4),($5,$2,'PARTICIPANT',$6,$7,'Ret hold',$4)";
    const k1 = holdKey("REFERENCE", "conv-solo-ref");
    const k2 = holdKey("PARTICIPANT", ph.h);
    await q(hSql, [refHold, a.t, k1, a.u, heldHold, ph.h, k2]);
    const blocked = await mkJob("DELETE", "PARTICIPANT", ph.a);
    const discBlocked = repo.discover(blocked, blocked.leaseId);
    await assert.rejects(discBlocked, PrivacyLegalHoldError);

    await setPolicy("PAUSED");
    const pSw = await run("RETENTION_SWEEP", "TENANT", a.t);
    eq(await cnt("privacy_job_targets", "job_id", pSw.jobId), 0);
    for (const [key, count] of Object.entries(pSw))
      if (key.startsWith("messaging")) eq(count, 0, key);
    eq(await cnt("messaging_conversations", "id", cPrg), 1);
    const rSel =
      "SELECT text_content,content->>'redacted' AS redacted,redacted_at FROM messaging_messages WHERE id=$1";
    eq((await q(rSel, [red.msgId])).rows[0].redacted_at, null);
    await setPolicy("ACTIVE");

    const pause = () => setPolicy("PAUSED");
    const late = await run("RETENTION_SWEEP", "TENANT", a.t, a.t, pause);
    eq(late.messagingMessagesRedacted, 0);
    eq(late.messagingConversations, 0);
    await setPolicy("ACTIVE");
    const sw = await run("RETENTION_SWEEP", "TENANT", a.t);
    eq(sw.messagingMessagesRedacted, 1);
    eq(sw.messagingConversations, 1);
    eq(sw.messagingConnections, 0);
    const rRow = (await q(rSel, [red.msgId])).rows[0];
    eq(rRow.text_content, null);
    eq(rRow.redacted, "true");
    assert.ok(rRow.redacted_at);
    eq(await cnt("messaging_conversations", "id", cPrg), 0);
    eq(await cnt("messaging_conversations", "id", cHld), 1);

    const relSql =
      "UPDATE privacy_legal_holds SET state='RELEASED',released_at=clock_timestamp(),released_by=$2 WHERE id=$1";
    const release = (id) => q(relSql, [id, a.u]);
    await release(refHold);
    const pDel = await run("DELETE", "PARTICIPANT", ph.a);
    eq(pDel.messagingMessages, 2);
    eq(pDel.messagingConversations, 1);
    eq(await cnt("messaging_messages", "id", bSh.msgId), 1);
    eq(await cnt("messaging_messages", "id", fgn.msgId), 1);

    await release(heldHold);
    const tDel = await run("DELETE", "TENANT", a.t);
    eq(tDel.messagingConnections, 1);
    eq(tDel.messagingChannelTypes, 1);
    for (const tbl of OMNI_TABLES) {
      eq(await cnt(tbl, "tenant_id", a.t), 0);
      eq(await cnt(tbl, "tenant_id", b.t), 1);
    }
    const audSql =
      "SELECT action,previous_value,new_value FROM audit_events WHERE tenant_id=$1 AND actor_id='privacy-worker' AND action IN ('messaging.update','messaging.delete')";
    const audits = (await q(audSql, [a.t])).rows;
    const hasAct = (act) => audits.some((r) => r.action === act);
    assert.ok(hasAct("messaging.update") && hasAct("messaging.delete"));
    const leaks = [...secrets, ph.a, ph.b, "ext-a-so", "ext-red"];
    noLeaks(JSON.stringify(audits), leaks, "audit");
    // Proves delivery_outbox redaction clears messaging_conversation_record_id before conversation delete.
    const dSql =
      "INSERT INTO delivery_outbox(tenant_id,messaging_connection_id,messaging_conversation_record_id,channel_type,messaging_conversation_id,zammad_ticket_id,zammad_article_id,message_body,content_type,idempotency_key,state,delivery_origin) VALUES ($1,$2,$3,'SYNTHETIC_CHANNEL','conv-foreign','9001','9002','handoff','text/plain',gen_random_uuid()::text,'SENT','TICKET') RETURNING *";
    const original = await q(dSql, [b.t, b.cn, cFgn]);
    const scoped = await mkJob("DELETE", "REFERENCE", "conv-foreign", b.t);
    const targets = await repo.discover(scoped, scoped.leaseId);
    eq(targets.MESSAGING_CONVERSATION, 1);
    eq(targets.DELIVERY, undefined);
    await assert.rejects(repo.finalize(scoped, scoped.leaseId), {
      code: "PRIVACY_CONVERSATION_RETAINED",
      retryable: false,
    });
    eq(await cnt("messaging_messages", "id", fgn.msgId), 1);
    const deliveries = "SELECT * FROM delivery_outbox WHERE tenant_id=$1";
    assert.deepEqual((await q(deliveries, [b.t])).rows, original.rows);
    const pending =
      "SELECT state FROM privacy_job_targets WHERE job_id=$1 AND target_type='MESSAGING_CONVERSATION'";
    eq((await q(pending, [scoped.id])).rows[0].state, "PENDING");
    const extSql =
      "UPDATE privacy_job_targets SET state='EXTERNAL_COMPLETE',external_started_at=now(),completed_at=now() WHERE job_id=$1 AND target_type='ZAMMAD_TICKET'";
    const bDel = await run("DELETE", "TENANT", b.t, b.t, (j) =>
      q(extSql, [j.id]),
    );
    eq(bDel.deliveryBodies, 1);
    eq(bDel.messagingConversations, 1);
    eq(await cnt("messaging_conversations", "tenant_id", b.t), 0);
    eq(await cnt("messaging_connections", "tenant_id", b.t), 1);
    const revoked =
      "SELECT 1 FROM messaging_connections WHERE id=$1 AND state='REVOKED' AND name='[removed]' AND provider_connection_id IS NULL AND secret_reference='secret://redacted' AND active_revision_id IS NULL";
    eq((await q(revoked, [b.cn])).rowCount, 1);
    await verifyMappedPrivacy({ q, repo, mkJob, cnt, mapped, foreign, extSql });
    return { workerLifecycleVerified: true };
  } finally {
    await q("SET session_replication_role = replica");
    await q("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [
      [a.t, b.t, mapped.t, foreign.t],
    ]);
    await pool.end();
  }
}

// Match the mapped ingress rows without requiring the producer branch.
async function verifyMappedPrivacy({
  q,
  repo,
  mkJob,
  cnt,
  mapped,
  foreign,
  extSql,
}) {
  const { t, u } = mapped;
  const cutoff = "2027-01-10T12:00:00Z";
  const old = "2027-01-02T12:00:00Z";
  const recent = "2027-01-09T12:00:00Z";
  const peer = "15550101301@c.us";
  const other = "15550101302@c.us";
  const resolved = "15550101303@c.us";
  const group = "15550101304@g.us";
  const groupId = randomUUID();
  const eq = assert.equal;
  const one = async (sql, args) => (await q(sql, args)).rows[0];
  async function line(base, provider) {
    const legacy = randomUUID();
    await q("SELECT set_config('app.tenant_id',$1,false)", [base.t]);
    await q(
      `INSERT INTO connections(id,tenant_id,name,provider,engine,state,secret_reference)
      VALUES ($1,$2,'Mapped line',$3,$4,'WORKING',$5)`,
      [
        legacy,
        base.t,
        provider,
        provider === "META" ? "CLOUD_API" : "GOWS",
        `secret://${base.t}/connections/${legacy}/${provider.toLowerCase()}`,
      ],
    );
    await q(
      "UPDATE messaging_channel_types SET channel_key='WHATSAPP' WHERE id=$1",
      [base.ch],
    );
    await q(
      "UPDATE messaging_provider_adapters SET provider_key=$2 WHERE tenant_id=$1",
      [base.t, provider.toLowerCase()],
    );
    await q(
      "UPDATE messaging_connections SET legacy_connection_id=$2,version=version+1 WHERE id=$1",
      [base.cn, legacy],
    );
    return { ...base, legacy, provider };
  }
  const meta = await line(foreign, "META");
  const waha = await line(mapped, "WAHA");
  await q(
    "UPDATE retention_policies SET resolved_case_days=7,include_open_cases=false WHERE tenant_id=$1",
    [t],
  );
  await q(
    "UPDATE tenant_settings SET group_workspace_enabled=true WHERE tenant_id=$1",
    [t],
  );
  await q(
    `INSERT INTO whatsapp_groups(id,tenant_id,connection_id,external_group_id,display_name)
    VALUES ($1,$2,$3,$4,'Mapped group')`,
    [groupId, t, waha.legacy, group],
  );
  await q(
    `INSERT INTO group_workspace_settings
    (tenant_id,whatsapp_group_id,capture_enabled,enabled_at,retention_days,visibility,updated_by)
    VALUES ($1,$2,true,'2027-01-01T00:00:00Z',90,'RESTRICTED',$3)`,
    [t, groupId, u],
  );

  async function project(
    base,
    sender,
    ext,
    { captured = false, outbound = false, sent = recent } = {},
  ) {
    const { t, cn, ch, legacy, provider } = base;
    const chat = captured ? group : sender;
    const event = randomUUID(),
      norm = randomUUID(),
      msg = randomUUID(),
      receipt = randomUUID();
    const { id: conv } = await one(
      `INSERT INTO messaging_conversations
      (tenant_id,connection_id,channel_type_id,external_conversation_id,legacy_whatsapp_group_id,last_message_at)
      VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT (tenant_id,connection_id,external_conversation_id) DO UPDATE
      SET last_message_at=GREATEST(messaging_conversations.last_message_at,excluded.last_message_at),
          version=messaging_conversations.version+1
      RETURNING id`,
      [t, cn, ch, chat, captured ? groupId : null, sent],
    );
    const from = outbound ? legacy : sender;
    const to = captured || outbound ? chat : legacy;
    const address = async (value) =>
      (
        await one(
          `INSERT INTO messaging_participant_addresses
      (tenant_id,conversation_id,address_type,address_value,address_sha256)
      VALUES ($1,$2,'EXTERNAL_ID',$3,$4)
      ON CONFLICT (tenant_id,conversation_id,address_type,address_sha256) DO UPDATE SET address_value=excluded.address_value
      RETURNING id`,
          [t, conv, value, sha256(value)],
        )
      ).id;
    const aid = await address(from);
    await address(to);
    await q(
      `INSERT INTO event_inbox(id,tenant_id,connection_id,provider,provider_event_id,event_type,payload,payload_sha256,status)
      VALUES ($1,$2,$3,$4,$5,'message','{}',repeat('0',64),'PROCESSED')`,
      [event, t, legacy, provider, ext],
    );
    await q(
      `INSERT INTO normalized_messages(id,tenant_id,event_inbox_id,connection_id,external_message_id,
      external_group_id,external_participant_id,message_text,from_me,provider_timestamp,provider_metadata,
      processing_status,history_captured_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$5,$8,$9,$10,'COMPLETE',$11)`,
      [
        norm,
        t,
        event,
        legacy,
        ext,
        chat,
        sender,
        outbound,
        sent,
        captured ? {} : { direct: true },
        captured ? sent : null,
      ],
    );
    await q(
      `INSERT INTO messaging_messages(id,tenant_id,conversation_id,legacy_normalized_message_id,
      external_message_id,direction,sender_address_id,recipient_addresses,message_type,text_content,content,sent_at,retention_expires_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'TEXT',$5,'{"replyToExternalId":"private"}',$9,
      CASE WHEN $10 THEN $9::timestamptz+interval '90 days' END)`,
      [
        msg,
        t,
        conv,
        norm,
        ext,
        outbound ? "OUTBOUND" : "INBOUND",
        aid,
        JSON.stringify([{ type: "EXTERNAL_ID", value: to }]),
        sent,
        captured,
      ],
    );
    await q(RCPT_SQL, [receipt, t, msg, ext]);
    return { conv, norm, msg, receipt, event, ext };
  }
  const dm = await project(waha, peer, "inbound");
  const reply = await project(waha, peer, "outbound", { outbound: true });
  const untouched = await project(waha, other, "unrelated");
  const shared = await project(waha, peer, "group-peer", { captured: true });
  const sibling = await project(waha, other, "group-other", { captured: true });
  const expired = await project(waha, other, "group-old", {
    captured: true,
    sent: old,
  });
  const oldest = "2026-12-20T12:00:00Z";
  const closed = await project(waha, resolved, "direct-old", { sent: oldest });
  await seedMappedTicket(q, waha, resolved, closed.ext, oldest);
  await q("SELECT set_config('app.tenant_id',$1,false)", [foreign.t]);
  const otherTenant = await project(meta, peer, "inbound");
  const metaPeer = "15550101305";
  const metaDirect = await project(meta, metaPeer, "meta-inbound");
  await q("SELECT set_config('app.tenant_id',$1,false)", [t]);

  const read = ({ msg }) =>
    one(
      `SELECT text_content,content,redacted_at IS NOT NULL AS redacted,
    legacy_normalized_message_id AS norm FROM messaging_messages WHERE id=$1`,
      [msg],
    );
  const preserved = async (row) => {
    assert.deepEqual(await read(row), {
      text_content: row.ext,
      content: { replyToExternalId: "private" },
      redacted: false,
      norm: row.norm,
    });
    eq(await cnt("messaging_receipts", "id", row.receipt), 1);
  };
  const gone = async (row) => {
    eq(await read(row), undefined);
    eq(await cnt("messaging_receipts", "id", row.receipt), 0);
    eq(await cnt("normalized_messages", "id", row.norm), 0);
    eq(
      (await one("SELECT status FROM event_inbox WHERE id=$1", [row.event]))
        .status,
      "REDACTED",
    );
  };
  const sweep = () => mkJob("RETENTION_SWEEP", "TENANT", t, t, cutoff);
  const discover = (j) => repo.discover(j, j.leaseId);
  const finalize = (j) => repo.finalize({ ...j, stage: "EXTERNAL" }, j.leaseId);
  const emptySweep = async (job) => {
    assert.deepEqual(await discover(job), {});
    await finalize(job);
  };
  const failRejected = async (job, code) => {
    const failed = await repo.fail(job, job.leaseId, {
      retryable: false,
      code,
      safeError: "Rejected stale privacy manifest",
    });
    eq(failed, true);
    eq(
      (await one("SELECT state FROM privacy_jobs WHERE id=$1", [job.id])).state,
      "FAILED_TERMINAL",
    );
  };
  const policy = (state) =>
    q("UPDATE retention_policies SET state=$2 WHERE tenant_id=$1", [t, state]);
  // A later bot session reuses the same native ticket. Its live state must
  // veto both the old manifest and a fresh sweep, even at canonical expiry.
  const earlySweep = () =>
    mkJob("RETENTION_SWEEP", "TENANT", t, t, "2027-01-03T12:00:00Z");
  const admitted = await earlySweep();
  eq((await discover(admitted)).ZAMMAD_TICKET, 1);
  const [ticket] = await repo.targets(admitted);
  eq(ticket.targetId, "3104");
  const reopened = await project(waha, resolved, "reopened", { sent: old });
  await q(
    `INSERT INTO bot_conversations(tenant_id,assignment_id,connection_id,flow_version_id,external_chat_id,
      state,current_node_id,zammad_ticket_id,zammad_ticket_number,normalized_reference,last_activity_at)
    SELECT tenant_id,assignment_id,connection_id,flow_version_id,external_chat_id,'BOT',current_node_id,
      zammad_ticket_id,zammad_ticket_number,normalized_reference,$2
    FROM bot_conversations WHERE tenant_id=$1 AND zammad_ticket_id='3104'`,
    [t, old],
  );
  const linkTicket = (row, id) =>
    q(
      `INSERT INTO message_links(tenant_id,connection_id,external_message_id,zammad_ticket_id,direction)
       VALUES ($1,$2,$3,$4,'INBOUND')`,
      [t, waha.legacy, row.ext, id],
    );
  await linkTicket(reopened, "3104");
  const staleTicket = { code: "PRIVACY_RETENTION_STALE", retryable: false };
  await assert.rejects(
    discover({ ...admitted, stage: "EXTERNAL" }),
    staleTicket,
  );
  await assert.rejects(
    repo.beginTargetExternal(admitted, admitted.leaseId, ticket),
    staleTicket,
  );
  eq((await repo.targets(admitted))[0].externalStartedAt, undefined);
  await q(extSql, [admitted.id]);
  await assert.rejects(finalize(admitted), staleTicket);
  await failRejected(admitted, staleTicket.code);
  await q(
    "UPDATE messaging_conversations SET retention_expires_at=$2,version=version+1 WHERE id=$1",
    [closed.conv, old],
  );
  await q("UPDATE messaging_messages SET retention_expires_at=$2 WHERE id=$1", [
    closed.msg,
    old,
  ]);
  await emptySweep(await earlySweep());
  const { id: localAddress } = await one(
    `SELECT a.id FROM messaging_participant_addresses a
     WHERE a.tenant_id=$1 AND a.conversation_id=$2 AND a.address_value=$3
       AND NOT EXISTS (SELECT 1 FROM messaging_messages m WHERE m.tenant_id=a.tenant_id AND m.sender_address_id=a.id)`,
    [t, closed.conv, waha.legacy],
  );
  // Each manifest has only one target, so no other guard can mask a gap.
  for (const [kind, id] of [
    ["MESSAGING_MESSAGE", closed.msg],
    ["MESSAGING_RECEIPT", closed.receipt],
    ["MESSAGING_PARTICIPANT_ADDRESS", localAddress],
  ]) {
    const orphan = await earlySweep();
    assert.deepEqual(await discover(orphan), {});
    await q(
      `INSERT INTO privacy_job_targets(tenant_id,job_id,target_type,target_id,target_sha256)
       VALUES ($1,$2,$3,$4,$5)`,
      [t, orphan.id, kind, id, sha256(id)],
    );
    await assert.rejects(
      discover({ ...orphan, stage: "EXTERNAL" }),
      staleTicket,
    );
    await assert.rejects(finalize(orphan), staleTicket);
    const checkpoint = await one(
      "SELECT state,completed_at FROM privacy_job_targets WHERE job_id=$1 AND target_type=$2",
      [orphan.id, kind],
    );
    assert.deepEqual(checkpoint, { state: "PENDING", completed_at: null });
    await preserved(closed);
    eq(await cnt("messaging_participant_addresses", "id", localAddress), 1);
    await failRejected(orphan, staleTicket.code);
  }
  // The open session is old enough at this cutoff, but open cases are excluded.
  await emptySweep(await sweep());
  for (const row of [closed, reopened]) await preserved(row);
  eq(await cnt("bot_conversations", "tenant_id", t), 2);
  eq(await cnt("message_links", "tenant_id", t), 2);
  await q(
    "UPDATE bot_conversations SET state='RESOLVED',resolved_at=last_activity_at,resolution_kind='OPERATOR' WHERE tenant_id=$1 AND state='BOT'",
    [t],
  );
  // A recently resolved sibling is still in its retention window.
  await emptySweep(await earlySweep());
  await q(
    "UPDATE messaging_conversations SET retention_expires_at=NULL,version=version+1 WHERE id=$1",
    [closed.conv],
  );
  await q(
    "UPDATE messaging_messages SET retention_expires_at=NULL WHERE id=$1",
    [closed.msg],
  );
  await q(
    "UPDATE group_workspace_settings SET retention_days=7,version=version+1 WHERE tenant_id=$1 AND whatsapp_group_id=$2",
    [t, groupId],
  );
  await policy("PAUSED");
  await emptySweep(await sweep());
  await preserved(expired);
  await preserved(closed);
  await policy("ACTIVE");
  const hold = randomUUID();
  await q(
    `INSERT INTO privacy_legal_holds(id,tenant_id,scope_type,scope_value,scope_sha256,reason,created_by)
    VALUES ($1,$2,'REFERENCE',$3,$4,'Protect mapped group',$5)`,
    [hold, t, group, holdKey("REFERENCE", group), u],
  );
  const directHold = randomUUID();
  await q(
    `INSERT INTO privacy_legal_holds(id,tenant_id,scope_type,scope_value,scope_sha256,reason,created_by)
    VALUES ($1,$2,'REFERENCE',$3,$4,'Protect mapped chat',$5)`,
    [directHold, t, resolved, holdKey("REFERENCE", resolved), u],
  );
  await emptySweep(await sweep());
  await preserved(closed);
  await preserved(expired);
  await q(
    "UPDATE privacy_legal_holds SET state='RELEASED',released_at=now(),released_by=$2 WHERE id=$1",
    [directHold, u],
  );
  const direct = await sweep();
  const targets = await discover(direct);
  eq(targets.ZAMMAD_TICKET, 1);
  eq(targets.NORMALIZED_MESSAGE, 2);
  eq(targets.MESSAGING_MESSAGE, 2);
  eq(targets.MESSAGING_CONVERSATION, undefined);
  const [eligible] = await repo.targets(direct);
  eq(await repo.beginTargetExternal(direct, direct.leaseId, eligible), 1);
  await repo.markTargetExternal(direct, direct.leaseId, eligible);
  const result = await finalize(direct);
  eq(result.messagingMessagesRedacted, 2);
  eq(result.botConversations, 2);
  await preserved(expired);
  const redacted = async (row) => {
    assert.deepEqual(await read(row), {
      text_content: null,
      content: { redacted: true },
      redacted: true,
      norm: null,
    });
    eq(await cnt("normalized_messages", "id", row.norm), 0);
  };
  await redacted(closed);
  await redacted(reopened);
  await q(
    "UPDATE privacy_legal_holds SET state='RELEASED',released_at=now(),released_by=$2 WHERE id=$1",
    [hold, u],
  );
  // Simulate a manifest admitted before canonical targets were discovered.
  const stale = await sweep();
  await q(
    `INSERT INTO privacy_job_targets(tenant_id,job_id,target_type,target_id,target_sha256)
    VALUES ($1,$2,'NORMALIZED_MESSAGE',$3,$4)`,
    [t, stale.id, expired.norm, sha256(expired.norm)],
  );
  await q("UPDATE privacy_jobs SET stage='EXTERNAL' WHERE id=$1", [stale.id]);
  await assert.rejects(finalize(stale), { code: "PRIVACY_MESSAGE_RETAINED" });
  await failRejected(stale, "PRIVACY_MESSAGE_RETAINED");
  await preserved(expired);
  eq(await cnt("normalized_messages", "id", expired.norm), 1);
  const history = await sweep();
  const selected = await discover(history);
  eq(selected.NORMALIZED_MESSAGE, 1);
  eq(selected.MESSAGING_MESSAGE, 1);
  await policy("PAUSED");
  await assert.rejects(finalize(history), { code: "PRIVACY_RETENTION_PAUSED" });
  await preserved(expired);
  await policy("ACTIVE");
  eq((await finalize(history)).messagingMessagesRedacted, 1);
  await redacted(expired);
  await preserved(sibling);
  const erase = async (base, value) => {
    const j = await mkJob("DELETE", "PARTICIPANT", value, base.t);
    const targets = await discover(j);
    eq(targets.MESSAGING_CONVERSATION, 1);
    return finalize(j);
  };
  // Removing the last inbound message must not strand a peer ID beside
  // the local line. A different ticket still using a DM keeps both endpoints.
  const singlePeer = "15550101306@c.us";
  const single = await project(waha, singlePeer, "ticket-only");
  const partial = await project(waha, other, "ticket-partial");
  const groupTicket = await project(waha, peer, "ticket-group", {
    captured: true,
  });
  for (const row of [single, partial, groupTicket, untouched])
    await linkTicket(row, "3106");
  await linkTicket(untouched, "3107");
  const scoped = () => mkJob("DELETE", "ZAMMAD_TICKET", "3106", t);
  const ticketHold = randomUUID();
  await q(
    `INSERT INTO privacy_legal_holds(id,tenant_id,scope_type,scope_value,scope_sha256,reason,created_by)
    VALUES ($1,$2,'REFERENCE',$3,$4,'Protect direct chat',$5)`,
    [ticketHold, t, singlePeer, holdKey("REFERENCE", singlePeer), u],
  );
  const blocked = await scoped();
  await assert.rejects(discover(blocked), PrivacyLegalHoldError);
  eq(
    await repo.fail(blocked, blocked.leaseId, {
      retryable: false,
      legalHold: true,
      code: "LEGAL_HOLD",
      safeError: "Active legal hold",
    }),
    true,
  );
  await preserved(single);
  await q(
    "UPDATE privacy_legal_holds SET state='RELEASED',released_at=now(),released_by=$2 WHERE id=$1",
    [ticketHold, u],
  );
  const ticketDelete = await scoped();
  const deletion = await discover(ticketDelete);
  eq(deletion.MESSAGING_CONVERSATION, 1);
  eq(deletion.MESSAGING_PARTICIPANT_ADDRESS, 2);
  await q(extSql, [ticketDelete.id]);
  eq((await finalize(ticketDelete)).messagingConversations, 1);
  for (const row of [single, partial, groupTicket]) await gone(row);
  eq(await cnt("messaging_conversations", "id", single.conv), 0);
  eq(
    await cnt(
      "messaging_participant_addresses",
      "conversation_id",
      single.conv,
    ),
    0,
  );
  const followup = await mkJob("DELETE", "PARTICIPANT", singlePeer, t);
  eq((await discover(followup)).MESSAGING_CONVERSATION, undefined);
  await finalize(followup);
  eq(
    await cnt(
      "messaging_conversations",
      "external_conversation_id",
      singlePeer,
    ),
    0,
  );
  eq(
    await cnt(
      "messaging_participant_addresses",
      "conversation_id",
      partial.conv,
    ),
    2,
  );
  for (const row of [untouched, shared, sibling, otherTenant])
    await preserved(row);
  // An empty shell with the same shape is not proof of a direct chat.
  const unknown = "15550101307@c.us";
  const shell = randomUUID();
  await q(CONV_SQL, [
    shell,
    t,
    mapped.cn,
    mapped.ch,
    unknown,
    "OPEN",
    null,
    null,
  ]);
  await q(
    `INSERT INTO messaging_participant_addresses
       (tenant_id,conversation_id,address_type,address_value,address_sha256)
     VALUES ($1,$2,'EXTERNAL_ID',$3,$4)`,
    [t, shell, waha.legacy, sha256(waha.legacy)],
  );
  const unproven = await mkJob("DELETE", "PARTICIPANT", unknown, t);
  eq((await discover(unproven)).MESSAGING_CONVERSATION, undefined);
  await finalize(unproven);
  eq(await cnt("messaging_conversations", "id", shell), 1);
  eq(await cnt("messaging_participant_addresses", "conversation_id", shell), 1);
  const removed = await erase(mapped, peer);
  eq(removed.messagingMessages, 3);
  eq(removed.messagingReceipts, 3);
  eq(removed.messagingParticipantAddresses, 3);
  for (const row of [dm, reply, shared]) await gone(row);
  eq(await cnt("messaging_conversations", "id", dm.conv), 0);
  eq(
    await cnt("messaging_participant_addresses", "conversation_id", dm.conv),
    0,
  );
  assert.deepEqual(
    (
      await q(
        "SELECT address_value FROM messaging_participant_addresses WHERE conversation_id=$1 ORDER BY address_value",
        [shared.conv],
      )
    ).rows.map((r) => r.address_value),
    [other, group].sort(),
  );
  for (const row of [untouched, sibling, otherTenant]) await preserved(row);
  await erase(mapped, resolved);
  eq(await cnt("messaging_conversations", "id", closed.conv), 0);
  await erase(foreign, metaPeer);
  await gone(metaDirect);
  eq(await cnt("messaging_conversations", "id", metaDirect.conv), 0);
  await preserved(otherTenant);
  await erase(foreign, peer);
  await gone(otherTenant);
  eq(await cnt("messaging_conversations", "id", otherTenant.conv), 0);
  await preserved(untouched);

  // A handoff outside the admitted set would otherwise be erased by CASCADE.
  const instance = randomUUID();
  await q(
    `INSERT INTO zammad_instances(id,tenant_id,base_url,version,state,database_reference,search_namespace,
    storage_prefix,service_secret_reference,privacy_secret_reference)
    VALUES ($1,$2,'https://mapped.example.invalid','6.5.0','WORKING','synthetic','synthetic','synthetic',$3,$4)`,
    [
      instance,
      t,
      `secret://tenants/${t}/zammad/service`,
      `secret://tenants/${t}/zammad/privacy`,
    ],
  );
  await q(
    `INSERT INTO messaging_ticket_handoffs(tenant_id,messaging_connection_id,messaging_conversation_id,
    channel_type_id,zammad_instance_id,zammad_ticket_id) VALUES ($1,$2,$3,$4,$5,'3105')`,
    [t, mapped.cn, untouched.conv, mapped.ch, instance],
  );
  await assert.rejects(erase(mapped, other), {
    code: "PRIVACY_CONVERSATION_RETAINED",
  });
  await preserved(untouched);
  await preserved(sibling);
  eq(
    await cnt(
      "messaging_ticket_handoffs",
      "messaging_conversation_id",
      untouched.conv,
    ),
    1,
  );
}

async function seedMappedTicket(q, { t, u, legacy }, peer, ext, sent) {
  const family = randomUUID(),
    version = randomUUID(),
    assignment = randomUUID();
  const flow = {
    schemaVersion: 1,
    name: "Mapped",
    start: "done",
    maxSteps: 2,
    nodes: [{ id: "done", type: "end" }],
  };
  await q(
    "INSERT INTO bot_flow_families(id,tenant_id,name,created_by) VALUES($1,$2,'Mapped',$3)",
    [family, t, u],
  );
  await q(
    `INSERT INTO bot_flow_versions(id,tenant_id,family_id,version,state,definition,snapshot_sha256,created_by,activated_by,activated_at)
    VALUES($1,$2,$3,1,'ACTIVE',$4,$5,$6,$6,now())`,
    [version, t, family, flow, sha256(JSON.stringify(flow)), u],
  );
  await q(
    `INSERT INTO bot_assignments(id,tenant_id,connection_id,flow_family_id,flow_version_id,zammad_group_id,state,created_by,updated_by)
    VALUES($1,$2,$3,$4,$5,'Operations','ACTIVE',$6,$6)`,
    [assignment, t, legacy, family, version, u],
  );
  await q(
    `INSERT INTO bot_conversations(tenant_id,assignment_id,connection_id,flow_version_id,external_chat_id,state,
    current_node_id,zammad_ticket_id,zammad_ticket_number,normalized_reference,last_activity_at,resolved_at,resolution_kind)
    VALUES($1,$2,$3,$4,$5,'RESOLVED','done','3104','3104',$6,$7,$7,'OPERATOR')`,
    [
      t,
      assignment,
      legacy,
      version,
      peer,
      "BOT-" + sha256(`${t}:${assignment}:${peer}`).slice(0, 12).toUpperCase(),
      sent,
    ],
  );
  await q(
    "INSERT INTO message_links(tenant_id,connection_id,external_message_id,zammad_ticket_id,direction) VALUES($1,$2,$3,'3104','INBOUND')",
    [t, legacy, ext],
  );
}
