import {
  inboundEvidence,
  providerSources,
  type AudienceBinding,
  type AudienceSource,
} from "./canonical-audience.ts";
export { hasVerifiedDirectAudience } from "./canonical-audience.ts";
import type { TicketEventTransaction as Transaction } from "./ticket-event-runtime.js";
import {
  CanonicalConversationSchema,
  CanonicalMessageSchema,
  type CanonicalConversation,
  type CanonicalMessage,
} from "./messaging-contract.ts";
export type Binding = {
  tenantId: string;
  connectionId: string;
  revisionId: string;
  channelType: string;
  validUntil?: Date;
  timestampSource?: "SERVER_RECEIPT" | "PROVIDER";
  provider: string;
};

type LegacySource = {
  connectionId: string;
  normalizedId: string;
  eventId: string;
  direct: boolean;
};

/** Call within the verified ingress tenant transaction. Without a separate
 * conversation event, message.conversationId is the provider conversation ID.
 * Only an inserted result may start downstream work. */
export async function persistCanonicalMessage(
  client: Transaction,
  binding: Binding,
  message: CanonicalMessage,
  conversation?: CanonicalConversation,
) {
  const parsed = CanonicalMessageSchema.safeParse(message);
  const thread = CanonicalConversationSchema.optional().safeParse(conversation);
  if (!parsed.success || !thread.success)
    throw new Error("Invalid canonical message or conversation");
  if (
    binding.timestampSource === "SERVER_RECEIPT" &&
    (parsed.data.direction !== "INBOUND" ||
      !["WEB_CHAT", "SMS"].includes(binding.channelType))
  )
    throw new Error("Invalid canonical timestamp source");
  return persist(client, binding, parsed.data, thread.data);
}

/** Only server-bound normalizers may supply evidence. Plain canonical inputs,
 * including conversation.kind and provider metadata, cannot opt in. */
export async function persistAuthenticatedMessages(
  client: Transaction,
  binding: AudienceBinding,
  normalize: () => Promise<
    readonly { message: CanonicalMessage; source: AudienceSource }[]
  >,
) {
  const batch = await normalize();
  const results = [];
  for (const { message, source } of batch) {
    const parsed = CanonicalMessageSchema.safeParse(message);
    if (!parsed.success) throw new Error("Invalid authenticated message");
    const audience = inboundEvidence(binding, parsed.data, source);
    const m = parsed.data;
    results.push(
      await persist(client, binding, m, undefined, undefined, audience),
    );
  }
  return results;
}

/** The worker validates opaque legacy identifiers without canonical trimming. */
export function persistLegacyProjection(
  client: Transaction,
  binding: Binding,
  message: CanonicalMessage,
  legacy: LegacySource,
) {
  return persist(client, binding, message, undefined, legacy);
}

async function persist(
  client: Transaction,
  binding: Binding,
  message: CanonicalMessage,
  conversation?: CanonicalConversation,
  legacy?: LegacySource,
  audience?: ReturnType<typeof inboundEvidence>,
) {
  const { tenantId, connectionId, channelType, provider } = binding;
  if (
    message.provider !== provider ||
    (conversation &&
      (conversation.id !== message.conversationId ||
        conversation.provider !== provider ||
        conversation.channelType !== channelType))
  )
    throw new Error("Canonical message scope mismatch");
  const external = conversation?.externalId ?? message.conversationId;
  const scope = await resolveScope(
    client,
    binding,
    external,
    message.externalId,
    legacy,
  );

  if (audience && scope.provider_connection_id !== audience.account)
    throw new Error("Canonical account mismatch");

  // Persist only allowlisted references. Never copy provider JSON, transport URLs or credentials.
  const content = {
    replyToExternalId: message.replyToExternalId,
    threadExternalId: message.threadExternalId,
    commentId: message.commentId,
    mediaAttachments: message.mediaAttachments?.map(
      ({ type, providerMediaId }) => ({ type, providerMediaId }),
    ),
  };
  const recipients = JSON.stringify(message.recipients);
  const evidence = [
    tenantId,
    connectionId,
    external,
    message.externalId,
    scope.channel_type_id,
    scope.group_id,
    legacy?.normalizedId,
    message.direction,
    message.sender.type,
    message.sender.value,
    recipients,
    message.type,
    message.sentAt,
    message.text,
    content,
    // Only adapters assigning local receipt times may ignore timestamp drift.
    !legacy && binding.timestampSource === "SERVER_RECEIPT",
    // A visitor ACK requires proof that the original content matches.
    channelType !== "WEB_CHAT" && !audience,
    audience?.source,
    audience?.revisionId,
    audience?.binding,
    audience?.event,
  ];
  const existing = (
    await client.query<{
      id: string;
      conversation_id: string;
      matches: boolean;
    }>(
      `
    SELECT m.id,m.conversation_id,
      (v.channel_type_id=$5 AND v.legacy_whatsapp_group_id IS NOT DISTINCT FROM $6::uuid
       AND m.legacy_normalized_message_id IS NOT DISTINCT FROM $7::uuid
       AND m.inbound_source IS NOT DISTINCT FROM $18::text
       AND m.inbound_revision_id IS NOT DISTINCT FROM $19::uuid
       AND m.inbound_binding_sha256 IS NOT DISTINCT FROM $20::bytea
       AND m.inbound_event_sha256 IS NOT DISTINCT FROM $21::bytea
       AND ($18 IS NULL OR (v.state='OPEN' AND coalesce(least(v.retention_expires_at,
         s.retention_expires_at,m.retention_expires_at),'infinity'::timestamptz)>clock_timestamp()))
       AND m.direction=$8 AND s.address_type=$9 AND s.address_value=$10
       AND m.recipient_addresses=$11::jsonb AND m.message_type=$12 AND ($16::boolean OR m.sent_at=$13)
       AND CASE WHEN m.redacted_at IS NOT NULL THEN $17::boolean
         ELSE m.text_content IS NOT DISTINCT FROM $14::text AND m.content=$15::jsonb END) AS matches
    FROM messaging_conversations v
    JOIN messaging_messages m ON m.tenant_id=v.tenant_id AND m.conversation_id=v.id
    LEFT JOIN messaging_participant_addresses s ON s.tenant_id=m.tenant_id
      AND s.conversation_id=v.id AND s.id=m.sender_address_id
    WHERE v.tenant_id=$1 AND v.connection_id=$2 AND v.external_conversation_id=$3
      AND digest(m.external_message_id,'sha256')=digest($4::text,'sha256') AND m.external_message_id=$4`,
      evidence,
    )
  ).rows[0];
  if (existing) {
    if (!existing.matches)
      throw new Error("Canonical message identity conflict");
    return {
      conversationId: existing.conversation_id,
      messageId: existing.id,
      inserted: false,
    };
  }

  // The conversation lock serializes admissions. Check the indexed timeline
  // head in both directions so an unknown source cannot join a verified chat.
  if (!legacy && message.direction === "INBOUND" && providerSources(binding)) {
    const previous = await client.query<{ matches: boolean }>(
      `SELECT m.inbound_source IS NOT DISTINCT FROM $4::text
          AND ($4 IS NULL OR (m.recipient_addresses=$5::jsonb AND
            (NOT $6::boolean OR (s.address_type='EXTERNAL_ID' AND s.address_value=$7)))) AS matches
       FROM messaging_conversations v
       JOIN messaging_messages m ON m.tenant_id=v.tenant_id AND m.conversation_id=v.id
       LEFT JOIN messaging_participant_addresses s ON s.tenant_id=m.tenant_id
         AND s.conversation_id=v.id AND s.id=m.sender_address_id
       WHERE v.tenant_id=$1 AND v.connection_id=$2 AND v.external_conversation_id=$3
         AND m.direction='INBOUND'
       ORDER BY m.sent_at DESC,m.id DESC LIMIT 1`,
      [
        tenantId,
        connectionId,
        external,
        audience?.source,
        recipients,
        audience?.direct,
        message.sender.value,
      ],
    );
    if (previous.rows.length && !previous.rows[0].matches)
      throw new Error("Canonical audience conflict");
  }
  const thread = (
    await client.query<{ id: string }>(
      `
    INSERT INTO messaging_conversations AS v
      (tenant_id,connection_id,external_conversation_id,channel_type_id,legacy_whatsapp_group_id,started_at,last_message_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7)
    ON CONFLICT (tenant_id,connection_id,external_conversation_id) DO UPDATE
      SET last_message_at=GREATEST(v.last_message_at,excluded.last_message_at),
          started_at=LEAST(v.started_at,excluded.started_at),version=v.version+1,updated_at=now()
      WHERE v.channel_type_id=excluded.channel_type_id AND v.state='OPEN'
        AND v.legacy_whatsapp_group_id IS NOT DISTINCT FROM excluded.legacy_whatsapp_group_id
        AND (v.retention_expires_at IS NULL OR v.retention_expires_at>now())
        AND NOT EXISTS (SELECT 1 FROM privacy_job_targets p WHERE p.tenant_id=v.tenant_id
          AND p.target_type='MESSAGING_CONVERSATION' AND p.target_id=v.id::text
          AND p.state IN ('PENDING','EXTERNAL_COMPLETE','COMPLETE'))
    RETURNING id`,
      [
        tenantId,
        connectionId,
        external,
        scope.channel_type_id,
        scope.group_id,
        conversation?.createdAt ?? message.sentAt,
        message.sentAt,
      ],
    )
  ).rows[0];
  if (!thread) throw new Error("Canonical conversation unavailable");

  const addresses = [
    message.sender,
    ...message.recipients,
    ...(conversation?.participants.map((p) => p.address) ?? []),
  ];
  const inserted = (
    await client.query<{ id: string }>(
      `
    WITH requested AS (
      SELECT DISTINCT type,value,encode(sha256(convert_to(value,'UTF8')),'hex') AS hash
      FROM jsonb_to_recordset($3::jsonb) AS x(type text,value text)
    ), added AS (
      INSERT INTO messaging_participant_addresses
        (tenant_id,conversation_id,address_type,address_value,address_sha256)
      SELECT $1,$2,type,value,hash FROM requested
      ON CONFLICT (tenant_id,conversation_id,address_type,address_sha256) DO NOTHING
      RETURNING id,address_type,address_value
    ), available AS (
      SELECT * FROM added
      UNION ALL
      SELECT a.id,a.address_type,a.address_value
      FROM messaging_participant_addresses a
      JOIN requested q ON q.type=a.address_type AND q.hash=a.address_sha256 AND q.value=a.address_value
      WHERE a.tenant_id=$1 AND a.conversation_id=$2
        AND (a.retention_expires_at IS NULL OR a.retention_expires_at>now())
        AND NOT EXISTS (SELECT 1 FROM privacy_job_targets p WHERE p.tenant_id=a.tenant_id
          AND p.target_type='MESSAGING_PARTICIPANT_ADDRESS' AND p.target_id=a.id::text
          AND p.state IN ('PENDING','EXTERNAL_COMPLETE','COMPLETE'))
    )
    INSERT INTO messaging_messages
      (tenant_id,conversation_id,legacy_normalized_message_id,external_message_id,direction,
       sender_address_id,recipient_addresses,message_type,sent_at,text_content,content,received_at,retention_expires_at,
       inbound_source,inbound_revision_id,inbound_binding_sha256,inbound_event_sha256)
    SELECT $1,$2,$4,$5,$6,id,$9::jsonb,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19
    FROM available WHERE address_type=$7 AND address_value=$8
      AND (SELECT count(*) FROM available)=(SELECT count(*) FROM requested)
    RETURNING id`,
      [
        tenantId,
        thread.id,
        JSON.stringify(addresses),
        legacy?.normalizedId,
        message.externalId,
        message.direction,
        message.sender.type,
        message.sender.value,
        recipients,
        message.type,
        message.sentAt,
        message.text,
        content,
        scope.received_at,
        scope.expires,
        audience?.source,
        audience?.revisionId,
        audience?.binding,
        audience?.event,
      ],
    )
  ).rows[0];
  if (!inserted) throw new Error("Canonical participant unavailable");
  return { conversationId: thread.id, messageId: inserted.id, inserted: true };
}

async function resolveScope(
  client: Transaction,
  binding: Binding,
  external: string,
  messageId: string,
  legacy?: LegacySource,
) {
  const { tenantId, connectionId, revisionId, channelType, provider } = binding;
  // Match the privacy worker's tenant fence, then serialize the conversation
  // before the replay read. Never update an address or version on replay.
  const lock = await client.query<{ admitted: boolean }>(
    `
    SELECT pg_try_advisory_xact_lock_shared(hashtextextended('privacy:'||app.current_tenant_id()::text,0)) AS admitted,
           pg_advisory_xact_lock(hashtextextended($2,0))
    WHERE app.current_tenant_id()=$1::uuid`,
    [tenantId, JSON.stringify([tenantId, connectionId, external])],
  );
  if (!lock.rows[0]?.admitted)
    throw new Error("Canonical tenant write unavailable");

  const scope = (
    await client.query<{
      channel_type_id: string;
      provider_connection_id: string | null;
      group_id: string | null;
      expires: Date | null;
      received_at: Date;
    }>(
      `SELECT c.channel_type_id,c.provider_connection_id,g.id AS group_id,
        n.provider_timestamp+make_interval(days=>w.retention_days) AS expires,
        COALESCE(e.received_at,transaction_timestamp()) AS received_at
      FROM messaging_connections c
      JOIN messaging_channel_types t ON t.tenant_id=c.tenant_id AND t.id=c.channel_type_id
        AND t.channel_key=$4 AND t.state='ACTIVE'
      JOIN messaging_provider_adapters a ON a.tenant_id=c.tenant_id AND a.id=c.provider_adapter_id
        AND a.channel_type_id=t.id AND a.provider_key=$5 AND a.state='ACTIVE'
      JOIN messaging_connection_revisions r ON r.tenant_id=c.tenant_id AND r.connection_id=c.id
        AND r.id=c.active_revision_id AND r.state='ACTIVE'
      LEFT JOIN connections l ON l.tenant_id=c.tenant_id AND l.id=c.legacy_connection_id
        AND l.provider=upper(a.provider_key) AND l.state='WORKING'
      LEFT JOIN normalized_messages n ON n.tenant_id=l.tenant_id AND n.connection_id=l.id
        AND n.id=$7 AND n.external_group_id=$8 AND n.external_message_id=$9
      LEFT JOIN event_inbox e ON e.tenant_id=n.tenant_id AND e.connection_id=n.connection_id
        AND e.id=n.event_inbox_id AND e.provider=l.provider AND e.status<>'REDACTED'
      LEFT JOIN whatsapp_groups g ON NOT $11 AND g.tenant_id=n.tenant_id
        AND g.connection_id=n.connection_id AND g.external_group_id=n.external_group_id
      LEFT JOIN group_workspace_settings w ON w.tenant_id=g.tenant_id AND w.whatsapp_group_id=g.id
        AND w.capture_enabled AND n.provider_timestamp>=w.enabled_at
      WHERE c.tenant_id=$1 AND c.id=$2 AND c.state='WORKING' AND r.id=$3
        AND ($12::timestamptz IS NULL OR $12>clock_timestamp())
        AND c.legacy_connection_id IS NOT DISTINCT FROM $6::uuid
        AND ($6 IS NULL OR (e.id=$10 AND NOT n.from_api
          AND NOT EXISTS (SELECT 1 FROM messaging_connections other
            WHERE other.tenant_id=c.tenant_id AND other.legacy_connection_id=c.legacy_connection_id
              AND other.state='WORKING' AND other.id<>c.id) AND
          CASE WHEN $11 THEN n.provider_metadata->>'direct'='true'
               ELSE n.history_captured_at IS NOT NULL AND w.whatsapp_group_id IS NOT NULL
                 AND EXISTS (SELECT 1 FROM tenant_settings ts
                   WHERE ts.tenant_id=c.tenant_id AND ts.group_workspace_enabled) END))
        AND NOT EXISTS (SELECT 1 FROM privacy_jobs j WHERE j.tenant_id=c.tenant_id
          AND j.job_type='DELETE' AND j.state IN ('QUEUED','RUNNING','FAILED_RETRYABLE'))
      FOR SHARE OF c,r`,
      [
        tenantId,
        connectionId,
        revisionId,
        channelType,
        provider,
        legacy?.connectionId,
        legacy?.normalizedId,
        external,
        messageId,
        legacy?.eventId,
        legacy?.direct ?? false,
        binding.validUntil,
      ],
    )
  ).rows[0];
  if (!scope) throw new Error("Canonical connection binding unavailable");
  return scope;
}
