import { ConflictException, ForbiddenException } from "@nestjs/common";
import type { messagingProviderDescriptor } from "@wasalx/core/messaging-providers";
import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { requirePrivilegedAuthentication } from "./privileged-auth.js";
import { can, isTenantRole } from "./rbac.js";
import type { Principal } from "./types.js";

type Descriptor = ReturnType<typeof messagingProviderDescriptor>;
type Catalog = {
  channel_id: string;
  channel_version: string;
  adapter_id: string;
  adapter_version: string;
};

export function conflict() {
  return new ConflictException("Messaging setup changed or is unavailable");
}

export function requireSetupPermission(actor: Principal) {
  if (!isTenantRole(actor?.role) || !can(actor.role, "connection:write"))
    throw new ForbiddenException();
}

export async function authorize(
  client: PoolClient,
  actor: Principal,
  requestId: string,
) {
  const current = await client.query<{ role: string | null }>(
    "SELECT app.lock_current_operator_principal($1,$2,$3,$4) AS role",
    [actor.userId, actor.subject, actor.email, actor.role],
  );
  if (current.rows[0]?.role !== actor.role) throw new ForbiddenException();

  // The volatile lock function can see a replacement newer than its calling
  // statement's snapshot. Read the ID in a fresh snapshot under its row lock.
  const memberships = await client.query<{ id: string }>(
    `SELECT id FROM tenant_memberships
      WHERE tenant_id=$1 AND user_id=$2 AND role=$3 AND state='ACTIVE'`,
    [actor.tenantId, actor.userId, actor.role],
  );
  const membership = memberships.rows[0];
  if (!membership) throw new ForbiddenException();
  await requirePrivilegedAuthentication(
    client,
    actor,
    "setting up messaging connections",
  );
  await client.query(
    "SELECT set_config('app.actor_id',$1,true),set_config('app.request_id',$2,true)",
    [actor.userId, requestId],
  );
  return membership.id;
}

export async function lockCatalog(
  client: PoolClient,
  tenantId: string,
  descriptor: Descriptor,
  create: boolean,
) {
  const { channelType, provider, capabilities } = descriptor;
  const args = [tenantId, channelType, provider, capabilities];
  if (create) {
    await client.query(
      `INSERT INTO messaging_channel_types(tenant_id, channel_key, display_name)
       VALUES ($1,$2,$2) ON CONFLICT (tenant_id,channel_key) DO NOTHING`,
      [tenantId, channelType],
    );
    await client.query(
      `INSERT INTO messaging_provider_adapters
         (tenant_id, channel_type_id, provider_key, display_name, capability_snapshot)
       SELECT tenant_id,id,$3,$3,$4 FROM messaging_channel_types
        WHERE tenant_id=$1 AND channel_key=$2 AND state='ACTIVE'
       ON CONFLICT (tenant_id,channel_type_id,provider_key) DO NOTHING`,
      args,
    );
  }
  // Compare JSONB before parsing. Applying defaults to a partial stored snapshot
  // would silently approve it after a provider policy change.
  const catalog = await client.query<Catalog>(
    `SELECT t.id AS channel_id,t.version AS channel_version,
            a.id AS adapter_id,a.version AS adapter_version
       FROM messaging_provider_adapters a
       JOIN messaging_channel_types t ON t.tenant_id=a.tenant_id AND t.id=a.channel_type_id
      WHERE t.tenant_id=$1 AND t.channel_key=$2 AND a.provider_key=$3
        AND a.state='ACTIVE' AND t.state='ACTIVE'
        AND t.default_capabilities='{}'::jsonb
        AND a.capability_snapshot=$4 AND a.configuration_schema='{}'::jsonb
      FOR SHARE OF t,a`,
    args,
  );
  if (!catalog.rows[0]) throw conflict();
  return catalog.rows[0];
}

export function setupBinding(
  actor: Principal,
  membershipId: string,
  descriptor: Descriptor,
  catalog: Catalog,
  connectionId: string,
  version: number,
) {
  const { tenantId, userId } = actor;
  const { provider, channelType, capabilities } = descriptor;
  return createHash("sha256")
    .update(
      JSON.stringify([
        tenantId,
        userId,
        membershipId,
        actor.role,
        connectionId,
        version,
        provider,
        channelType,
        catalog.channel_id,
        catalog.channel_version,
        catalog.adapter_id,
        catalog.adapter_version,
        capabilities,
      ]),
    )
    .digest("hex");
}
