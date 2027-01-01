import type { PoolClient } from "pg";
import {
  backoffMs,
  DEFAULT_MAX_ATTEMPTS,
} from "../../../packages/core/src/delivery.js";

type Binding = { tenantId: string; connectionId: string; revisionId: string };
type MessageIds = { conversationId: string; messageId: string };
export type CanonicalAutomationWork = Readonly<Binding & MessageIds>;

type Claim = {
  id: string;
  revision_id: string;
  connection_version: string;
  attempts: number;
};

async function admitted(client: PoolClient, tenantId: string) {
  if (client.getTransactionStatus() !== "T")
    throw new Error("Canonical automation requires a tenant transaction");

  // Match canonical persistence and privacy discovery. Take a fresh snapshot
  // after acquiring the shared fence, including when a delete just finished.
  const lock = await client.query<{ acquired: boolean }>(
    `SELECT pg_try_advisory_xact_lock_shared(
       hashtextextended('privacy:'||app.current_tenant_id()::text,0)) AS acquired
     WHERE app.current_tenant_id()=$1 AND current_setting('transaction_isolation')='read committed'
       AND app.lock_current_active_tenant_for_event_admission()`,
    [tenantId],
  );
  if (!lock.rows[0]?.acquired) return false;
  const deletion = await client.query(
    `SELECT 1 FROM privacy_jobs WHERE tenant_id=$1 AND job_type='DELETE'
       AND state IN ('QUEUED','RUNNING','FAILED_RETRYABLE') LIMIT 1`,
    [tenantId],
  );
  return deletion.rowCount === 0;
}

// Reconstruct the scope from the immutable message and revision references.
// Keep the address in Postgres, including for a STOP received during backoff.
async function lockMessage(
  client: PoolClient,
  tenantId: string,
  messageId: string,
  revisionId: string,
) {
  const { rows } = await client.query<{
    conversation_id: string;
    connection_id: string;
    version: string;
    allowed: boolean;
  }>(
    `WITH binding AS MATERIALIZED (
       SELECT v.id AS conversation_id,c.id AS connection_id,c.version,
         app.lock_automation_channel(c.channel_type_id,c.provider_adapter_id) AS channel_key,
         s.address_type,s.address_value
       FROM messaging_messages m
       JOIN messaging_conversations v ON v.tenant_id=m.tenant_id AND v.id=m.conversation_id
       JOIN messaging_participant_addresses s ON s.tenant_id=m.tenant_id
         AND s.conversation_id=v.id AND s.id=m.sender_address_id
       JOIN messaging_connections c ON c.tenant_id=v.tenant_id AND c.id=v.connection_id
         AND c.channel_type_id=v.channel_type_id
       JOIN messaging_connection_revisions r ON r.tenant_id=c.tenant_id
         AND r.connection_id=c.id AND r.id=c.active_revision_id
       WHERE m.tenant_id=$1 AND m.id=$2 AND r.id=$3
         AND m.direction='INBOUND' AND m.redacted_at IS NULL AND v.state='OPEN'
         AND c.state='WORKING' AND r.state='ACTIVE'
         AND m.legacy_normalized_message_id IS NULL AND v.legacy_whatsapp_group_id IS NULL
         AND c.legacy_connection_id IS NULL
         AND COALESCE(LEAST(m.retention_expires_at,v.retention_expires_at,s.retention_expires_at),
                      'infinity'::timestamptz)>clock_timestamp()
         AND NOT EXISTS (
           SELECT 1 FROM privacy_job_targets p
           JOIN privacy_jobs j ON j.tenant_id=p.tenant_id AND j.id=p.job_id
             AND j.job_type IN ('DELETE','RETENTION_SWEEP')
           WHERE p.tenant_id=m.tenant_id AND p.state IN ('PENDING','EXTERNAL_COMPLETE','COMPLETE')
             AND (p.target_type,p.target_id) IN (
               ('MESSAGING_MESSAGE',m.id::text),('MESSAGING_CONVERSATION',v.id::text),
               ('MESSAGING_PARTICIPANT_ADDRESS',s.id::text),('MESSAGING_CONNECTION',c.id::text),
               ('MESSAGING_CONNECTION_REVISION',r.id::text),('MESSAGING_CHANNEL_TYPE',c.channel_type_id::text),
               ('MESSAGING_PROVIDER_ADAPTER',c.provider_adapter_id::text)))
       FOR SHARE OF m,v,s,c,r
     )
     SELECT conversation_id,connection_id,version,
       CASE WHEN channel_key='SMS' THEN address_type='PHONE'
         AND app.sms_sending_allowed($1,address_value) ELSE true END AS allowed
     FROM binding WHERE channel_key IS NOT NULL`,
    [tenantId, messageId, revisionId],
  );
  return rows[0];
}

/** Bind to verified server context. Only the newly inserted, non-STOP path
 * in canonical inbound may call this hook. Never enqueue a legacy projection. */
export function createCanonicalAutomationEnqueuer({
  tenantId,
  connectionId,
  revisionId,
}: Binding) {
  return async (
    client: PoolClient,
    { conversationId, messageId }: MessageIds,
  ): Promise<void> => {
    if (!(await admitted(client, tenantId)))
      throw new Error("Canonical automation unavailable");
    const row = await lockMessage(client, tenantId, messageId, revisionId);
    if (
      !row ||
      row.connection_id !== connectionId ||
      row.conversation_id !== conversationId
    )
      throw new Error("Canonical automation binding unavailable");
    if (row.allowed !== true) return;
    await client.query(
      `INSERT INTO messaging_automation_work (tenant_id,id,revision_id,connection_version)
       VALUES ($1,$2,$3,$4) ON CONFLICT (tenant_id,id) DO NOTHING`,
      [tenantId, messageId, revisionId, row.version],
    );
  };
}

type Result = "completed" | "discarded" | "retry" | "failed";

/** Process one item in a caller-owned READ COMMITTED tenant transaction.
 * The callback must only write intents using this client. No network effects
 * or transaction control. Commit even on retry/failed to retain the outcome.
 * Transaction rollback releases the claim and undoes every callback write. */
export async function processNextCanonicalAutomation(
  client: PoolClient,
  tenantId: string,
  handle: (client: PoolClient, work: CanonicalAutomationWork) => Promise<void>,
): Promise<Result | "idle"> {
  if (!(await admitted(client, tenantId))) return "idle";
  const {
    rows: [claim],
  } = await client.query<Claim>(
    `SELECT id,revision_id,connection_version,attempts FROM messaging_automation_work
     WHERE tenant_id=$1 AND state='PENDING' AND due_at<=statement_timestamp()
     ORDER BY due_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`,
    [tenantId],
  );
  if (!claim) return "idle";

  const attempt = claim.attempts + 1;
  const finish = async (result: Result) => {
    const retry = result === "retry";
    const update = await client.query(
      `UPDATE messaging_automation_work
       SET state=$3,attempts=attempts+1,updated_at=clock_timestamp(),
         due_at=clock_timestamp()+$4::integer*interval '1 millisecond'
       WHERE tenant_id=$1 AND id=$2 AND state='PENDING' AND attempts=$5`,
      [
        tenantId,
        claim.id,
        retry ? "PENDING" : result.toUpperCase(),
        retry ? backoffMs(attempt) : null,
        claim.attempts,
      ],
    );
    if (update.rowCount !== 1)
      throw new Error("Canonical automation claim lost");
    return result;
  };

  const current = () =>
    lockMessage(client, tenantId, claim.id, claim.revision_id);
  const row = await current();
  if (row?.allowed !== true || row.version !== claim.connection_version)
    return finish("discarded");

  await client.query("SAVEPOINT canonical_automation");
  let result: Result;
  try {
    await handle(client, {
      tenantId,
      connectionId: row.connection_id,
      revisionId: claim.revision_id,
      conversationId: row.conversation_id,
      messageId: claim.id,
    });
    // The retention deadline can pass even with the source rows locked.
    const after = await current();
    result =
      after?.allowed === true && after.version === claim.connection_version
        ? "completed"
        : "discarded";
  } catch {
    // Never persist or log a handler exception: it can contain message data.
    result = attempt < DEFAULT_MAX_ATTEMPTS ? "retry" : "failed";
  }
  if (result !== "completed")
    await client.query("ROLLBACK TO SAVEPOINT canonical_automation");
  await client.query("RELEASE SAVEPOINT canonical_automation");
  return finish(result);
}
