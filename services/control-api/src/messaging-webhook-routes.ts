import { ConflictException } from "@nestjs/common";
import { randomBytes } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { sha256Hex } from "./webhook-security.js";

import type {
  MessagingWebhookBinding,
  MessagingWebhookContext,
} from "@wasalx/core/messaging-contract";
export type { MessagingWebhookBinding, MessagingWebhookContext };

type OwnedRoute = { context: MessagingWebhookContext; routeTokenHash: string };
const unavailable = () =>
  new ConflictException("Messaging webhook binding is not current");

export async function resolveActiveMessagingWebhookRoute(
  db: Pool | PoolClient,
  provider: string,
  routeTokenHash: string,
): Promise<MessagingWebhookContext | null> {
  if (
    typeof provider !== "string" ||
    !/^[a-z][a-z0-9_-]{0,63}$/u.test(provider) ||
    typeof routeTokenHash !== "string" ||
    !/^[a-f0-9]{64}$/u.test(routeTokenHash)
  )
    return null;
  const { rows } = await db.query<MessagingWebhookContext>(
    `SELECT tenant_id AS "tenantId", connection_id AS "connectionId", revision_id AS "revisionId",
            connection_version::text AS "connectionVersion", route_id AS "routeId",
            route_version::text AS "routeVersion", channel_type AS "channelType", provider
       FROM app.resolve_active_messaging_webhook_route($1,$2)`,
    [provider, routeTokenHash],
  );
  return rows.length === 1 ? rows[0]! : null;
}

// Only authorized lifecycle code calls these helpers inside withTenant, after
// establishing the provider account claim and actor/request audit context.
// Lock the parent even on first issue, then read routes in a fresh snapshot
// so a waiter sees the prior issuer's commit. 0289 audits every mutation.
async function lockBinding(
  client: PoolClient,
  binding: MessagingWebhookBinding,
) {
  const { tenantId, connectionVersion } = binding;
  if (
    typeof connectionVersion !== "string" ||
    !/^[1-9][0-9]{0,18}$/u.test(connectionVersion) ||
    client.getTransactionStatus() !== "T"
  )
    return false;
  const tenant = await client.query<{ active: boolean }>(
    "SELECT app.lock_current_active_tenant_for_event_admission() AS active WHERE app.current_tenant_id()=$1",
    [tenantId],
  );
  if (tenant.rows[0]?.active !== true) return false;
  const result = await client.query(
    `SELECT c.id FROM messaging_connections c
       JOIN messaging_connection_revisions r ON r.tenant_id=c.tenant_id AND r.connection_id=c.id
        AND r.id=c.active_revision_id AND r.state='ACTIVE'
       JOIN messaging_provider_adapters a ON a.tenant_id=c.tenant_id AND a.id=c.provider_adapter_id
        AND a.channel_type_id=c.channel_type_id AND a.state='ACTIVE'
       JOIN messaging_channel_types t ON t.tenant_id=c.tenant_id AND t.id=c.channel_type_id AND t.state='ACTIVE'
      WHERE c.tenant_id=$1 AND c.id=$2 AND r.id=$3 AND c.version::text=$4
        AND a.provider_key=$5 AND t.channel_key=$6 AND c.state='WORKING'
      FOR UPDATE OF c FOR SHARE OF r,a,t`,
    [
      tenantId,
      binding.connectionId,
      binding.revisionId,
      connectionVersion,
      binding.provider,
      binding.channelType,
    ],
  );
  return result.rowCount === 1;
}

async function currentRoute(
  client: PoolClient,
  binding: MessagingWebhookBinding,
) {
  const { rows } = await client.query<{ id: string; route_token_hash: string }>(
    `SELECT id,route_token_hash FROM messaging_webhook_routes
      WHERE tenant_id=$1 AND connection_id=$2 AND state<>'REVOKED'
        AND (connection_version IS NULL OR connection_version::text=$3 OR state='PAUSED')
      LIMIT 2 FOR UPDATE`,
    [binding.tenantId, binding.connectionId, binding.connectionVersion],
  );
  if (rows.length > 1) throw unavailable();
  return rows[0];
}

async function resolveOwned(
  client: PoolClient,
  binding: MessagingWebhookBinding,
  routeId: string,
  routeTokenHash: string,
): Promise<OwnedRoute | null> {
  const context = await resolveActiveMessagingWebhookRoute(
    client,
    binding.provider,
    routeTokenHash,
  );
  if (
    !context ||
    context.tenantId !== binding.tenantId ||
    context.connectionId !== binding.connectionId ||
    context.revisionId !== binding.revisionId ||
    context.connectionVersion !== binding.connectionVersion ||
    context.channelType !== binding.channelType ||
    context.provider !== binding.provider ||
    context.routeId !== routeId
  )
    return null;
  return { context, routeTokenHash };
}

/** Digest-only health/ownership check. Never reconstruct a registration URL. */
export async function inspectMessagingWebhookRoute(
  client: PoolClient,
  binding: MessagingWebhookBinding,
) {
  if (!(await lockBinding(client, binding))) return null;
  const route = await currentRoute(client, binding);
  return route
    ? resolveOwned(client, binding, route.id, route.route_token_hash)
    : null;
}

// Keep the one-time registration token out of JSON, object spreads and logs.
function registration<T extends { context: MessagingWebhookContext }>(
  result: T,
  routeToken: string,
) {
  return Object.defineProperty(result, "routeToken", {
    value: routeToken,
  }) as T & { readonly routeToken: string };
}

export async function issueMessagingWebhookRoute(
  client: PoolClient,
  binding: MessagingWebhookBinding,
) {
  if (
    !(await lockBinding(client, binding)) ||
    (await currentRoute(client, binding))
  )
    throw unavailable();
  const routeToken = randomBytes(32).toString("base64url");
  const digest = await sha256Hex(routeToken);
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO messaging_webhook_routes
       (tenant_id,connection_id,revision_id,connection_version,channel_key,provider_key,provider_path,route_token_hash)
     VALUES ($1,$2,$3,$4,$5,$6,$6,$7) RETURNING id`,
    [
      binding.tenantId,
      binding.connectionId,
      binding.revisionId,
      binding.connectionVersion,
      binding.channelType,
      binding.provider,
      digest,
    ],
  );
  const issued = await resolveOwned(client, binding, rows[0]!.id, digest);
  if (!issued) throw unavailable();
  return registration({ context: issued.context }, routeToken);
}

export async function rotateMessagingWebhookRoute(
  client: PoolClient,
  expected: MessagingWebhookContext,
) {
  const current = await inspectMessagingWebhookRoute(client, expected);
  if (
    !current ||
    expected.routeId !== current.context.routeId ||
    expected.routeVersion !== current.context.routeVersion
  )
    throw unavailable();
  const routeToken = randomBytes(32).toString("base64url");
  const digest = await sha256Hex(routeToken);
  const result = await client.query(
    `UPDATE messaging_webhook_routes
        SET route_token_hash=$5,version=version+1,updated_at=clock_timestamp()
      WHERE tenant_id=$1 AND connection_id=$2 AND id=$3 AND version=$4 AND state='ACTIVE'`,
    [
      expected.tenantId,
      expected.connectionId,
      expected.routeId,
      expected.routeVersion,
      digest,
    ],
  );
  if (result.rowCount !== 1) throw unavailable();
  const issued = await resolveOwned(client, expected, expected.routeId, digest);
  if (!issued) throw unavailable();
  return registration(
    { context: issued.context, previousRouteTokenHash: current.routeTokenHash },
    routeToken,
  );
}

// An authorized disconnect must still work after suspension. Compare the
// immutable issued identity and current route version under RLS, without
// relaxing the active-tenant gate for inspection, rotation or ingress.
export async function revokeMessagingWebhookRoute(
  client: PoolClient,
  expected: MessagingWebhookContext,
): Promise<OwnedRoute> {
  const {
    tenantId,
    connectionId,
    revisionId,
    connectionVersion,
    channelType,
    provider,
    routeId,
    routeVersion,
  } = expected;
  if (
    typeof routeVersion !== "string" ||
    typeof connectionVersion !== "string" ||
    client.getTransactionStatus() !== "T"
  )
    throw unavailable();
  const { rows } = await client.query<{
    version: string;
    route_token_hash: string;
  }>(
    `UPDATE messaging_webhook_routes SET state='REVOKED',version=version+1,updated_at=clock_timestamp()
      WHERE tenant_id=app.current_tenant_id() AND tenant_id=$1 AND connection_id=$2
        AND revision_id=$3 AND connection_version::text=$4 AND channel_key=$5 AND provider_key=$6
        AND id=$7 AND version::text=$8 AND state IN ('ACTIVE','PAUSED')
      RETURNING version::text,route_token_hash`,
    [
      tenantId,
      connectionId,
      revisionId,
      connectionVersion,
      channelType,
      provider,
      routeId,
      routeVersion,
    ],
  );
  if (!rows[0]) throw unavailable();
  return {
    context: {
      tenantId,
      connectionId,
      revisionId,
      connectionVersion,
      channelType,
      provider,
      routeId,
      routeVersion: rows[0].version,
    },
    routeTokenHash: rows[0].route_token_hash,
  };
}
