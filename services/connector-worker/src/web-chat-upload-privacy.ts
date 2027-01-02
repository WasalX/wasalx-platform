import type { PoolClient } from "pg";
import type { ExportRows } from "./privacy-export-parts.js";
import type { PrivacyJob } from "./privacy-repository.js";

function subject(job: PrivacyJob) {
  if (job.scopeType === "TENANT") return [job.tenantId, null];
  if (job.scopeType === "PARTICIPANT" && job.scopeValue)
    return [job.tenantId, job.scopeValue];
  return null;
}

export async function exportWebChatUploads(
  job: PrivacyJob,
  rows: ExportRows,
  tooLarge: () => Error,
) {
  const values = subject(job);
  if (job.jobType !== "EXPORT" || !values) return [];
  return rows(
    "webChatUploads",
    ["id"],
    `SELECT id,connection_id,visitor_address,direction,mime_type,byte_size,created_at,expires_at,
            media_object_id IS NOT NULL AS scanned
       FROM web_chat_uploads
      WHERE tenant_id=$1 AND ($2::text IS NULL OR visitor_address=$2)
      ORDER BY id`,
    values,
    tooLarge,
  );
}

export async function finalizeWebChatUploads(
  client: PoolClient,
  job: PrivacyJob,
) {
  const values = subject(job);
  if (job.jobType === "DELETE" && values) {
    const result = await client.query(
      `DELETE FROM web_chat_uploads WHERE tenant_id=$1 AND ($2::text IS NULL OR visitor_address=$2)`,
      values,
    );
    return result.rowCount ?? 0;
  }
  if (job.jobType !== "RETENTION_SWEEP") return 0;
  const result = await client.query(
    `DELETE FROM web_chat_uploads u USING retention_policies p
      WHERE u.tenant_id=$1 AND p.tenant_id=u.tenant_id AND p.state='ACTIVE'
        AND LEAST(u.expires_at,u.created_at+make_interval(days=>p.media_days))<=$2::timestamptz
        AND NOT app.has_applicable_privacy_hold('PARTICIPANT',u.visitor_address)`,
    [job.tenantId, job.createdAt],
  );
  return result.rowCount ?? 0;
}
