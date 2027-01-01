import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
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
  const channel = randomUUID(),
    adapter = randomUUID(),
    ids = [randomUUID(), randomUUID()];
  await withFixtureTenant(admin, tenantId, async () => {
    await admin.query(
      "INSERT INTO messaging_channel_types(id,tenant_id,channel_key,display_name) VALUES ($1,$2,'WEB_CHAT','Chat')",
      [channel, tenantId],
    );
    await admin.query(
      `INSERT INTO messaging_provider_adapters(id,tenant_id,channel_type_id,provider_key,display_name,capability_snapshot)
      VALUES ($1,$2,$3,'web-chat','Chat','{}')`,
      [adapter, tenantId, channel],
    );
    for (const id of ids) {
      await admin.query(
        `INSERT INTO messaging_connections(id,tenant_id,channel_type_id,provider_adapter_id,name,secret_reference)
        VALUES ($1,$2,$3,$4,'Chat',$5)`,
        [
          id,
          tenantId,
          channel,
          adapter,
          `secret://${tenantId}/connections/${id}/web-chat/visitor-hmac`,
        ],
      );
      const revision = randomUUID();
      await admin.query(
        `INSERT INTO messaging_connection_revisions(id,tenant_id,connection_id,revision_no,state,activated_at,capability_snapshot)
        VALUES ($1,$2,$3,1,'ACTIVE',now(),'{}')`,
        [revision, tenantId, id],
      );
      await admin.query(
        "UPDATE messaging_connections SET state='WORKING',active_revision_id=$2,version=version+1 WHERE id=$1",
        [id, revision],
      );
    }
  });
  return ids;
}

export async function verifyWebChatUploads({
  admin,
  app,
  worker,
  workerConfig,
  tenantId,
  otherTenantId,
}) {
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
    new InboundRepository(pool),
  );
  const store = (id, data = bytes) =>
    withFixtureTenant(worker, tenantId, () =>
      storeWebChatUpload(worker, service, { tenantId, id, bytes: data }),
    );
  const run = (type, visitor, external) =>
    privacyOperation(
      admin,
      privacy,
      tenantId,
      type,
      visitor?.visitorAddress,
      external,
    );
  try {
    const pending = await reserve();
    const { id } = pending;
    assert.equal(pending.ready, false);
    assert.deepEqual(await reserve(), pending);
    await assert.rejects(resolve([id]), /media unavailable/);
    const changed = Buffer.from("%PDF-synthetiX");
    await assert.rejects(
      reserve(scope, { ...upload, bytes: changed }),
      /media unavailable/,
    );
    await assert.rejects(store(id, changed), /upload unavailable/);
    assert.equal(scans, 0);
    await store(id);
    await store(id);
    assert.equal(scans, 1);
    assert.deepEqual(await reserve(), { id, ready: true });
    const sibling = await reserve(scope, {
      ...upload,
      operationId: randomUUID(),
    });
    const shared = await reserve(other);
    assert.equal(new Set([id, sibling.id, shared.id]).size, 3);
    await store(sibling.id);
    await store(shared.id);
    assert.equal(stored.size, 1);
    const rows = await resolve([sibling.id, id]);
    assert.deepEqual(
      rows.map((row) => row.id),
      [sibling.id, id],
    );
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
    await withFixtureTenant(app, otherTenantId, async () => {
      assert.equal(
        (await app.query("SELECT id FROM web_chat_uploads WHERE id=$1", [id]))
          .rowCount,
        0,
      );
    });
    await assert.rejects(
      withFixtureTenant(app, tenantId, () =>
        app.query(
          "UPDATE web_chat_uploads SET media_object_id=NULL WHERE id=$1",
          [id],
        ),
      ),
      { code: "42501" },
    );
    const audit = await withFixtureTenant(admin, tenantId, () =>
      admin.query(
        "SELECT action,actor_id,request_id FROM audit_events WHERE tenant_id=$1 AND target_id=$2 ORDER BY action",
        [tenantId, id],
      ),
    );
    assert.deepEqual(audit.rows, [
      {
        action: "web_chat.upload_reserved",
        actor_id: "web-chat",
        request_id: upload.requestId,
      },
      {
        action: "web_chat.upload_scanned",
        actor_id: "connector-worker",
        request_id: id,
      },
    ]);
    for (const change of [
      "scan_state='STAGING'",
      "expires_at=now()-interval '1 second'",
      "byte_size=byte_size+1",
    ]) {
      await admin.query("BEGIN");
      try {
        await admin.query("SELECT set_config('app.tenant_id',$1,true)", [
          tenantId,
        ]);
        await admin.query(
          `UPDATE media_objects SET ${change} WHERE tenant_id=$1`,
          [tenantId],
        );
        await assert.rejects(
          resolveWebChatMedia(admin, authorized(scope, admin), [id]),
          /media unavailable/,
        );
      } finally {
        await admin.query("ROLLBACK");
      }
    }
    const exported = (await run("EXPORT", scope)).webChatUploads;
    assert.deepEqual(
      exported.map((row) => row.id).sort(),
      [id, sibling.id].sort(),
    );
    assert.doesNotMatch(
      JSON.stringify(exported),
      /operation_hash|content_sha256|media_object_id|object_key/,
    );
    assert.equal((await run("EXPORT")).webChatUploads.length, 3);
    await withFixtureTenant(admin, tenantId, () =>
      admin.query(
        "UPDATE web_chat_uploads SET created_at=now()-interval '2 days',expires_at=now()-interval '1 day' WHERE id=$1",
        [sibling.id],
      ),
    );
    await assert.rejects(resolve([sibling.id]), /media unavailable/);
    assert.equal((await run("RETENTION_SWEEP")).webChatUploads, 1);
    assert.equal((await run("DELETE", scope)).webChatUploads, 1);
    await assert.rejects(resolve([id]), /media unavailable/);
    assert.equal((await resolve([shared.id], other))[0].id, shared.id);
    const removed = await run("DELETE", other, async (job, lease) => {
      const targets = await privacy.targets(job);
      assert.equal(targets.length, 1);
      const [target] = targets;
      assert.equal(target.type, "MEDIA_OBJECT");
      await privacy.beginTargetExternal(job, lease, target);
      assert.equal(stored.delete(target.objectKey), true);
      await privacy.markTargetExternal(job, lease, target);
    });
    assert.equal(removed.mediaObjects, 1);
    assert.equal(removed.webChatUploads, 1);
    assert.equal((await run("EXPORT")).webChatUploads, undefined);
  } finally {
    await privacy.close();
  }
}
