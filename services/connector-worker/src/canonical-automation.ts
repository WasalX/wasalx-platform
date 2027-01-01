import type { PoolClient } from "pg";
import {
  backoffMs,
  DEFAULT_MAX_ATTEMPTS,
} from "../../../packages/core/src/delivery.js";

type Binding = { tenantId: string; connectionId: string; revisionId: string };
type MessageIds = { conversationId: string; messageId: string };
export type CanonicalAutomationWork = Readonly<Binding & MessageIds>;

type Route = {
  revisionId: string;
  connectionVersion: string;
  routeId: string;
  routeVersion: string;
};
type VerifiedRoute = Binding &
  Route & { channelType: string; provider: string };
type Claim = Route & {
  id: string;
  identity_digest: Buffer;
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

// The address and catalog rows can change in place. Bind their actual values
// to this message, without returning an address or a reusable sender hash.
async function lockMessage(
  client: PoolClient,
  tenantId: string,
  messageId: string,
  { revisionId, connectionVersion, routeId, routeVersion }: Route,
) {
  const { rows } = await client.query<{
    conversation_id: string;
    connection_id: string;
    channel_key: string;
    provider_key: string;
    identity_digest: Buffer;
    allowed: boolean;
  }>(
    `WITH binding AS MATERIALIZED (
       SELECT v.id AS conversation_id,c.id AS connection_id,c.channel_type_id,c.provider_adapter_id,
         s.id AS sender_id,s.address_type,s.address_value
       FROM messaging_messages m
       JOIN messaging_conversations v ON v.tenant_id=m.tenant_id AND v.id=m.conversation_id
       JOIN messaging_participant_addresses s ON s.tenant_id=m.tenant_id
         AND s.conversation_id=v.id AND s.id=m.sender_address_id
       JOIN messaging_connections c ON c.tenant_id=v.tenant_id AND c.id=v.connection_id
         AND c.channel_type_id=v.channel_type_id
       JOIN messaging_connection_revisions r ON r.tenant_id=c.tenant_id
         AND r.connection_id=c.id AND r.id=c.active_revision_id
       JOIN messaging_webhook_routes w ON w.tenant_id=c.tenant_id AND w.connection_id=c.id
         AND w.id=$5 AND w.version=$6 AND w.state='ACTIVE'
       WHERE m.tenant_id=$1 AND m.id=$2 AND r.id=$3 AND c.version=$4
         AND s.address_sha256=encode(sha256(convert_to(s.address_value,'UTF8')),'hex')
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
               ('MESSAGING_PROVIDER_ADAPTER',c.provider_adapter_id::text),('MESSAGING_WEBHOOK_ROUTE',w.id::text)))
       FOR SHARE OF m,v,s,c,r,w
     )
     SELECT conversation_id,connection_id,channel_key,provider_key,
       sha256(convert_to(jsonb_build_array($1::uuid,$2::uuid,connection_id,conversation_id,
         channel_type_id,channel_key,provider_adapter_id,provider_key,
         sender_id,address_type,address_value)::text,'UTF8')) AS identity_digest,
       CASE WHEN channel_key='SMS' THEN address_type='PHONE'
         AND app.sms_sending_allowed($1,address_value) ELSE true END AS allowed
     FROM binding
     JOIN LATERAL app.lock_automation_channel(channel_type_id,provider_adapter_id) ON true`,
    [tenantId, messageId, revisionId, connectionVersion, routeId, routeVersion],
  );
  return rows[0];
}

/** Only for the newly inserted, non-STOP path in verified webhook admission.
 * Chat sessions and ticket intake have their own trust boundaries. */
export function createCanonicalAutomationEnqueuer(context: VerifiedRoute) {
  const { tenantId, connectionId, channelType, provider, ...route } = context;
  const { revisionId, connectionVersion, routeId, routeVersion } = route;
  return async (
    client: PoolClient,
    { conversationId, messageId }: MessageIds,
  ): Promise<void> => {
    if (!(await admitted(client, tenantId)))
      throw new Error("Canonical automation unavailable");
    const row = await lockMessage(client, tenantId, messageId, route);
    if (
      !row ||
      row.connection_id !== connectionId ||
      row.channel_key !== channelType ||
      row.provider_key !== provider ||
      row.conversation_id !== conversationId
    )
      throw new Error("Canonical automation binding unavailable");
    if (row.allowed !== true) return;
    await client.query(
      `INSERT INTO messaging_automation_work
         (tenant_id,id,revision_id,connection_version,route_id,route_version,identity_digest)
       VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (tenant_id,id) DO NOTHING`,
      [
        tenantId,
        messageId,
        revisionId,
        connectionVersion,
        routeId,
        routeVersion,
        row.identity_digest,
      ],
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
    `SELECT id,revision_id AS "revisionId",connection_version AS "connectionVersion",
       route_id AS "routeId",route_version AS "routeVersion",identity_digest,attempts
     FROM messaging_automation_work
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

  const current = async () => {
    const row = await lockMessage(client, tenantId, claim.id, claim);
    return row?.allowed === true &&
      row.identity_digest.equals(claim.identity_digest)
      ? row
      : undefined;
  };
  const row = await current();
  if (!row) return finish("discarded");

  await client.query("SAVEPOINT canonical_automation");
  let result: Result;
  try {
    await handle(client, {
      tenantId,
      connectionId: row.connection_id,
      revisionId: claim.revisionId,
      conversationId: row.conversation_id,
      messageId: claim.id,
    });
    // The retention deadline can pass even with the source rows locked.
    result = (await current()) ? "completed" : "discarded";
  } catch {
    // Never persist or log a handler exception: it can contain message data.
    result = attempt < DEFAULT_MAX_ATTEMPTS ? "retry" : "failed";
  }
  if (result !== "completed")
    await client.query("ROLLBACK TO SAVEPOINT canonical_automation");
  await client.query("RELEASE SAVEPOINT canonical_automation");
  return finish(result);
}
