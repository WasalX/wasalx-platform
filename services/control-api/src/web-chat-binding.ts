import { webChatProvider } from "#web-chat";
import {
  isOwnedSecretReference,
  messagingSecretOwner,
} from "@wasalx/core/secret-reference";
import {
  webChatIdentifier,
  webChatSessionPolicy,
} from "@wasalx/core/web-chat-session";
import type { PoolClient } from "pg";
import type { DatabaseService } from "./database.service.js";
import type { WebhookSecretService } from "./webhook-secret.service.js";
import { sha256Hex } from "./webhook-security.js";

const { provider, channelType, visitorKeyReference } = webChatProvider();

type Scope = { tenantId: string; connectionId: string };

export async function resolveWebChatBinding(
  db: Pick<
    DatabaseService,
    "resolveActiveMessagingWebhookRoute" | "withTenant"
  >,
  widgetId: string,
  origin: string,
) {
  if (!webChatIdentifier.safeParse(widgetId).success) return null;
  const hash = await sha256Hex(widgetId);
  const route = await db.resolveActiveMessagingWebhookRoute(provider, hash);
  if (route?.provider !== provider || route.channelType !== channelType)
    return null;

  const { tenantId, connectionId } = route;
  const active = await db.withTenant(tenantId, (client) =>
    lockWebChatBinding(client, { tenantId, connectionId }, origin, hash),
  );
  if (
    !active?.routeId ||
    !active.routeVersion ||
    active.connectionId !== connectionId ||
    active.routeId !== route.routeId ||
    active.routeVersion !== route.routeVersion ||
    active.connectionVersion !== route.connectionVersion ||
    active.revisionId !== route.revisionId
  )
    return null;
  const { routeId, routeVersion, connectionVersion, ...binding } = active;
  return {
    ...binding,
    route: { routeHash: hash, routeId, routeVersion, connectionVersion },
  };
}

// Resolve before contacting the key service and lock again in the storage
// transaction. A pause, rotation or reassignment must invalidate the exchange.
export async function lockWebChatBinding(
  client: PoolClient,
  scope: Scope,
  origin: string,
  routeHash?: string,
) {
  const { tenantId, connectionId } = scope;
  const { rows } = await client.query<{
    connectionId: string;
    routeId: string | null;
    routeVersion: string | null;
    connectionVersion: string;
    revisionId: string;
    secretReference: string;
    configuration: unknown;
  }>(
    `SELECT c.id AS "connectionId", c.version::text AS "connectionVersion", w.id AS "routeId", w.version::text AS "routeVersion",
            r.id AS "revisionId", r.configuration, c.secret_reference AS "secretReference"
       FROM messaging_connections c
       LEFT JOIN LATERAL (
         SELECT w.id,w.version FROM messaging_webhook_routes w
           JOIN app.resolve_active_messaging_webhook_route($4,$3) resolved
             ON resolved.tenant_id=w.tenant_id AND resolved.connection_id=w.connection_id
            AND resolved.route_id=w.id AND resolved.route_version=w.version
            AND resolved.revision_id=c.active_revision_id AND resolved.connection_version=c.version
          WHERE w.tenant_id=c.tenant_id AND w.connection_id=c.id
            AND w.route_token_hash=$3 AND w.state='ACTIVE'
          FOR SHARE OF w
       ) w ON true
       JOIN messaging_connection_revisions r
         ON r.tenant_id=c.tenant_id AND r.connection_id=c.id AND r.id=c.active_revision_id
       JOIN messaging_channel_types t ON t.tenant_id=c.tenant_id AND t.id=c.channel_type_id
       JOIN messaging_provider_adapters a
         ON a.tenant_id=c.tenant_id AND a.id=c.provider_adapter_id AND a.channel_type_id=t.id
      WHERE c.tenant_id=$1 AND c.id=$2 AND ($3::text IS NULL OR w.id IS NOT NULL)
        AND c.legacy_connection_id IS NULL
        AND c.state='WORKING' AND r.state='ACTIVE'
        AND t.channel_key=$5 AND t.state='ACTIVE'
        AND a.provider_key=$4 AND a.state='ACTIVE'
        AND app.lock_current_active_tenant_for_event_admission()
      FOR SHARE OF c,r,t,a`,
    [tenantId, connectionId, routeHash ?? null, provider, channelType],
  );
  const row = rows[0];
  if (rows.length !== 1 || !row) return null;
  const { secretReference, configuration, ...versions } = row;
  const credential = { tenantId, ...versions, provider, secretReference };
  const secretOwner = messagingSecretOwner(credential);
  if (!isOwnedSecretReference(secretReference, secretOwner)) return null;
  const policy = webChatSessionPolicy.safeParse(configuration);
  if (!policy.success || !policy.data.allowedOrigins.includes(origin))
    return null;
  return { tenantId, ...versions, configuration: policy.data, secretOwner };
}

export type WebChatBinding = NonNullable<
  Awaited<ReturnType<typeof resolveWebChatBinding>>
>;

// The adapter's visitor-hmac reference is a local alias. Only the locked
// connection's versioned primary credential can reach the secret service.
export function webChatSigningKeyFor(
  { tenantId, connectionId, revisionId, secretOwner }: WebChatBinding,
  secrets: Pick<WebhookSecretService, "resolveMessagingHmac">,
) {
  const alias = visitorKeyReference({ tenantId, connectionId });
  return async (scope: Scope, reference: string) => {
    if (
      scope.tenantId !== tenantId ||
      scope.connectionId !== connectionId ||
      reference !== alias ||
      secretOwner.kind !== "messaging-connection" ||
      secretOwner.tenantId !== tenantId ||
      secretOwner.connectionId !== connectionId ||
      secretOwner.revisionId !== revisionId ||
      secretOwner.provider !== provider ||
      !isOwnedSecretReference(secretOwner.secretReference, secretOwner)
    )
      return null;
    return secrets.resolveMessagingHmac(secretOwner);
  };
}
