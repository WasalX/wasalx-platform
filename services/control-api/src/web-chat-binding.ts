import { webChatProvider } from "#web-chat";
import { webChatSessionPolicy } from "@wasalx/core/web-chat-session";
import type { PoolClient } from "pg";
import type { DatabaseService } from "./database.service.js";
import { sha256Hex } from "./webhook-security.js";

const provider = webChatProvider();

type Scope = { tenantId: string; connectionId: string };

export async function resolveWebChatBinding(
  db: Pick<DatabaseService, "resolveMessagingWebhookRoute" | "withTenant">,
  widgetId: string,
  origin: string,
) {
  if (!/^[A-Za-z0-9_-]{1,128}$/u.test(widgetId)) return null;
  const routeHash = await sha256Hex(widgetId);
  const route = await db.resolveMessagingWebhookRoute(
    provider.provider,
    routeHash,
  );
  if (
    !route ||
    route.provider !== provider.provider.toUpperCase() ||
    route.legacy_connection_id !== null
  )
    return null;

  const scope = {
    tenantId: route.tenant_id,
    connectionId: route.connection_id,
  };
  const active = await db.withTenant(scope.tenantId, (client) =>
    lockWebChatBinding(client, scope, origin, routeHash),
  );
  if (!active?.routeId || !active.routeVersion) return null;
  const { routeId, routeVersion, connectionVersion, ...binding } = active;
  return {
    ...binding,
    route: { routeHash, routeId, routeVersion, connectionVersion },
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
  const secretReference = provider.visitorKeyReference(scope);
  const { rows } = await client.query<{
    routeId: string | null;
    routeVersion: string | null;
    connectionVersion: string;
    revisionId: string;
    configuration: unknown;
  }>(
    `SELECT w.id AS "routeId", w.version AS "routeVersion", c.version AS "connectionVersion",
            r.id AS "revisionId", r.configuration
       FROM messaging_connections c
       LEFT JOIN LATERAL (
         SELECT id,version FROM messaging_webhook_routes
          WHERE tenant_id=c.tenant_id AND connection_id=c.id
            AND route_token_hash=$3 AND state='ACTIVE'
            AND EXISTS (
              SELECT FROM app.resolve_messaging_webhook_route('web-chat',$3) resolved
               WHERE resolved.tenant_id=c.tenant_id AND resolved.connection_id=c.id
                 AND resolved.legacy_connection_id IS NULL
            )
          FOR SHARE
       ) w ON true
       JOIN messaging_connection_revisions r
         ON r.tenant_id=c.tenant_id AND r.connection_id=c.id AND r.id=c.active_revision_id
       JOIN messaging_channel_types t ON t.tenant_id=c.tenant_id AND t.id=c.channel_type_id
       JOIN messaging_provider_adapters a
         ON a.tenant_id=c.tenant_id AND a.id=c.provider_adapter_id AND a.channel_type_id=t.id
      WHERE c.tenant_id=$1 AND c.id=$2 AND ($3::text IS NULL OR w.id IS NOT NULL)
        AND c.legacy_connection_id IS NULL AND c.secret_reference=$4
        AND c.state='WORKING' AND r.state='ACTIVE'
        AND t.channel_key='WEB_CHAT' AND t.state='ACTIVE'
        AND a.provider_key='web-chat' AND a.state='ACTIVE'
        AND app.lock_current_active_tenant_for_event_admission()
      FOR SHARE OF c,r,t,a`,
    [scope.tenantId, scope.connectionId, routeHash ?? null, secretReference],
  );
  const row = rows[0];
  if (rows.length !== 1 || !row) return null;
  const policy = webChatSessionPolicy.safeParse(row.configuration);
  if (!policy.success || !policy.data.allowedOrigins.includes(origin))
    return null;
  return {
    ...scope,
    ...row,
    configuration: policy.data,
    secretReference,
  };
}

export type WebChatBinding = NonNullable<
  Awaited<ReturnType<typeof resolveWebChatBinding>>
>;
