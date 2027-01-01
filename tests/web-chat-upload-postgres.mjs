import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { Pool } from "pg";
import {
  reserveWebChatUpload,
  resolveWebChatMedia,
} from "../services/control-api/dist/web-chat-media.js";
import { MediaService } from "../services/connector-worker/dist/packages/core/src/media.js";
import { InboundRepository } from "../services/connector-worker/dist/services/connector-worker/src/inbound-repository.js";
import { PrivacyRepository } from "../services/connector-worker/dist/services/connector-worker/src/privacy-repository.js";
import { storeWebChatUpload } from "../services/connector-worker/dist/services/connector-worker/src/web-chat-upload.js";
import { withFixtureTenant } from "./meta-routing-fixture.mjs";
import { privacyOperation } from "./sms-suppression-postgres.mjs";

async function connections(admin, tenantId) {
  const ids = [randomUUID(), randomUUID()];
  await withFixtureTenant(admin, tenantId, async () => {
    await admin.query(
      `WITH channel AS (
         INSERT INTO messaging_channel_types(tenant_id,channel_key,display_name)
         VALUES ($1,'WEB_CHAT','Chat') RETURNING id
       ), adapter AS (
         INSERT INTO messaging_provider_adapters(tenant_id,channel_type_id,provider_key,display_name,capability_snapshot)
         SELECT $1,id,'web-chat','Chat','{}' FROM channel RETURNING id,channel_type_id
       )
       INSERT INTO messaging_connections(id,tenant_id,channel_type_id,provider_adapter_id,name,secret_reference)
       SELECT c.id,$1,a.channel_type_id,a.id,'Chat','secret://'||$1::uuid::text||'/connections/'||c.id||'/web-chat/visitor-hmac'
       FROM adapter a CROSS JOIN unnest($2::uuid[]) c(id)`,
      [tenantId, ids],
    );
    await admin.query(
      `INSERT INTO messaging_connection_revisions(tenant_id,connection_id,revision_no,state,activated_at,capability_snapshot)
       SELECT $1,id,1,'ACTIVE',now(),'{}' FROM unnest($2::uuid[]) c(id)`,
      [tenantId, ids],
    );
    await admin.query(
      `UPDATE messaging_connections c SET state='WORKING',active_revision_id=r.id,version=c.version+1
       FROM messaging_connection_revisions r WHERE c.tenant_id=$1 AND c.id=ANY($2::uuid[])
         AND r.tenant_id=c.tenant_id AND r.connection_id=c.id`,
      [tenantId, ids],
    );
  });
  return ids;
}

export async function verifyWebChatUploads(fixture) {
  const { admin, app, worker, asTenant, workerConfig } = fixture;
  const { tenantId, otherTenantId } = fixture;
  const [connectionId, otherConnection] = await connections(admin, tenantId);
  const scope = {
    tenantId,
    connectionId,
    visitorAddress: "verified:" + "a".repeat(64),
    direction: "INBOUND",
  };
  const other = { ...scope, visitorAddress: "anonymous:" + "b".repeat(64) };
  const bytes = Buffer.from("%PDF-synthetic");
  const upload = {
    bytes,
    mimeType: "application/pdf",
    operationId: randomUUID(),
    requestId: randomUUID(),
    traceId: randomUUID(),
  };
  const authorized = (visitor, db = app) => ({
    ...visitor,
    lockVisitor: async (client) => {
      assert.equal(client, db);
      return { ...visitor, expiresAt: 4_102_444_800 };
    },
  });
  const reserve = (visitor = scope, input = upload) =>
    withFixtureTenant(app, visitor.tenantId, () =>
      reserveWebChatUpload(app, authorized(visitor), input),
    );
  const resolve = (ids, visitor = scope) =>
    withFixtureTenant(app, visitor.tenantId, () =>
      resolveWebChatMedia(app, authorized(visitor), ids),
    );
  const pool = new Pool(workerConfig);
  const privacy = new PrivacyRepository(pool);
  const stored = new Map();
  let scans = 0;
  const repository = new InboundRepository(pool);
  const service = new MediaService(
    {
      scan: async () => {
        scans++;
        return { state: "CLEAN", engine: "synthetic" };
      },
    },
    {
      put: async (key, data) => stored.set(key, data),
      signedUrl: () => assert.fail("Unexpected signed URL"),
    },
    repository,
  );
  const store = (id, data = bytes) =>
    withFixtureTenant(worker, tenantId, () =>
      storeWebChatUpload(worker, service, { tenantId, id, bytes: data }),
    );
  const query = (sql, values) =>
    withFixtureTenant(admin, tenantId, () => admin.query(sql, values));
  const operation = privacyOperation.bind(null, admin, privacy, tenantId);
  const run = (type, visitor, options) =>
    operation(type, visitor?.visitorAddress, "webChatUploads", options);
  try {
    const pending = await reserve();
    const { id } = pending;
    assert.equal(pending.ready, false);
    assert.deepEqual(await reserve(), pending);
    await assert.rejects(resolve([id]), /media unavailable/);
    const changed = Buffer.from("%PDF-synthetiX");
    const conflict = { ...upload, bytes: changed };
    await assert.rejects(reserve(scope, conflict), /media unavailable/);
    await assert.rejects(store(id, changed), /upload unavailable/);
    assert.equal(scans, 0);
    await store(id);
    await store(id);
    assert.equal(scans, 1);
    assert.deepEqual(await reserve(), { id, ready: true });
    const separate = { ...upload, operationId: randomUUID() };
    const sibling = await reserve(scope, separate);
    const shared = await reserve(other);
    assert.equal(new Set([id, sibling.id, shared.id]).size, 3);
    await store(sibling.id);
    await store(shared.id);
    assert.equal(stored.size, 1);
    const rows = await resolve([sibling.id, id]);
    const ids = (items) => items.map((row) => row.id);
    assert.deepEqual(ids(rows), [sibling.id, id]);
    for (const row of rows)
      assert.deepEqual(row, {
        ...scope,
        id: row.id,
        mimeType: upload.mimeType,
        byteSize: bytes.length,
        scanState: "CLEAN",
        expiresAt: new Date(row.expiresAt).toISOString(),
      });
    for (const visitor of [
      other,
      { ...scope, connectionId: otherConnection },
      { ...scope, tenantId: otherTenantId },
      { ...scope, direction: "OUTBOUND" },
    ])
      await assert.rejects(resolve([id], visitor), /media unavailable/);
    await assert.rejects(resolve([id, shared.id]), /media unavailable/);
    const appQuery = (tenant, sql) =>
      asTenant(app, tenant, () => app.query(sql, [id]));
    const select = "SELECT id FROM web_chat_uploads WHERE id=$1";
    const forge =
      "UPDATE web_chat_uploads SET media_object_id=NULL WHERE id=$1";
    assert.equal((await appQuery(otherTenantId, select)).rowCount, 0);
    await assert.rejects(appQuery(tenantId, forge), { code: "42501" });
    const audit = await query(
      "SELECT ARRAY[action,actor_id,request_id] AS event FROM audit_events WHERE tenant_id=$1 AND target_id=$2 ORDER BY action",
      [tenantId, id],
    );
    const events = audit.rows.map((row) => row.event);
    assert.deepEqual(events, [
      ["web_chat.upload_reserved", "web-chat", upload.requestId],
      ["web_chat.upload_scanned", "connector-worker", id],
    ]);
    for (const change of [
      "scan_state='STAGING'",
      "expires_at=now()-interval '1 second'",
      "byte_size=byte_size+1",
    ]) {
      await asTenant(admin, tenantId, async () => {
        const sql = `UPDATE media_objects SET ${change} WHERE tenant_id=$1`;
        await admin.query(sql, [tenantId]);
        const visitor = authorized(scope, admin);
        await assert.rejects(
          resolveWebChatMedia(admin, visitor, [id]),
          /media unavailable/,
        );
      });
    }
    const exported = await run("EXPORT", scope);
    assert.deepEqual(ids(exported).sort(), [id, sibling.id].sort());
    assert.doesNotMatch(
      JSON.stringify(exported),
      /operation_hash|content_sha256|media_object_id|object_key/,
    );
    assert.equal((await run("EXPORT")).length, 3);
    // Fail the real promotion UPDATE after PUT commits, leaving both reservations unbound.
    const data = Buffer.from("%PDF-staging");
    const failed = { ...upload, operationId: randomUUID(), bytes: data };
    const held = await reserve(other, failed);
    await reserve(scope, failed);
    const promote = repository.promote.bind(repository);
    repository.promote = (record) =>
      promote({ ...record, byteSize: data.length + 1 });
    await assert.rejects(store(held.id, data), {
      code: "MEDIA_PROMOTION_UNAVAILABLE",
    });
    assert.equal(stored.size, 2);
    await assert.rejects(resolve([held.id], other), /media unavailable/);
    const staged = await query(
      `UPDATE media_objects m SET created_at=now()-interval '6 minutes'
       FROM web_chat_uploads u WHERE u.id=$1 AND u.media_object_id IS NULL
         AND m.tenant_id=u.tenant_id AND m.sha256=u.content_sha256 AND m.scan_state='STAGING'
       RETURNING m.object_key,m.created_at,m.created_at-interval '1 minute' AS cutoff`,
      [held.id],
    );
    const [object] = staged.rows;
    assert.deepEqual(stored.get(object.object_key), data);
    const hold = randomUUID();
    const visitor = other.visitorAddress;
    const digest = createHash("sha256")
      .update("PARTICIPANT\0" + visitor)
      .digest("hex");
    await query(
      `INSERT INTO privacy_legal_holds(id,tenant_id,scope_type,scope_value,scope_sha256,reason,created_by)
       SELECT $1,tenant_id,'PARTICIPANT',$2,$3,'Synthetic upload hold',user_id
       FROM tenant_memberships WHERE tenant_id=$4 AND role='tenant_owner'`,
      [hold, visitor, digest, tenantId],
    );
    await query(
      "UPDATE web_chat_uploads SET created_at=now()-interval '2 days',expires_at=now()-interval '1 day' WHERE id IN ($1,$2)",
      [sibling.id, held.id],
    );
    await assert.rejects(resolve([sibling.id]), /media unavailable/);
    const sweep = await run("RETENTION_SWEEP");
    assert.equal(sweep.webChatUploads, 1);
    assert.equal(sweep.mediaObjects, 0);
    await query(
      "UPDATE privacy_legal_holds SET state='RELEASED',released_at=now(),released_by=created_by WHERE id=$1",
      [hold],
    );
    const first = await run("DELETE", scope);
    assert.equal(first.webChatUploads, 2);
    assert.equal(first.mediaObjects, 0);
    await assert.rejects(resolve([id]), /media unavailable/);
    assert.equal((await resolve([shared.id], other))[0].id, shared.id);
    const removed = await run("DELETE", other, {
      createdAt: object.cutoff,
      async beforeDiscover(job, lease) {
        const setTime =
          "UPDATE media_objects SET created_at=COALESCE($2,now()) WHERE object_key=$1";
        await query(setTime, [object.object_key, null]);
        await assert.rejects(privacy.discover(job, lease), {
          code: "TENANT_WORK_IN_FLIGHT",
          retryable: true,
        });
        await query(setTime, [object.object_key, object.created_at]);
      },
      async external(job, lease) {
        const targets = await privacy.targets(job);
        assert.equal(targets.length, 2);
        for (const target of targets) {
          assert.equal(target.type, "MEDIA_OBJECT");
          await privacy.beginTargetExternal(job, lease, target);
          assert.equal(stored.delete(target.objectKey), true);
          await privacy.markTargetExternal(job, lease, target);
        }
      },
    });
    assert.equal(removed.mediaObjects, 2);
    assert.equal(removed.webChatUploads, 2);
    assert.equal(stored.size, 0);
    const remaining = "SELECT id FROM media_objects WHERE tenant_id=$1";
    assert.equal((await query(remaining, [tenantId])).rowCount, 0);
    assert.equal(await run("EXPORT"), undefined);
  } finally {
    await privacy.close();
  }
}
