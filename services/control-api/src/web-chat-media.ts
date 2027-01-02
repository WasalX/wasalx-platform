import { createHash } from "node:crypto";
import { MEDIA_LIMITS, validateMediaBytes } from "@wasalx/core/media";
import { MAX_MESSAGE_ATTACHMENTS } from "@wasalx/core/messaging-contract";
import type { PoolClient } from "pg";
import { appendAuditEvent } from "./audit.js";

type Visitor = {
  tenantId: string;
  connectionId: string;
  visitorAddress: string;
};
type Scope = Visitor & {
  direction: "INBOUND" | "OUTBOUND";
  /** Recheck the bearer, origin, route and revision under lock in this transaction. */
  lockVisitor(
    client: PoolClient,
  ): Promise<(Visitor & { expiresAt: number }) | null>;
};

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u;
const unavailable = () => new Error("Web chat media unavailable");

function digest(value: string | Uint8Array) {
  return createHash("sha256").update(value).digest("hex");
}

// Use the caller's locked, authenticated visitor transaction, including when
// rechecking attachments immediately before canonical message persistence.
async function lockScope(client: PoolClient, scope: Scope) {
  const { tenantId, connectionId, visitorAddress, direction } = scope;
  if (
    client.getTransactionStatus() !== "T" ||
    direction !== "INBOUND" ||
    !uuid.test(tenantId) ||
    !uuid.test(connectionId) ||
    !/^(anonymous|verified):[a-f0-9]{64}$/u.test(visitorAddress)
  )
    throw unavailable();
  await client.query(
    "SELECT pg_advisory_xact_lock_shared(hashtextextended($1,0))",
    [`privacy:${tenantId}`],
  );
  const visitor = await scope.lockVisitor(client);
  if (
    !visitor ||
    visitor.tenantId !== tenantId ||
    visitor.connectionId !== connectionId ||
    visitor.visitorAddress !== visitorAddress ||
    !Number.isSafeInteger(visitor.expiresAt)
  )
    throw unavailable();
  const { rows } = await client.query<{ days: number }>(
    `SELECT p.media_days AS days FROM messaging_connections c
       JOIN messaging_connection_revisions r ON r.tenant_id=c.tenant_id AND r.connection_id=c.id
         AND r.id=c.active_revision_id AND r.state='ACTIVE'
       JOIN retention_policies p ON p.tenant_id=c.tenant_id AND p.state='ACTIVE'
       JOIN messaging_channel_types t ON t.tenant_id=c.tenant_id AND t.id=c.channel_type_id
       JOIN messaging_provider_adapters a ON a.tenant_id=c.tenant_id AND a.id=c.provider_adapter_id
         AND a.channel_type_id=t.id
      WHERE c.tenant_id=$1 AND c.id=$2 AND c.state='WORKING' AND c.legacy_connection_id IS NULL
        AND a.provider_key='web-chat' AND a.state='ACTIVE' AND t.channel_key='WEB_CHAT' AND t.state='ACTIVE'
        AND to_timestamp($4)>clock_timestamp() AND app.lock_current_active_tenant_for_event_admission()
        AND NOT EXISTS (SELECT FROM privacy_jobs j WHERE j.tenant_id=c.tenant_id AND j.job_type='DELETE'
          AND j.state IN ('QUEUED','RUNNING','FAILED_RETRYABLE')
          AND (j.scope_type='TENANT' OR (j.scope_type='PARTICIPANT' AND j.scope_value=$3)))
      FOR SHARE OF c,r,p,t,a`,
    [tenantId, connectionId, visitorAddress, visitor.expiresAt],
  );
  if (!rows[0]) throw unavailable();
  return { days: rows[0].days, validUntil: visitor.expiresAt };
}

export async function reserveWebChatUpload(
  client: PoolClient,
  scope: Scope,
  input: {
    operationId: string;
    mimeType: string;
    bytes: Uint8Array;
    requestId: string;
    traceId: string;
  },
) {
  if (
    typeof input.operationId !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/u.test(input.operationId) ||
    !(input.bytes instanceof Uint8Array) ||
    typeof input.mimeType !== "string" ||
    !Object.hasOwn(MEDIA_LIMITS, input.mimeType)
  )
    throw unavailable();
  const mime = validateMediaBytes(input.bytes, input.mimeType);
  const values = [
    scope.tenantId,
    scope.connectionId,
    scope.visitorAddress,
    digest(input.operationId),
    digest(input.bytes),
    mime,
    input.bytes.byteLength,
  ];
  try {
    const { days, validUntil } = await lockScope(client, scope);
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO web_chat_uploads
        (tenant_id,connection_id,visitor_address,operation_hash,content_sha256,mime_type,byte_size,expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,statement_timestamp()+make_interval(days=>$8))
       ON CONFLICT (tenant_id,connection_id,visitor_address,direction,operation_hash) DO NOTHING RETURNING id`,
      [...values, days],
    );
    const id = inserted.rows[0]?.id;
    if (id) {
      await appendAuditEvent(client, {
        tenantId: scope.tenantId,
        actorType: "SYSTEM",
        actorId: "web-chat",
        action: "web_chat.upload_reserved",
        targetType: "web_chat_upload",
        targetId: id,
        requestId: input.requestId,
        metadata: { traceId: input.traceId },
      });
      const live = await client.query(
        "SELECT 1 WHERE to_timestamp($1)>clock_timestamp()",
        [validUntil],
      );
      if (live.rowCount !== 1) throw unavailable();
      return { id, ready: false };
    }
    // A fresh statement sees a simultaneous winner under READ COMMITTED.
    const { rows } = await client.query<{ id: string; ready: boolean }>(
      `SELECT id,media_object_id IS NOT NULL AS ready FROM web_chat_uploads
       WHERE tenant_id=$1 AND connection_id=$2 AND visitor_address=$3 AND direction='INBOUND'
         AND operation_hash=$4 AND content_sha256=$5 AND mime_type=$6 AND byte_size=$7
         AND LEAST(expires_at,to_timestamp($8),created_at+make_interval(days=>$9))>clock_timestamp()`,
      [...values, validUntil, days],
    );
    if (!rows[0]) throw unavailable();
    if (rows[0].ready) await resolveWebChatMedia(client, scope, [rows[0].id]);
    return rows[0];
  } catch {
    throw unavailable();
  }
}

export async function resolveWebChatMedia(
  client: PoolClient,
  scope: Scope,
  ids: readonly string[],
) {
  if (
    !Array.isArray(ids) ||
    ids.length < 1 ||
    ids.length > MAX_MESSAGE_ATTACHMENTS ||
    ids.some((id) => typeof id !== "string" || !uuid.test(id)) ||
    new Set(ids).size !== ids.length
  )
    throw unavailable();
  try {
    const { days, validUntil } = await lockScope(client, scope);
    const { rows } = await client.query<{
      id: string;
      mimeType: string;
      byteSize: number;
      expiresAt: Date;
    }>(
      `SELECT u.id,u.mime_type AS "mimeType",u.byte_size AS "byteSize",
              LEAST(u.expires_at,m.expires_at,u.created_at+make_interval(days=>$5)) AS "expiresAt"
         FROM unnest($4::uuid[]) WITH ORDINALITY AS requested(id,position)
         JOIN web_chat_uploads u ON u.tenant_id=$1 AND u.id=requested.id
         JOIN media_objects m ON m.tenant_id=u.tenant_id AND m.id=u.media_object_id
           AND m.sha256=u.content_sha256 AND m.mime_type=u.mime_type AND m.byte_size=u.byte_size
        WHERE u.connection_id=$2 AND u.visitor_address=$3 AND u.direction='INBOUND'
          AND m.scan_state='CLEAN' AND to_timestamp($6)>clock_timestamp()
          AND LEAST(u.expires_at,m.expires_at,u.created_at+make_interval(days=>$5))>clock_timestamp()
          AND NOT EXISTS (SELECT FROM privacy_job_targets p WHERE p.tenant_id=m.tenant_id
            AND p.target_type='MEDIA_OBJECT' AND p.target_id=m.id::text
            AND p.state IN ('PENDING','EXTERNAL_COMPLETE','COMPLETE'))
        ORDER BY requested.position`,
      [
        scope.tenantId,
        scope.connectionId,
        scope.visitorAddress,
        ids,
        days,
        validUntil,
      ],
    );
    if (rows.length !== ids.length) throw unavailable();
    return rows.map(({ id, mimeType, byteSize, expiresAt }, index) => {
      if (
        id !== ids[index] ||
        !Object.hasOwn(MEDIA_LIMITS, mimeType) ||
        !Number.isSafeInteger(byteSize) ||
        byteSize < 1 ||
        byteSize > MEDIA_LIMITS[mimeType]
      )
        throw unavailable();
      return {
        id,
        tenantId: scope.tenantId,
        connectionId: scope.connectionId,
        visitorAddress: scope.visitorAddress,
        direction: "INBOUND" as const,
        mimeType,
        byteSize,
        scanState: "CLEAN" as const,
        expiresAt: expiresAt.toISOString(),
      };
    });
  } catch {
    throw unavailable();
  }
}
