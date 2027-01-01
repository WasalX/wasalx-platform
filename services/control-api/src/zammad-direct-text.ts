import { isDeepStrictEqual } from "node:util";
import type { PoolClient } from "pg";
import {
  ChannelCapabilitiesSchema,
  type ChannelCapabilities,
} from "@wasalx/core/messaging-contract";
import { createSmsOptOutClassifier, normalizeSmsE164 } from "@wasalx/core/sms";
import { can, isTenantRole } from "./rbac.js";
import type { ZammadClaims } from "./service-auth.service.js";

export type NeutralOutboundRoute = {
  kind: "NEUTRAL";
  connection_id: string | null;
  messaging_connection_id: string;
  messaging_conversation_record_id: string;
  external_conversation_id: string;
  channel_type: string;
  provider_key: string;
  handoff_id: string;
  native_group_id: string | null;
};

type Source = {
  revision_id: string;
  connection_version: string;
  source_id: string;
  capabilities: unknown;
  peer: string;
  destination: string;
  inbound_text: string;
  role: string;
};

type Binding = {
  tenantId: string;
  instanceId: string;
  ticketId: string;
  handoffId: string;
  groupId: string;
  connectionId: string;
  connectionVersion: string;
  revisionId: string;
  provider: string;
  channelType: string;
  conversationId: string;
  messageId: string;
  capabilities: ChannelCapabilities;
};

// The registry and completed intent are worker-owned. An implementation must
// lock the latest completed intent for this exact binding, verify its original
// route digest and check live provider send policy without making a send.
// No default implementation: an unwired dispatcher cannot authorize traffic.
export abstract class DirectTextAuthority {
  abstract lockEligibleHandoff(
    client: PoolClient,
    binding: Readonly<Binding>,
  ): Promise<boolean>;
}

const classifySms = createSmsOptOutClassifier();

export async function directTextEligible(
  client: PoolClient,
  authority: DirectTextAuthority | undefined,
  claims: ZammadClaims,
  route: NeutralOutboundRoute,
  ticketId: string,
  messageId: string | undefined,
  nativeGroupId: unknown,
): Promise<boolean> {
  const { tenantId, instanceId, userId, membershipRevision, expiresAt } =
    claims;
  const groupId = route.native_group_id;
  if (
    !authority ||
    !userId ||
    !Number.isSafeInteger(membershipRevision) ||
    !Number.isSafeInteger(expiresAt) ||
    !groupId ||
    claims.groupAdmin !== false ||
    claims.groupIds.length !== 1 ||
    claims.groupIds[0] !== groupId ||
    (typeof nativeGroupId !== "string" &&
      !Number.isSafeInteger(nativeGroupId)) ||
    String(nativeGroupId) !== groupId ||
    !messageId ||
    route.connection_id !== null ||
    ["WHATSAPP", "EMAIL", "CUSTOM_HTTP"].includes(route.channel_type) ||
    ["waha", "meta", "custom_http"].includes(route.provider_key)
  )
    return false;

  // resolveNeutralOutboundRoute holds the handoff, conversation, connection
  // and catalog locks. Pin the exact inbound source and managed actor too.
  const { rows } = await client.query<Source>(
    `SELECT r.id AS revision_id,c.version::text AS connection_version,m.id AS source_id,
            r.capability_snapshot AS capabilities,s.address_value AS peer,d.address_value AS destination,
            m.text_content AS inbound_text,
            app.lock_current_operator_principal(p.user_id,p.oidc_subject,p.email,p.role) AS role
       FROM messaging_connections c
       JOIN messaging_connection_revisions r ON r.tenant_id=c.tenant_id AND r.connection_id=c.id
         AND r.id=c.active_revision_id AND r.state='ACTIVE'
       JOIN messaging_provider_adapters a ON a.tenant_id=c.tenant_id AND a.id=c.provider_adapter_id
         AND a.capability_snapshot=r.capability_snapshot
       JOIN messaging_messages m ON m.tenant_id=c.tenant_id AND m.conversation_id=$3
         AND m.external_message_id=$4 AND m.created_at>=r.activated_at
       JOIN messaging_participant_addresses s ON s.tenant_id=m.tenant_id AND s.conversation_id=m.conversation_id
         AND s.id=m.sender_address_id AND s.address_sha256=encode(sha256(convert_to(s.address_value,'UTF8')),'hex')
       JOIN messaging_participant_addresses d ON d.tenant_id=m.tenant_id AND d.conversation_id=m.conversation_id
         AND d.address_sha256=encode(sha256(convert_to(m.recipient_addresses#>>'{0,value}','UTF8')),'hex')
         AND m.recipient_addresses=jsonb_build_array(jsonb_build_object('type',d.address_type,'value',d.address_value))
         AND d.id<>s.id AND d.address_value<>s.address_value
       JOIN native_membership_projections p ON p.tenant_id=c.tenant_id AND p.zammad_instance_id=$5
         AND p.native_user_id=$6 AND p.revision=$7 AND p.applied_revision=p.revision
         AND p.sync_state='READY' AND p.member_state='ACTIVE'
         AND (p.requested_native_user_id IS NULL OR p.requested_native_user_id=p.native_user_id)
      WHERE c.tenant_id=$1 AND c.id=$2 AND c.tenant_id=app.current_tenant_id()
        AND app.lock_current_active_tenant_for_event_admission()
        AND app.lock_current_working_zammad_instance($5)
        AND pg_try_advisory_xact_lock_shared(hashtextextended('privacy:'||c.tenant_id::text,0))
        AND r.configuration->'zammadHandoff'=jsonb_build_object('groupId',$8::text)
        AND m.direction='INBOUND' AND m.message_type='TEXT' AND m.content='{}'
        AND m.legacy_normalized_message_id IS NULL AND m.redacted_at IS NULL AND m.text_content IS NOT NULL
        AND m.sent_at>=r.activated_at AND m.sent_at<=clock_timestamp()
        AND coalesce(least(m.retention_expires_at,s.retention_expires_at,d.retention_expires_at),'infinity')>clock_timestamp()
        AND NOT EXISTS (SELECT FROM messaging_messages alias WHERE alias.tenant_id=m.tenant_id
          AND alias.conversation_id=m.conversation_id AND alias.id<>m.id AND alias.id=CASE
            WHEN m.external_message_id ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN m.external_message_id::uuid END)
        AND NOT EXISTS (SELECT FROM bot_conversations b WHERE b.tenant_id=c.tenant_id AND b.zammad_ticket_id=$9)
        AND NOT EXISTS (SELECT FROM case_correlations cc WHERE cc.tenant_id=c.tenant_id AND cc.zammad_ticket_id=$9)
        AND NOT EXISTS (SELECT FROM zammad_email_routes email WHERE email.tenant_id=c.tenant_id AND email.zammad_ticket_id=$9)
        AND ($10::text<>'SMS' OR (s.address_type='PHONE' AND d.address_type='PHONE'))
      FOR SHARE OF r,m,s,d,p NOWAIT`,
    [
      tenantId,
      route.messaging_connection_id,
      route.messaging_conversation_record_id,
      messageId,
      instanceId,
      userId,
      membershipRevision,
      groupId,
      ticketId,
      route.channel_type,
    ],
  );
  const source = rows[0];
  if (
    rows.length !== 1 ||
    !source ||
    !isTenantRole(source.role) ||
    !can(source.role, "ticket:write") ||
    !source.inbound_text.trim()
  )
    return false;

  const caps = ChannelCapabilitiesSchema.safeParse(source.capabilities).data;
  if (
    !caps?.direct ||
    !caps.text ||
    !isDeepStrictEqual(caps, source.capabilities) ||
    caps.groups ||
    caps.threads ||
    caps.storyReplies ||
    caps.publicComments ||
    caps.publicCommentReplies ||
    caps.privateReplyFromCommentWindowSeconds !== null
  )
    return false;

  const sms = route.channel_type === "SMS";
  if (
    sms &&
    (classifySms(source.inbound_text) === "OPT_OUT" ||
      normalizeSmsE164(source.peer) !== source.peer ||
      normalizeSmsE164(source.destination) !== source.destination)
  )
    return false;

  if (
    (await authority.lockEligibleHandoff(client, {
      tenantId,
      instanceId,
      ticketId,
      handoffId: route.handoff_id,
      groupId,
      connectionId: route.messaging_connection_id,
      connectionVersion: source.connection_version,
      revisionId: source.revision_id,
      provider: route.provider_key,
      channelType: route.channel_type,
      conversationId: route.messaging_conversation_record_id,
      messageId: source.source_id,
      capabilities: caps,
    })) !== true
  )
    return false;

  // Read time after lock waits, including a concurrent STOP. Operator settings
  // are locked by lock_current_operator_principal in the preceding statement.
  if (
    sms &&
    (
      await client.query("SELECT app.sms_sending_allowed($1,$2) AS allowed", [
        tenantId,
        source.peer,
      ])
    ).rows[0]?.allowed !== true
  )
    return false;
  const result = await client.query(
    `SELECT app.platform_sending_enabled() AND app.is_valid_channel_capabilities($4::jsonb)
        AND clock_timestamp()<to_timestamp($5)
        AND ($3::double precision IS NULL OR clock_timestamp()<m.sent_at+make_interval(secs=>$3)) AS allowed
       FROM messaging_messages m JOIN tenant_settings ts ON ts.tenant_id=m.tenant_id
      WHERE m.tenant_id=$1 AND m.id=$2 AND ts.native_membership_sync_enabled`,
    [
      tenantId,
      source.source_id,
      caps.customerServiceWindowSeconds,
      caps,
      expiresAt,
    ],
  );
  return result.rows[0]?.allowed === true;
}
