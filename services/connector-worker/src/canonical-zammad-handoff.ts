import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import {
  ChannelCapabilitiesSchema,
  ParticipantAddressSchema,
  ZammadHandoffDestinationSchema,
} from "../../../packages/core/src/messaging-contract.js";
import { scopedId } from "../../../packages/connectors/src/web-chat/session.js";
import { webChatDigest } from "../../../packages/core/src/web-chat-session.js";
import { isOwnedSecretReference } from "../../../packages/core/src/secret-reference.js";
import {
  ZammadClient,
  ZammadError,
} from "../../../packages/zammad/src/client.js";
import type { SecretResolver } from "./secrets.js";

const scope = z.strictObject({
  tenantId: z.uuid(),
  connectionId: z.uuid(),
  revisionId: z.uuid(),
  conversationId: z.uuid(),
  messageId: z.uuid(),
});
type Work = Readonly<z.infer<typeof scope>>;
type Dependencies = {
  pool: Pool;
  secrets: SecretResolver;
  fetchImpl?: typeof fetch;
};
type Route = {
  instance_id: string;
  base_url: string;
  service_secret_reference: string;
  channel_type_id: string;
  channel_key: string;
  provider_key: string;
  external_conversation_id: string;
  external_message_id: string;
  digest: string;
  text_content: string;
  expires: string | null;
  destination: unknown;
  capability_snapshot: unknown;
  recipient_addresses: unknown;
  web_chat_session_id: string | null;
};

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

const destructiveTargets = `(SELECT p.tenant_id,p.target_type,p.target_id FROM privacy_job_targets p
  JOIN privacy_jobs j ON j.tenant_id=p.tenant_id AND j.id=p.job_id
  WHERE j.job_type IN ('DELETE','RETENTION_SWEEP') AND p.state IN ('PENDING','EXTERNAL_COMPLETE','COMPLETE'))`;

async function route(client: PoolClient, work: Work) {
  const { tenantId, connectionId, revisionId, conversationId, messageId } =
    work;
  if (client.getTransactionStatus() !== "T" || !scope.safeParse(work).success)
    deny();
  const lock = await client.query(
    `SELECT pg_try_advisory_xact_lock_shared(hashtextextended('privacy:'||app.current_tenant_id()::text,0)) AS acquired
     WHERE app.current_tenant_id()=$1 AND current_setting('transaction_isolation')='read committed'
       AND app.lock_current_active_tenant_for_event_admission()`,
    [tenantId],
  );
  if (!lock.rows[0]?.acquired) uncertain();
  const { rows } = await client.query<Route>(
    `SELECT z.id AS instance_id,z.base_url,z.service_secret_reference,c.channel_type_id,
            t.channel_key,t.provider_key,v.external_conversation_id,m.external_message_id,
            encode(sha256(convert_to(jsonb_build_array('canonical',c.tenant_id,c.id,r.id,v.id,c.version,
              c.channel_type_id,t.channel_key,c.provider_adapter_id,t.provider_key,z.id,z.base_url,
              r.configuration->'zammadHandoff'->>'groupId',v.external_conversation_id,s.id,s.address_type,
              s.address_value)::text,'UTF8')),'hex') AS digest,m.text_content,m.recipient_addresses,r.capability_snapshot,
            r.configuration->'zammadHandoff' AS destination,
            m.content#>>'{webChat,sessionId}' AS web_chat_session_id,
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
         AND s.id=m.sender_address_id AND s.address_value=btrim(s.address_value)
         AND s.address_sha256=encode(sha256(convert_to(s.address_value,'UTF8')),'hex')
      WHERE c.tenant_id=$1 AND c.id=$2 AND c.state='WORKING' AND c.legacy_connection_id IS NULL
        AND v.legacy_whatsapp_group_id IS NULL AND m.legacy_normalized_message_id IS NULL
        AND m.direction='INBOUND' AND m.message_type='TEXT' AND m.redacted_at IS NULL
        AND m.text_content IS NOT NULL AND m.created_at>=r.activated_at
        AND (t.channel_key='WEB_CHAT' OR m.content='{}')
        AND coalesce(least(v.retention_expires_at,s.retention_expires_at,m.retention_expires_at),
                     'infinity'::timestamptz)>clock_timestamp()
        AND (t.channel_key<>'SMS' OR (s.address_type='PHONE' AND app.sms_sending_allowed($1,s.address_value)))
        AND NOT EXISTS (SELECT FROM privacy_jobs WHERE tenant_id=c.tenant_id AND job_type='DELETE'
                         AND state IN ('QUEUED','RUNNING','FAILED_RETRYABLE'))
        AND NOT EXISTS (SELECT FROM ${destructiveTargets} p WHERE p.tenant_id=c.tenant_id
          AND (p.target_type,p.target_id) IN (('MESSAGING_CHANNEL_TYPE',c.channel_type_id::text),
            ('MESSAGING_PROVIDER_ADAPTER',c.provider_adapter_id::text),('MESSAGING_CONNECTION',c.id::text),
            ('MESSAGING_CONNECTION_REVISION',r.id::text),('MESSAGING_CONVERSATION',v.id::text),
            ('MESSAGING_MESSAGE',m.id::text),('MESSAGING_PARTICIPANT_ADDRESS',s.id::text)))
      FOR SHARE OF c,r,v,m,s`,
    [tenantId, connectionId, revisionId, conversationId, messageId],
  );
  if (rows.length !== 1) return;
  const row = rows[0];
  const group = ZammadHandoffDestinationSchema.safeParse(row.destination).data;
  const capabilities = ChannelCapabilitiesSchema.safeParse(
    row.capability_snapshot,
  ).data;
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
    !z.tuple([ParticipantAddressSchema]).safeParse(row.recipient_addresses)
      .success ||
    !row.text_content.trim() ||
    row.external_conversation_id.length > 255 ||
    [row.external_conversation_id, row.external_message_id].some(
      (id) => id.trim() !== id,
    )
  )
    return;
  if (row.channel_key === "WEB_CHAT") {
    if (
      row.provider_key !== "web-chat" ||
      !webChatDigest.safeParse(row.external_message_id).success ||
      !z.uuid().safeParse(row.web_chat_session_id).success
    )
      return;
    // The immutable source pins the session. Keep the ticket key stable for
    // subsequent messages from the same visitor after a session renewal.
    const locked = await client.query<{ visitor: string; expires: string }>(
      `SELECT visitor,least(valid_until,$3::timestamptz)::text AS expires
         FROM app.lock_web_chat_handoff($1,$2)
        WHERE least(valid_until,$3::timestamptz)>clock_timestamp()
          AND NOT EXISTS (SELECT FROM ${destructiveTargets} p WHERE p.tenant_id=app.current_tenant_id()
            AND p.target_type='MESSAGING_PARTICIPANT_ADDRESS' AND p.target_id=recipient_id::text)`,
      [messageId, row.web_chat_session_id, row.expires],
    );
    if (
      locked.rows.length !== 1 ||
      scopedId(work, "conversation", locked.rows[0].visitor) !==
        row.external_conversation_id
    )
      return;
    row.expires = locked.rows[0].expires;
  }
  return { ...work, ...row, groupId: group.groupId };
}

type Target = NonNullable<Awaited<ReturnType<typeof route>>>;

/** Called only from authenticated, unsuppressed routing inside its tenant transaction.
 * The optional destination is server-approved configuration on the immutable revision. */
export async function enqueueCanonicalZammadHandoff(
  client: PoolClient,
  work: Work,
) {
  const target = await route(client, work);
  if (!target) return false;
  const inserted = await client.query(
    `INSERT INTO messaging_handoff_intents (tenant_id,id,conversation_id,route_digest)
     VALUES ($1,$2,$3,$4) ON CONFLICT (tenant_id,id) DO NOTHING`,
    [work.tenantId, work.messageId, work.conversationId, target.digest],
  );
  return inserted.rowCount === 1;
}

async function transaction<T>(
  pool: Pool,
  work: Work,
  run: (client: PoolClient, target: Target) => Promise<T>,
) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "SELECT set_config('app.tenant_id',$1,true),set_config('app.request_id',$2,true)",
      [work.tenantId, work.messageId],
    );
    // Serialize writers and conflicting FK inserts, then read bindings in a fresh snapshot.
    await client.query(
      "SELECT id FROM messaging_conversations WHERE tenant_id=$1 AND id=$2 FOR UPDATE",
      [work.tenantId, work.conversationId],
    );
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
type Binding = {
  customer_id: string;
  id: string;
  zammad_ticket_id: string;
  previous: string | null;
  valid: boolean;
};

async function context(client: PoolClient, target: Target) {
  const { tenantId, messageId, connectionId, conversationId } = target;
  const { channel_type_id, instance_id, groupId, digest } = target;
  const routeIds = [tenantId, conversationId, connectionId];
  // Never release an uncertain POST, even if its source has expired.
  await client.query(
    `UPDATE messaging_handoff_intents i SET discarded_at=clock_timestamp()
      WHERE i.tenant_id=$1 AND i.conversation_id=$2 AND i.attempt_id IS NULL AND i.discarded_at IS NULL
        AND i.completed_at IS NULL AND EXISTS (SELECT FROM messaging_messages m
          WHERE m.tenant_id=i.tenant_id AND m.id=i.id AND m.conversation_id=i.conversation_id
            AND (m.redacted_at IS NOT NULL OR m.retention_expires_at<=clock_timestamp()) FOR SHARE)`,
    [tenantId, conversationId],
  );
  const intents = await client.query<Intent>(
    `SELECT attempt_id,handoff_id,article_id,customer_id,ticket_id FROM messaging_handoff_intents i
      WHERE tenant_id=$1 AND id=$2 AND conversation_id=$3 AND route_digest=$4 AND discarded_at IS NULL
        AND NOT EXISTS (SELECT FROM messaging_handoff_intents other WHERE other.tenant_id=i.tenant_id
          AND other.conversation_id=i.conversation_id AND other.id<>i.id
          AND i.completed_at IS NULL AND other.completed_at IS NULL AND other.discarded_at IS NULL
          AND (other.attempt_id IS NOT NULL OR (other.created_at,other.id)<(i.created_at,i.id)))
      FOR UPDATE`,
    [tenantId, messageId, conversationId, target.digest],
  );
  const [intent] = intents.rows;
  if (!intent) deny();
  const { rows } = await client.query<Binding>(
    `SELECT h.id,h.zammad_ticket_id,latest.customer_id,latest.previous,
       (h.messaging_connection_id=$3 AND h.channel_type_id=$4 AND h.zammad_instance_id=$5
        AND h.zammad_group_id=$6 AND h.state='OPEN'
        AND NOT EXISTS (SELECT FROM ${destructiveTargets} p WHERE p.tenant_id=h.tenant_id
          AND (p.target_type,p.target_id) IN (('ZAMMAD_TICKET',h.zammad_ticket_id),
            ('ZAMMAD_USER',latest.customer_id)))) AS valid
       FROM messaging_ticket_handoffs h
       LEFT JOIN LATERAL (
         SELECT m.external_message_id AS previous,i.customer_id FROM messaging_handoff_intents i
          JOIN messaging_messages m ON m.tenant_id=i.tenant_id AND m.id=i.id
         WHERE i.tenant_id=h.tenant_id AND i.handoff_id=h.id AND i.route_digest=$7
           AND i.ticket_id=h.zammad_ticket_id AND i.conversation_id=h.messaging_conversation_id
         ORDER BY i.completed_at DESC LIMIT 1) latest ON true
      WHERE h.tenant_id=$1 AND h.messaging_conversation_id=$2 LIMIT 2 FOR UPDATE OF h`,
    [...routeIds, channel_type_id, instance_id, groupId, digest],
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

async function service(deps: Dependencies, db: PoolClient, target: Target) {
  const { tenantId, base_url: baseUrl, expires } = target;
  const ref = target.service_secret_reference;
  const owner = { kind: "zammad", tenantId, purpose: "service" } as const;
  if (!isOwnedSecretReference(ref, owner) || !URL.canParse(baseUrl)) deny();
  const { protocol, username, password } = new URL(baseUrl);
  if (!["https:", "http:"].includes(protocol) || username || password) deny();
  const { token } = await deps.secrets.resolve(ref, owner);
  if (!token) deny();
  async function beforeRequest() {
    if (!expires) return;
    const sql = "SELECT 1 WHERE clock_timestamp()<$1::timestamptz";
    if (!(await db.query(sql, [expires])).rowCount) deny();
  }
  const { fetchImpl } = deps;
  return new ZammadClient({ baseUrl, token, fetchImpl, beforeRequest });
}

function identity(target: Target) {
  return {
    wasalx_connection_id: target.connectionId,
    wasalx_provider: target.provider_key,
    wasalx_channel: target.channel_key,
    wasalx_conversation_id: target.external_conversation_id,
    // The add-on still sends group_id and the API requires equal destinations.
    wasalx_group_id: target.external_conversation_id,
    wasalx_correlation_key: target.digest,
  };
}

async function checkTicket(
  zammad: ZammadClient,
  id: number,
  customerId: number,
  target: Target,
  previous?: string | null,
) {
  identifier(id);
  const ticket: Record<string, unknown> = await zammad.getTicket(id);
  if (
    ticket.customer_id !== customerId ||
    ticket.group_id !== Number(target.groupId) ||
    !["open", "new"].includes(String(ticket.state)) ||
    Object.entries(identity(target)).some(
      ([key, value]) => ticket[key] !== value,
    ) ||
    (ticket.wasalx_message_id !== target.external_message_id &&
      (!previous || ticket.wasalx_message_id !== previous))
  )
    deny();
  return ticket.wasalx_message_id;
}

async function project(
  zammad: ZammadClient,
  target: Target,
  binding: Binding | undefined,
  attempt: { attemptId: string; fresh: boolean; customerId: number },
) {
  const { attemptId, fresh, customerId } = attempt;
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
      metadata: { ...identity(target), ...ticketMessage },
      articlePreferences: preferences,
    });
    ticket = identifier(created.id);
  } else {
    const candidate = await zammad.findByCorrelationKey(target.digest, true);
    if (!candidate) uncertain();
    ticket = identifier(candidate.id);
  }
  const prior = binding?.previous;
  const anchor = await checkTicket(zammad, ticket, customerId, target, prior);
  const key = "wasalx_external_message_id";
  const find = () =>
    zammad.findTicketArticlePreference(ticket, key, external, attempt);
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
    await checkTicket(zammad, ticket, customerId, target);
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
  const run = <T>(fn: (db: PoolClient, target: Target) => Promise<T>) =>
    transaction(deps.pool, work, fn);
  const prepared = await run(async (db, target) => {
    const { intent, binding } = await context(db, target);
    const ticketId = binding?.zammad_ticket_id;
    if (intent.article_id)
      return { receipt: { ticketId, articleId: intent.article_id } };
    if (intent.attempt_id) {
      const customerId = identifier(Number(intent.customer_id));
      return { attemptId: intent.attempt_id, customerId, fresh: false };
    }
    const zammad = await service(deps, db, target);
    let customerId: number;
    if (binding) {
      customerId = identifier(Number(binding.customer_id));
      const previous = binding.previous;
      const id = Number(ticketId);
      await checkTicket(zammad, id, customerId, target, previous);
    } else {
      if (await zammad.findByCorrelationKey(target.digest, true)) deny();
      const login = "wasalx-" + target.digest;
      const firstname = target.channel_key + " participant";
      const customer = await zammad.ensureCustomer({ login, firstname });
      if (customer.login !== login) deny();
      customerId = identifier(customer.id);
    }
    const attemptId = randomUUID();
    await db.query(
      "UPDATE messaging_handoff_intents SET attempt_id=$3,customer_id=$4,ticket_id=$5 WHERE tenant_id=$1 AND id=$2",
      [tenantId, messageId, attemptId, String(customerId), ticketId],
    );
    return { attemptId, customerId, fresh: true };
  });
  if (prepared.receipt) return prepared.receipt;
  return run(async (client, target) => {
    const { intent, binding } = await context(client, target);
    if (intent.attempt_id !== prepared.attemptId || intent.article_id) deny();
    async function checkPrivacy(type: string, id: string) {
      const blocked = await client.query(
        `SELECT FROM ${destructiveTargets} p WHERE tenant_id=$1 AND target_type=$2 AND target_id=$3 LIMIT 1`,
        [tenantId, type, id],
      );
      if (blocked.rowCount) deny();
    }
    await checkPrivacy("ZAMMAD_USER", String(prepared.customerId));
    const zammad = await service(deps, client, target);
    const receipt = await project(zammad, target, binding, prepared);
    let handoffId = binding?.id;
    if (!binding) {
      await checkPrivacy("ZAMMAD_TICKET", receipt.ticketId);
      const ids = [tenantId, connectionId, conversationId];
      const { channel_type_id, instance_id, groupId } = target;
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO messaging_ticket_handoffs (tenant_id,messaging_connection_id,messaging_conversation_id,
          channel_type_id,zammad_instance_id,zammad_ticket_id,zammad_group_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
        [...ids, channel_type_id, instance_id, receipt.ticketId, groupId],
      );
      handoffId = rows[0].id;
    }
    await client.query(
      `UPDATE messaging_handoff_intents SET handoff_id=$3,article_id=$4,ticket_id=$5,completed_at=clock_timestamp()
        WHERE tenant_id=$1 AND id=$2`,
      [tenantId, messageId, handoffId, receipt.articleId, receipt.ticketId],
    );
    return receipt;
  });
}
