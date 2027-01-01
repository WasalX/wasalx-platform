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
    const workerLifecycle = workerConfig
      ? await verifyWorkerLifecycle(admin, workerConfig)
      : null;
    return {
      canonicalHold: true,
      heldRedactionBlocked: true,
      releasedRedactionSucceeded: true,
      ...(workerLifecycle ? { workerLifecycle } : {}),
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

const SEED_SQL = [
  "INSERT INTO tenants(id,name,slug,state) VALUES ($1,$2,$3,'ACTIVE')",
  "INSERT INTO retention_policies(tenant_id,state,resolved_case_days,media_days,include_open_cases) VALUES ($1,'ACTIVE',90,90,false)",
  "INSERT INTO users(id,oidc_subject,email,display_name) VALUES ($1,$2,$3,$4)",
  "INSERT INTO tenant_memberships(tenant_id,user_id,role) VALUES ($1,$2,'owner')",
  "INSERT INTO messaging_channel_types(id,tenant_id,channel_key,display_name) VALUES ($1,$2,'SYNTHETIC_CHANNEL','Synthetic channel')",
  "INSERT INTO messaging_provider_adapters(id,tenant_id,channel_type_id,provider_key,display_name,capability_snapshot) VALUES ($1,$2,$3,'synthetic-adapter','Synthetic adapter','{\"supports_receipts\":true}'::jsonb)",
  "INSERT INTO messaging_connections(id,tenant_id,channel_type_id,provider_adapter_id,name,secret_reference,state) VALUES ($1,$2,$3,$4,$5,$6,'WORKING')",
  'INSERT INTO messaging_connection_revisions(id,tenant_id,connection_id,revision_no,state,configuration,capability_snapshot,created_by,activated_at) VALUES ($1,$2,$3,1,\'ACTIVE\',\'{"webhook_secret":"top-secret-config","authorization":"Bearer cfg-bearer"}\'::jsonb,\'{"supports_receipts":true}\'::jsonb,$4,clock_timestamp())',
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
  "INSERT INTO privacy_jobs(id,tenant_id,job_type,scope_type,scope_value,disposition,idempotency_key,state,stage,attempts,lease_id,lease_expires_at,fencing_token) VALUES ($1::uuid,$2::uuid,$3,$4,$5,$6,$1::text,'RUNNING','DISCOVER',1,$7,clock_timestamp()+interval '10 minutes',1) RETURNING to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') AS created_at";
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
  const seed = async (tag) => {
    const [t, u, ch, ad, cn, rv, rt] = Array.from({ length: 7 }, randomUUID);
    const params = [
      [t, `Omni ${tag}`, `omni-${t}`],
      [t],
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
  const past = new Date(Date.now() - 3_600_000).toISOString();
  const future = new Date(Date.now() + 86_400_000 * 30).toISOString();
  const addConv = async (base, ext, st = "OPEN", cl = null, exp = null) => {
    const id = randomUUID();
    await q(CONV_SQL, [id, base.t, base.cn, base.ch, ext, st, cl, exp]);
    return id;
  };
  const addMsg = async (base, cid, phone, ext, opt = {}) => {
    const [aid, mid] = [randomUUID(), randomUUID()];
    const rid = opt.rcpt ? randomUUID() : null;
    const auth = opt.secret ? { authorization: "Bearer nested-secret" } : {};
    await q(ADDR_SQL, [aid, base.t, cid, phone, sha256(phone)]);
    await q(MSG_SQL, [
      mid,
      base.t,
      cid,
      ext,
      aid,
      JSON.stringify([phone]),
      JSON.stringify({ body: ext, ...auth }),
      opt.exp ?? null,
    ]);
    if (rid) await q(RCPT_SQL, [rid, base.t, mid, ext]);
    return { msgId: mid, rcptId: rid };
  };
  const mkJob = async (jobType, scopeType, scopeValue) => {
    const [id, leaseId] = [randomUUID(), randomUUID()];
    const disp =
      jobType === "EXPORT"
        ? "EXPORT_ONLY"
        : jobType === "RETENTION_SWEEP"
          ? "RETENTION_DELETE"
          : "DELETE_TICKETS";
    const row = (
      await q(JOB_SQL, [id, a.t, jobType, scopeType, scopeValue, disp, leaseId])
    ).rows[0];
    return {
      ...JOB_DEFAULTS,
      id,
      tenantId: a.t,
      jobType,
      scopeType,
      scopeValue,
      disposition: disp,
      createdAt: row.created_at,
      leaseId,
    };
  };
  const run = async (jt, st, sv) => {
    const j = await mkJob(jt, st, sv);
    await repo.discover(j, j.leaseId);
    return repo.finalize({ ...j, stage: "EXTERNAL" }, j.leaseId);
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
    const cRed = await addConv(a, "conv-redact", "OPEN", null, future);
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

    const pJob = await mkJob("EXPORT", "PARTICIPANT", ph.a);
    const pOut = (await repo.exportData(pJob, pJob.leaseId))
      .omnichannelMessaging;
    assert.deepEqual(
      pOut.messages.map((r) => r.id).sort(),
      [aSh.msgId, aSo.msgId].sort(),
    );
    assert.deepEqual(
      pOut.receipts.map((r) => r.id).sort(),
      [aSh.rcptId, aSo.rcptId].sort(),
    );
    assert.equal(pOut.connections.length + pOut.webhookRoutes.length, 0);
    const tJob = await mkJob("EXPORT", "TENANT", a.t);
    const tOut = (await repo.exportData(tJob, tJob.leaseId))
      .omnichannelMessaging;
    assert.equal(
      tOut.connections.length +
        tOut.connectionRevisions.length +
        tOut.webhookRoutes.length,
      3,
    );
    const secrets = [
      "ext-fgn",
      "nested-secret",
      "top-secret-config",
      "cfg-bearer",
      secretRef,
      routeHash,
    ];
    noLeaks(JSON.stringify(pOut), [...secrets, "ext-b-sh"], "part export");
    noLeaks(JSON.stringify(tOut), secrets, "tenant export");

    const [refHold, heldHold] = [randomUUID(), randomUUID()];
    await q(
      "INSERT INTO privacy_legal_holds(id,tenant_id,scope_type,scope_value,scope_sha256,reason,created_by) VALUES ($1,$2,'REFERENCE','conv-solo-ref',$3,'Ref hold',$4),($5,$2,'PARTICIPANT',$6,$7,'Ret hold',$4)",
      [
        refHold,
        a.t,
        holdKey("REFERENCE", "conv-solo-ref"),
        a.u,
        heldHold,
        ph.h,
        holdKey("PARTICIPANT", ph.h),
      ],
    );
    const blocked = await mkJob("DELETE", "PARTICIPANT", ph.a);
    await assert.rejects(
      repo.discover(blocked, blocked.leaseId),
      PrivacyLegalHoldError,
    );

    const sw = await run("RETENTION_SWEEP", "TENANT", a.t);
    assert.equal(
      `${sw.messagingMessagesRedacted},${sw.messagingConversations},${sw.messagingConnections}`,
      "1,1,0",
    );
    const rRow = (
      await q(
        "SELECT text_content,content->>'redacted' AS redacted,redacted_at FROM messaging_messages WHERE id=$1",
        [red.msgId],
      )
    ).rows[0];
    assert.ok(
      rRow.text_content === null &&
        rRow.redacted === "true" &&
        rRow.redacted_at,
    );
    assert.equal(await cnt("messaging_conversations", "id", cPrg), 0);
    assert.equal(await cnt("messaging_conversations", "id", cHld), 1);

    const release = (id) =>
      q(
        "UPDATE privacy_legal_holds SET state='RELEASED',released_at=clock_timestamp(),released_by=$2 WHERE id=$1",
        [id, a.u],
      );
    await release(refHold);
    const pDel = await run("DELETE", "PARTICIPANT", ph.a);
    assert.equal(
      `${pDel.messagingMessages},${pDel.messagingConversations}`,
      "2,1",
    );
    assert.equal(await cnt("messaging_messages", "id", bSh.msgId), 1);
    assert.equal(await cnt("messaging_messages", "id", fgn.msgId), 1);

    await release(heldHold);
    const tDel = await run("DELETE", "TENANT", a.t);
    assert.equal(
      `${tDel.messagingConnections},${tDel.messagingChannelTypes}`,
      "1,1",
    );
    for (const tbl of OMNI_TABLES) {
      assert.equal(await cnt(tbl, "tenant_id", a.t), 0);
      assert.equal(await cnt(tbl, "tenant_id", b.t), 1);
    }
    const audits = (
      await q(
        "SELECT action,previous_value,new_value FROM audit_events WHERE tenant_id=$1 AND actor_id='privacy-worker' AND action IN ('messaging.update','messaging.delete')",
        [a.t],
      )
    ).rows;
    assert.ok(
      audits.some((r) => r.action === "messaging.update") &&
        audits.some((r) => r.action === "messaging.delete"),
    );
    const leaks = [
      ph.a,
      ph.b,
      "ext-a-so",
      "ext-red",
      secretRef,
      "top-secret-config",
    ];
    noLeaks(JSON.stringify(audits), leaks, "audit");
    return { workerLifecycleVerified: true };
  } finally {
    await q("SET session_replication_role = replica");
    await q("DELETE FROM tenants WHERE id=ANY($1::uuid[])", [[a.t, b.t]]);
    await pool.end();
  }
}
