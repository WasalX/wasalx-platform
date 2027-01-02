import type { PoolClient } from "pg";
import type { ExportRows } from "./privacy-export-parts.js";
import type { PrivacyJob } from "./privacy-repository.js";

type Scope = Pick<
  PrivacyJob,
  "tenantId" | "scopeType" | "scopeValue" | "jobType"
>;

function subject(job: Scope) {
  if (job.scopeType === "TENANT") return [job.tenantId, null];
  if (job.scopeType === "PARTICIPANT" && job.scopeValue)
    return [job.tenantId, job.scopeValue];
  return null;
}

export async function exportWebChatSessions(
  job: Scope,
  rows: ExportRows,
  tooLarge: () => Error,
) {
  const values = subject(job);
  if (!values || job.jobType !== "EXPORT") return [];
  return rows(
    "webChatSessions",
    ["id"],
    `SELECT id,connection_id,revision_id,visitor_address,contact_name,contact_email,issued_at,expires_at,revoked_at
       FROM web_chat_sessions
      WHERE tenant_id=$1 AND ($2::text IS NULL OR visitor_address=$2)
      ORDER BY id`,
    values,
    tooLarge,
  );
}

// Called under the privacy job lease and tenant hold lock. Proof hashes have
// no visitor link and must survive even tenant-wide session erasure.
export async function finalizeWebChatSessions(client: PoolClient, job: Scope) {
  const values = subject(job);
  if (job.jobType === "DELETE" && values) {
    const result = await client.query(
      `DELETE FROM web_chat_sessions
        WHERE tenant_id=$1 AND ($2::text IS NULL OR visitor_address=$2)`,
      values,
    );
    return result.rowCount ?? 0;
  }
  if (job.jobType !== "RETENTION_SWEEP") return 0;
  await client.query(
    "DELETE FROM web_chat_nonce_claims WHERE tenant_id=$1 AND expires_at<=statement_timestamp()",
    [job.tenantId],
  );
  const result = await client.query(
    `DELETE FROM web_chat_sessions s
      WHERE tenant_id=$1 AND expires_at<=statement_timestamp()
        AND NOT EXISTS (
          SELECT FROM privacy_legal_holds h
           WHERE h.tenant_id=s.tenant_id AND h.state='ACTIVE'
             AND (h.expires_at IS NULL OR h.expires_at>statement_timestamp())
             AND (h.scope_type='TENANT' OR (h.scope_type='PARTICIPANT' AND h.scope_value=s.visitor_address))
        )`,
    [job.tenantId],
  );
  return result.rowCount ?? 0;
}
