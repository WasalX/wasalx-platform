import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import {
  MediaValidationError,
  type MediaService,
} from "../../../packages/core/src/media.js";

// The caller verifies a worker capability bound to this tenant and upload ID.
// Hold the privacy fence and this reservation through the bounded scan/store.
// MediaService uses its usual independent durable staging transactions.
export async function storeWebChatUpload(
  client: PoolClient,
  media: MediaService,
  input: { tenantId: string; id: string; bytes: Uint8Array },
) {
  const { tenantId, id, bytes } = input;
  const denied = new Error("Web chat upload unavailable");
  if (
    client.getTransactionStatus() !== "T" ||
    !(bytes instanceof Uint8Array) ||
    !bytes.length ||
    ![tenantId, id].every(
      (value) =>
        typeof value === "string" &&
        /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(value),
    )
  )
    throw denied;
  const hash = createHash("sha256").update(bytes).digest("hex");
  try {
    await client.query(
      "SELECT pg_advisory_xact_lock_shared(hashtextextended($1,0))",
      [`privacy:${tenantId}`],
    );
    const values = [tenantId, id, hash, bytes.byteLength];
    const { rows } = await client.query<{
      mime: string;
      days: number;
      ready: boolean;
    }>(
      `SELECT u.mime_type AS mime,p.media_days AS days,u.media_object_id IS NOT NULL AS ready
         FROM web_chat_uploads u
         JOIN retention_policies p ON p.tenant_id=u.tenant_id AND p.state='ACTIVE'
        WHERE u.tenant_id=$1 AND u.id=$2 AND u.content_sha256=$3 AND u.byte_size=$4
          AND u.direction='INBOUND' AND u.expires_at>clock_timestamp()
          AND u.created_at+make_interval(days=>p.media_days)>clock_timestamp()
          AND NOT EXISTS (SELECT FROM privacy_jobs j WHERE j.tenant_id=u.tenant_id AND j.job_type='DELETE'
            AND j.state IN ('QUEUED','RUNNING','FAILED_RETRYABLE'))
        FOR UPDATE OF u`,
      values,
    );
    const upload = rows[0];
    if (!upload) throw denied;
    // A retry still needs the control API's live resolution before acknowledgement.
    if (upload.ready) return;
    const { record } = await media.ingest({
      tenantId,
      bytes,
      declaredMime: upload.mime,
      retentionDays: upload.days,
      filename: "attachment",
      issueSignedUrl: false,
    });
    if (
      record.tenantId !== tenantId ||
      record.sha256 !== hash ||
      record.byteSize !== bytes.length ||
      record.mimeType !== upload.mime ||
      record.scanState !== "CLEAN"
    )
      throw denied;
    const result = await client.query(
      `UPDATE web_chat_uploads u SET media_object_id=m.id FROM media_objects m
        WHERE u.tenant_id=$1 AND u.id=$2 AND u.content_sha256=$3 AND u.byte_size=$4
          AND u.media_object_id IS NULL AND u.expires_at>clock_timestamp()
          AND m.tenant_id=u.tenant_id AND m.id=$5 AND m.sha256=u.content_sha256
          AND m.mime_type=u.mime_type AND m.byte_size=u.byte_size
          AND m.scan_state='CLEAN' AND m.expires_at>clock_timestamp()
          AND NOT EXISTS (SELECT FROM privacy_job_targets p WHERE p.tenant_id=m.tenant_id
            AND p.target_type='MEDIA_OBJECT' AND p.target_id=m.id::text
            AND p.state IN ('PENDING','EXTERNAL_COMPLETE','COMPLETE'))`,
      [...values, record.id],
    );
    if (result.rowCount !== 1) throw denied;
    await client.query(
      `INSERT INTO audit_events(tenant_id,actor_type,actor_id,action,target_type,target_id,request_id)
       VALUES ($1,'SYSTEM','connector-worker','web_chat.upload_scanned','web_chat_upload',$2,$2)`,
      [tenantId, id],
    );
  } catch (error) {
    if (error instanceof MediaValidationError) throw error;
    throw denied;
  }
}
