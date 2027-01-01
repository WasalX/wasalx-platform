import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { ChannelCapabilitiesSchema, ParticipantAddressSchema } from "../../../packages/core/src/messaging-contract.js";
import { isOwnedSecretReference } from "../../../packages/core/src/secret-reference.js";
import { ZammadClient, ZammadError } from "../../../packages/zammad/src/client.js";
import type { SecretResolver } from "./secrets.js";

const scope = z.strictObject({
  tenantId: z.uuid(),
  connectionId: z.uuid(),
  revisionId: z.uuid(),
  conversationId: z.uuid(),
  messageId: z.uuid(),
});
type Work = Readonly<z.infer<typeof scope>>;
type Dependencies = { pool: Pool; secrets: SecretResolver; fetchImpl?: typeof fetch };
type Route = {
  instance_id: string;
  base_url: string;
  service_secret_reference: string;
  channel_type_id: string;
  channel_key: string;
  provider_key: string;
  version: string;
  external_conversation_id: string;
  external_message_id: string;
  sender_address_id: string;
  text_content: string;
  expires: string | null;
  destination: unknown;
  capability_snapshot: unknown;
  recipient_addresses: unknown;
};
const destination = z.strictObject({ groupId: z.string().regex(/^[1-9]\d{0,9}$/u) });

function deny(): never {
  throw new ZammadError("Canonical handoff is unavailable", false);
}
function uncertain(): never {
  throw new ZammadError("Canonical handoff awaits confirmation", true);
}
function identifier(id: unknown) {
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) deny();
  return id;
}

async function route(client: PoolClient, work: Work) {
  const { tenantId, connectionId, revisionId, conversationId, messageId } = work;
  if (client.getTransactionStatus() !== "T" || !scope.safeParse(work).success) deny();
  const lock = await client.query(
    `SELECT pg_try_advisory_xact_lock_shared(hashtextextended('privacy:'||app.current_tenant_id()::text,0)) AS acquired
     WHERE app.current_tenant_id()=$1 AND current_setting('transaction_isolation')='read committed'
       AND app.lock_current_active_tenant_for_event_admission()`,
    [tenantId],
  );
  if (!lock.rows[0]?.acquired) uncertain();
  const { rows } = await client.query<Route>(
    `SELECT z.id AS instance_id,z.base_url,z.service_secret_reference,c.channel_type_id,
            t.channel_key,t.provider_key,c.version,v.external_conversation_id,m.external_message_id,
            m.sender_address_id,m.text_content,m.recipient_addresses,r.capability_snapshot,
            r.configuration->'zammadHandoff' AS destination,
            least(v.retention_expires_at,s.retention_expires_at,m.retention_expires_at)::text AS expires
       FROM messaging_connections c
       JOIN messaging_connection_revisions r ON r.tenant_id=c.tenant_id AND r.connection_id=c.id
         AND r.id=c.active_revision_id AND r.id=$3 AND r.state='ACTIVE'
       JOIN LATERAL app.lock_handoff_catalog(c.channel_type_id,c.provider_adapter_id,r.capability_snapshot) t ON true
       JOIN zammad_instances z ON z.tenant_id=c.tenant_id AND z.id=t.instance_id AND z.state='WORKING'
       JOIN messaging_conversations v ON v.tenant_id=c.tenant_id AND v.connection_id=c.id
         AND v.id=$4 AND v.channel_type_id=c.channel_type_id AND v.state='OPEN'
       JOIN messaging_messages m ON m.tenant_id=v.tenant_id AND m.conversation_id=v.id AND m.id=$5
       JOIN messaging_participant_addresses s ON s.tenant_id=m.tenant_id AND s.conversation_id=v.id
         AND s.id=m.sender_address_id
      WHERE c.tenant_id=$1 AND c.id=$2 AND c.state='WORKING' AND c.legacy_connection_id IS NULL
        AND v.legacy_whatsapp_group_id IS NULL AND m.legacy_normalized_message_id IS NULL
        AND m.direction='INBOUND' AND m.message_type='TEXT' AND m.redacted_at IS NULL
        AND m.text_content IS NOT NULL AND m.content='{}' AND m.created_at>=r.activated_at
        AND coalesce(least(v.retention_expires_at,s.retention_expires_at,m.retention_expires_at),
                     'infinity'::timestamptz)>clock_timestamp()
        AND (t.channel_key<>'SMS' OR (s.address_type='PHONE' AND app.sms_sending_allowed($1,s.address_value)))
        AND NOT EXISTS (SELECT FROM privacy_jobs WHERE tenant_id=c.tenant_id AND job_type='DELETE'
                         AND state IN ('QUEUED','RUNNING','FAILED_RETRYABLE'))
        AND NOT EXISTS (SELECT FROM privacy_job_targets p WHERE p.tenant_id=c.tenant_id
          AND p.state IN ('PENDING','EXTERNAL_COMPLETE','COMPLETE')
          AND (p.target_type,p.target_id) IN (('MESSAGING_CHANNEL_TYPE',c.channel_type_id::text),
            ('MESSAGING_PROVIDER_ADAPTER',c.provider_adapter_id::text),('MESSAGING_CONNECTION',c.id::text),
            ('MESSAGING_CONNECTION_REVISION',r.id::text),('MESSAGING_CONVERSATION',v.id::text),
            ('MESSAGING_MESSAGE',m.id::text),('MESSAGING_PARTICIPANT_ADDRESS',s.id::text)))
      FOR SHARE OF c,r,v,m,s`,
    [tenantId, connectionId, revisionId, conversationId, messageId],
  );
  if (rows.length !== 1) return;
  const row = rows[0];
  const group = destination.safeParse(row.destination).data;
  const capabilities = ChannelCapabilitiesSchema.safeParse(row.capability_snapshot).data;
  // No implicit private route on transports that can also carry public traffic.
  if (
    !group ||
    !capabilities?.text ||
    !capabilities.direct ||
    capabilities.groups ||
    capabilities.threads ||
    capabilities.publicComments ||
    capabilities.publicCommentReplies ||
    capabilities.privateReplyFromCommentWindowSeconds !== null ||
    !Object.hasOwn(row.capability_snapshot as object, "publicComments") ||
    !z.tuple([ParticipantAddressSchema]).safeParse(row.recipient_addresses).success ||
    !row.text_content.trim() ||
    row.external_conversation_id.length > 255 ||
    [row.external_conversation_id, row.external_message_id].some((id) => id.trim() !== id)
  )
    return;
  const { groupId } = group;
  const digest = createHash("sha256")
    .update(
      JSON.stringify([
        "canonical",
        tenantId,
        connectionId,
        revisionId,
        conversationId,
        row.version,
        row.channel_type_id,
        row.channel_key,
        row.provider_key,
        row.instance_id,
        row.base_url,
        groupId,
        row.sender_address_id,
        row.external_conversation_id,
      ]),
    )
    .digest("hex");
  return { ...row, groupId, digest };
}

type Target = NonNullable<Awaited<ReturnType<typeof route>>>;

/** Called only from authenticated, unsuppressed routing inside its tenant transaction.
 * The optional destination is server-approved configuration on the immutable revision. */
export async function enqueueCanonicalZammadHandoff(client: PoolClient, work: Work) {
  const target = await route(client, work);
  if (!target) return false;
  const inserted = await client.query(
    `INSERT INTO messaging_handoff_intents (tenant_id,id,conversation_id,route_digest)
     VALUES ($1,$2,$3,$4) ON CONFLICT (tenant_id,id) DO NOTHING`,
    [work.tenantId, work.messageId, work.conversationId, target.digest],
  );
  return inserted.rowCount === 1;
}

async function transaction<T>(pool: Pool, work: Work, run: (client: PoolClient, target: Target) => Promise<T>) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id',$1,true),set_config('app.request_id',$2,true)", [
      work.tenantId,
      work.messageId,
    ]);
    // Serialize writers and conflicting FK inserts, then read bindings in a fresh snapshot.
    await client.query("SELECT id FROM messaging_conversations WHERE tenant_id=$1 AND id=$2 FOR UPDATE", [
      work.tenantId,
      work.conversationId,
    ]);
    const target = await route(client, work);
    if (!target) deny();
    const result = await run(client, target);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

type Intent = {
  ticket_id: string | null;
  customer_id: string | null;
  attempt_id: string | null;
  handoff_id: string | null;
  article_id: string | null;
};
type Binding = { customer_id: string; id: string; zammad_ticket_id: string; previous: string | null; valid: boolean };

async function context(client: PoolClient, work: Work, target: Target) {
  const { tenantId, messageId, connectionId, conversationId } = work;
  const intent = (
    await client.query<Intent>(
      `SELECT attempt_id,handoff_id,article_id,customer_id,ticket_id FROM messaging_handoff_intents i
      WHERE tenant_id=$1 AND id=$2 AND conversation_id=$3 AND route_digest=$4
        AND NOT EXISTS (SELECT FROM messaging_handoff_intents other WHERE other.tenant_id=i.tenant_id
          AND other.conversation_id=i.conversation_id AND other.id<>i.id
          AND i.completed_at IS NULL AND other.completed_at IS NULL
          AND (other.attempt_id IS NOT NULL OR (other.created_at,other.id)<(i.created_at,i.id)))
      FOR UPDATE`,
      [tenantId, messageId, conversationId, target.digest],
    )
  ).rows[0];
  if (!intent) deny();
  const { rows } = await client.query<Binding>(
    `SELECT h.id,h.zammad_ticket_id,latest.customer_id,latest.previous,
       (h.messaging_connection_id=$3 AND h.channel_type_id=$4 AND h.zammad_instance_id=$5
        AND h.zammad_group_id=$6 AND h.state='OPEN'
        AND NOT EXISTS (SELECT FROM privacy_job_targets p WHERE p.tenant_id=h.tenant_id
          AND (p.target_type,p.target_id) IN (('ZAMMAD_TICKET',h.zammad_ticket_id),
            ('ZAMMAD_USER',latest.customer_id))
          AND p.state IN ('PENDING','EXTERNAL_COMPLETE','COMPLETE'))) AS valid
       FROM messaging_ticket_handoffs h
       LEFT JOIN LATERAL (
         SELECT m.external_message_id AS previous,i.customer_id FROM messaging_handoff_intents i
          JOIN messaging_messages m ON m.tenant_id=i.tenant_id AND m.id=i.id
         WHERE i.tenant_id=h.tenant_id AND i.handoff_id=h.id AND i.route_digest=$7
           AND i.ticket_id=h.zammad_ticket_id AND i.conversation_id=h.messaging_conversation_id
         ORDER BY i.completed_at DESC LIMIT 1) latest ON true
      WHERE h.tenant_id=$1 AND h.messaging_conversation_id=$2 LIMIT 2 FOR UPDATE OF h`,
    [tenantId, conversationId, connectionId, target.channel_type_id, target.instance_id, target.groupId, target.digest],
  );
  const binding = rows[0];
  if (
    intent.attempt_id &&
    ((intent.ticket_id ?? null) !== (binding?.zammad_ticket_id ?? null) ||
      (binding && intent.customer_id !== binding.customer_id))
  )
    deny();
  if (
    rows.length > 1 ||
    (binding && (!binding.valid || !binding.previous)) ||
    (intent.handoff_id && intent.handoff_id !== binding?.id)
  )
    deny();
  return { intent, binding };
}

async function service(deps: Dependencies, client: PoolClient, work: Work, target: Target) {
  const owner = { kind: "zammad", tenantId: work.tenantId, purpose: "service" } as const;
  if (!isOwnedSecretReference(target.service_secret_reference, owner) || !URL.canParse(target.base_url)) deny();
  const url = new URL(target.base_url);
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) deny();
  const { token } = await deps.secrets.resolve(target.service_secret_reference, owner);
  if (!token) deny();
  return new ZammadClient({
    baseUrl: target.base_url,
    token,
    fetchImpl: deps.fetchImpl,
    async beforeRequest() {
      if (
        target.expires &&
        !(await client.query("SELECT 1 WHERE clock_timestamp()<$1::timestamptz", [target.expires])).rowCount
      )
        deny();
    },
  });
}

function identity(work: Work, target: Target) {
  return {
    wasalx_connection_id: work.connectionId,
    wasalx_provider: target.provider_key,
    wasalx_channel: target.channel_key,
    wasalx_conversation_id: target.external_conversation_id,
    // The add-on still sends group_id and the API requires equal destinations.
    wasalx_group_id: target.external_conversation_id,
    wasalx_correlation_key: target.digest,
  };
}

async function verifyTicket(
  zammad: ZammadClient,
  id: number,
  customerId: number,
  work: Work,
  target: Target,
  previous?: string | null,
) {
  const ticket: Record<string, unknown> = await zammad.getTicket(identifier(id));
  if (
    ticket.customer_id !== customerId ||
    ticket.group_id !== Number(target.groupId) ||
    !["open", "new"].includes(String(ticket.state)) ||
    Object.entries(identity(work, target)).some(([key, value]) => ticket[key] !== value) ||
    (ticket.wasalx_message_id !== target.external_message_id && (!previous || ticket.wasalx_message_id !== previous))
  )
    deny();
  return ticket.wasalx_message_id;
}

async function project(
  zammad: ZammadClient,
  work: Work,
  target: Target,
  binding: Binding | undefined,
  attemptId: string,
  fresh: boolean,
  customerId: number,
) {
  const external = target.external_message_id;
  const preferences = {
    wasalx_origin: "provider",
    wasalx_external_message_id: external,
    wasalx_handoff_key: attemptId,
  } as const;
  const ticketMessage = { wasalx_message_id: external };
  let ticket: number;
  if (binding) {
    ticket = identifier(Number(binding.zammad_ticket_id));
  } else if (fresh) {
    const created = await zammad.createTicket({
      title: target.channel_key + " conversation",
      group: target.groupId,
      customerId,
      body: target.text_content,
      articleContentType: "text/plain",
      reference: "WX-" + target.digest.slice(0, 12),
      priority: "2 normal",
      metadata: { ...identity(work, target), ...ticketMessage },
      articlePreferences: preferences,
    });
    ticket = identifier(created.id);
  } else {
    const candidate = await zammad.findByCorrelationKey(target.digest, true);
    if (!candidate) uncertain();
    ticket = identifier(candidate.id);
  }
  const anchor = await verifyTicket(zammad, ticket, customerId, work, target, binding?.previous);
  const find = () => zammad.findTicketArticlePreference(ticket, "wasalx_external_message_id", external, attemptId);
  let article = await find();
  if (binding && fresh && !article) {
    const added = await zammad.addArticle(ticket, {
      type: "wasalx group message",
      internal: false,
      sender: "Customer",
      origin_by_id: customerId,
      content_type: "text/plain",
      body: target.text_content,
      preferences,
    });
    article = await find();
    if (!article || article.id !== identifier(added.id)) uncertain();
  }
  if (!article) uncertain();
  const articleId = String(identifier(article.id));
  if (anchor !== external) {
    await zammad.updateTicket(ticket, ticketMessage);
    await verifyTicket(zammad, ticket, customerId, work, target);
  }
  return { ticketId: String(ticket), articleId };
}

/** Dispatch only committed intents. A search miss after an uncertain write is
 * not proof of absence (Zammad indexing can lag). Never repeat that POST. */
export async function handoffCanonicalMessage(deps: Dependencies, work: Work) {
  const parsed = scope.safeParse(work);
  if (!parsed.success) deny();
  work = parsed.data;
  const { tenantId, connectionId, conversationId, messageId } = work;
  const prepared = await transaction(deps.pool, work, async (client, target) => {
    const { intent, binding } = await context(client, work, target);
    if (intent.article_id) return { receipt: { ticketId: binding.zammad_ticket_id, articleId: intent.article_id } };
    if (intent.attempt_id)
      return { attemptId: intent.attempt_id, customerId: identifier(Number(intent.customer_id)), fresh: false };
    const zammad = await service(deps, client, work, target);
    let customerId: number;
    if (binding) {
      customerId = identifier(Number(binding.customer_id));
      await verifyTicket(zammad, Number(binding.zammad_ticket_id), customerId, work, target, binding.previous);
    } else {
      if (await zammad.findByCorrelationKey(target.digest, true)) deny();
      const login = "wasalx-" + target.digest;
      const customer = await zammad.ensureCustomer({ login, firstname: target.channel_key + " participant" });
      if (customer.login !== login) deny();
      customerId = identifier(customer.id);
    }
    const attemptId = randomUUID();
    await client.query(
      "UPDATE messaging_handoff_intents SET attempt_id=$3,customer_id=$4,ticket_id=$5 WHERE tenant_id=$1 AND id=$2",
      [tenantId, messageId, attemptId, String(customerId), binding?.zammad_ticket_id],
    );
    return { attemptId, customerId, fresh: true };
  });
  if (prepared.receipt) return prepared.receipt;
  return transaction(deps.pool, work, async (client, target) => {
    const { intent, binding } = await context(client, work, target);
    if (intent.attempt_id !== prepared.attemptId || intent.article_id) deny();
    const blocked = await client.query(
      `SELECT FROM privacy_job_targets WHERE tenant_id=$1 AND target_type='ZAMMAD_USER'
       AND target_id=$2 AND state IN ('PENDING','EXTERNAL_COMPLETE','COMPLETE') LIMIT 1`,
      [tenantId, String(prepared.customerId)],
    );
    if (blocked.rowCount) deny();
    const zammad = await service(deps, client, work, target);
    const receipt = await project(
      zammad,
      work,
      target,
      binding,
      prepared.attemptId,
      prepared.fresh,
      prepared.customerId,
    );
    if (
      !binding &&
      (
        await client.query(
          `SELECT FROM privacy_job_targets WHERE tenant_id=$1 AND target_type='ZAMMAD_TICKET'
       AND target_id=$2 AND state IN ('PENDING','EXTERNAL_COMPLETE','COMPLETE') LIMIT 1`,
          [tenantId, receipt.ticketId],
        )
      ).rowCount
    )
      deny();
    const handoff =
      binding ??
      (
        await client.query<{ id: string }>(
          `INSERT INTO messaging_ticket_handoffs (tenant_id,messaging_connection_id,messaging_conversation_id,
         channel_type_id,zammad_instance_id,zammad_ticket_id,zammad_group_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
          [
            tenantId,
            connectionId,
            conversationId,
            target.channel_type_id,
            target.instance_id,
            receipt.ticketId,
            target.groupId,
          ],
        )
      ).rows[0];
    await client.query(
      `UPDATE messaging_handoff_intents SET handoff_id=$3,article_id=$4,ticket_id=$5,completed_at=clock_timestamp()
        WHERE tenant_id=$1 AND id=$2`,
      [tenantId, messageId, handoff.id, receipt.articleId, receipt.ticketId],
    );
    return receipt;
  });
}
