import { createHash } from "node:crypto";
import {
  persistCanonicalMessage,
  type Binding,
} from "@wasalx/core/canonical-message-persistence";
import {
  CanonicalMessageSchema,
  ZammadEmailAdmissionSchema,
  ZammadEmailClaimsSchema,
  type CanonicalMessage,
  type ZammadEmailAdmission,
} from "@wasalx/core/messaging-contract";
import type { PoolClient } from "pg";

type Database = {
  withTenant<T>(
    tenantId: string,
    run: (client: PoolClient) => Promise<T>,
  ): Promise<T>;
};
type Scope = Pick<Binding, "tenantId" | "connectionId">;
type Route = {
  routeId: string;
  routeVersion: string;
  connectionVersion: string;
};
type Visitor = Scope & {
  revisionId: string;
  route: Route & { routeHash: string };
  visitorAddress: string;
  conversationId: string;
  tokenHash: string;
  origin: string;
};
type Admission = Binding & { validUntil: Date };

const activeBinding = `
  SELECT c.tenant_id AS "tenantId",c.id AS "connectionId",r.id AS "revisionId",
    t.channel_key AS "channelType",a.provider_key AS provider`;
const connection = `
  FROM messaging_connections c
  JOIN messaging_connection_revisions r ON r.tenant_id=c.tenant_id
    AND r.connection_id=c.id AND r.id=c.active_revision_id AND r.state='ACTIVE'
  JOIN messaging_channel_types t ON t.tenant_id=c.tenant_id AND t.id=c.channel_type_id AND t.state='ACTIVE'
  JOIN messaging_provider_adapters a ON a.tenant_id=c.tenant_id AND a.id=c.provider_adapter_id
    AND a.channel_type_id=t.id AND a.state='ACTIVE'`;
const working = `
  WHERE c.tenant_id=$1 AND c.state='WORKING' AND c.legacy_connection_id IS NULL
    AND app.lock_current_active_tenant_for_event_admission()`;

function denied(): never {
  throw new Error("Canonical intake unavailable");
}

// Use the adapter's authenticated session and normalized message, never widget fields.
// The bearer digest only selects the live row. Keep the revocation lock through commit.
export async function admitVisitorMessage(
  db: Database,
  context: Visitor,
  input: CanonicalMessage,
  lockWebChatBinding: (
    client: PoolClient,
    scope: Scope,
    origin: string,
    routeHash: string,
  ) => Promise<{
    routeId: string | null;
    routeVersion: string | null;
    connectionVersion: string;
    revisionId: string;
  } | null>,
) {
  const { tenantId, connectionId, revisionId, route, origin } = context;
  const { tokenHash, visitorAddress, conversationId } = context;
  const message = CanonicalMessageSchema.safeParse(input).data;
  if (
    !route?.routeHash ||
    !route.routeId ||
    !route.routeVersion ||
    !route.connectionVersion ||
    !message ||
    message.direction !== "INBOUND" ||
    message.provider !== "web-chat" ||
    message.sender.type !== "EXTERNAL_ID" ||
    message.sender.value !== visitorAddress ||
    message.conversationId !== conversationId ||
    message.recipients.length !== 1 ||
    message.recipients[0].type !== "EXTERNAL_ID" ||
    message.recipients[0].value !== connectionId ||
    message.id !== message.externalId ||
    message.type !== "TEXT" ||
    !message.text?.trim() ||
    message.mediaAttachments !== undefined
  )
    denied();

  return db.withTenant(tenantId, async (client) => {
    const current = await lockWebChatBinding(
      client,
      { tenantId, connectionId },
      origin,
      route.routeHash,
    );
    if (
      !current ||
      current.revisionId !== revisionId ||
      current.routeId !== route.routeId ||
      current.routeVersion !== route.routeVersion ||
      current.connectionVersion !== route.connectionVersion
    )
      denied();
    const { rows } = await client.query<Admission>(
      `${activeBinding},s.expires_at AS "validUntil" ${connection}
      JOIN web_chat_sessions s ON s.tenant_id=c.tenant_id AND s.connection_id=c.id
        AND s.revision_id=r.id AND s.connection_version=c.version AND c.version=$7
      ${working} AND c.id=$2 AND r.id=$3 AND t.channel_key='WEB_CHAT' AND a.provider_key='web-chat'
        AND s.origin_hash=$4 AND s.token_hash=$5 AND s.visitor_address=$6
        AND s.revoked_at IS NULL AND s.issued_at<=clock_timestamp() AND s.expires_at>clock_timestamp()
      FOR SHARE OF c,r,t,a,s`,
      [
        tenantId,
        connectionId,
        revisionId,
        createHash("sha256").update(origin).digest("hex"),
        tokenHash,
        visitorAddress,
        current.connectionVersion,
      ],
    );
    if (rows.length !== 1) denied();
    rows[0].timestampSource = "SERVER_RECEIPT";
    return persistCanonicalMessage(client, rows[0], message);
  });
}

// Only the authenticated adapter supplies these pins. Never resolve a mailbox
// from request fields, email headers or the external conversation ID.
export async function admitZammadMessage(
  db: Database,
  claims: {
    tenantId: string;
    instanceId: string;
    subject: string;
    expiresAt?: number;
  },
  evidence: ZammadEmailAdmission,
  input: CanonicalMessage,
) {
  const service = ZammadEmailClaimsSchema.safeParse(claims).data;
  const pin = ZammadEmailAdmissionSchema.safeParse(evidence).data;
  const message = CanonicalMessageSchema.safeParse(input).data;
  if (
    !service ||
    service.subject !== service.instanceId ||
    !pin ||
    !message ||
    message.provider !== "email" ||
    message.direction !== "INBOUND" ||
    message.sender.type !== "EMAIL" ||
    message.recipients.length !== 1 ||
    message.recipients[0].type !== "EMAIL"
  )
    denied();
  const { tenantId, instanceId, expiresAt } = service;
  return db.withTenant(tenantId, async (client) => {
    const { rows } = await client.query<Admission>(
      `${activeBinding},to_timestamp($9) AS "validUntil",
        h.messaging_conversation_id AS "requiredConversationId" ${connection}
      JOIN messaging_ticket_handoffs h ON h.tenant_id=c.tenant_id AND h.messaging_connection_id=c.id
        AND h.channel_type_id=t.id AND h.state='OPEN'
      ${working} AND t.channel_key='EMAIL' AND a.provider_key='email'
        AND h.zammad_instance_id=$2 AND h.zammad_ticket_id=$3 AND h.zammad_group_id=$4
        AND c.id=$5 AND c.provider_connection_id=$6 AND r.id=$7 AND c.version=$8
        AND to_timestamp($9)>clock_timestamp()
        AND app.lock_current_working_zammad_instance($2)
      FOR SHARE OF c,r,t,a,h`,
      [
        tenantId,
        instanceId,
        pin.ticketId,
        pin.teamId,
        pin.connectionId,
        pin.mailboxId,
        pin.revisionId,
        pin.connectionVersion,
        expiresAt,
      ],
    );
    if (rows.length !== 1 || !rows[0].requiredConversationId) denied();
    return persistCanonicalMessage(client, rows[0], message);
  });
}
