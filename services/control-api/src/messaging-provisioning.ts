import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from "@nestjs/common";
import {
  messagingProviderDescriptor,
  RecoverMessagingConnectionStage,
  ReserveMessagingConnection,
  StageMessagingConnection,
} from "@wasalx/core/messaging-providers";
import { createHash, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { appendAudit } from "./audit.js";
import type { DatabaseService } from "./database.service.js";
import { requirePrivilegedAuthentication } from "./privileged-auth.js";
import { can, isTenantRole } from "./rbac.js";
import type { Principal } from "./types.js";

type Database = Pick<DatabaseService, "withTenant">;
type Descriptor = ReturnType<typeof messagingProviderDescriptor>;
type Catalog = {
  channel_id: string;
  channel_version: string;
  adapter_id: string;
  adapter_version: string;
};

function conflict() {
  return new ConflictException("Messaging setup changed or is unavailable");
}

async function authorize(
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

async function lockCatalog(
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

type Recovery = ReturnType<typeof RecoverMessagingConnectionStage.parse> & {
  recover: true;
};

const unconsumed = `state='PROVISIONING' AND secret_reference IS NULL
                    AND legacy_connection_id IS NULL AND provider_connection_id IS NULL
                    AND active_revision_id IS NULL`;

async function lockAttempt(
  client: PoolClient,
  tenantId: string,
  catalog: Catalog,
  operationId: string,
  name: string,
) {
  const result = await client.query<{
    id: string;
    provisioning_binding_sha256: string;
  }>(
    `SELECT id,provisioning_binding_sha256 FROM messaging_connections
      WHERE tenant_id=$1 AND stage_operation_sha256=$2
        AND channel_type_id=$3 AND provider_adapter_id=$4 AND name=$5
        AND version=1 AND ${unconsumed} FOR UPDATE`,
    [
      tenantId,
      operationDigest(tenantId, operationId),
      catalog.channel_id,
      catalog.adapter_id,
      name,
    ],
  );
  if (result.rowCount !== 1 || !result.rows[0]) throw conflict();
  return result.rows[0];
}

type Stage = ReturnType<typeof StageMessagingConnection.parse> | Recovery;
type Reservation = ReturnType<typeof ReserveMessagingConnection.parse>;

const noChildren = `NOT EXISTS (SELECT FROM messaging_connection_revisions
                                WHERE tenant_id=$1 AND connection_id=$2)
                    AND NOT EXISTS (SELECT FROM messaging_webhook_routes
                                WHERE tenant_id=$1 AND connection_id=$2)`;

function operationDigest(tenantId: string, operationId: string) {
  return createHash("sha256")
    .update(JSON.stringify([tenantId.toLowerCase(), operationId.toLowerCase()]))
    .digest("hex");
}

// The digest binds the staged version, even when rechecking a reservation
// after the connection version has advanced.
export async function withProvisioningBinding<T>(
  db: Database,
  actor: Principal,
  requestId: string,
  input: Stage | Reservation,
  reserved: boolean,
  work: (
    client: import("pg").PoolClient,
    args: string[],
    binding: Pick<
      ReturnType<typeof messagingProviderDescriptor>,
      "provider" | "channelType"
    > & { version: number },
  ) => Promise<T>,
) {
  if (!isTenantRole(actor?.role) || !can(actor.role, "connection:write"))
    throw new ForbiddenException();
  const { tenantId, userId } = actor;
  const descriptor = messagingProviderDescriptor({
    provider: input.provider,
    channelType: input.channelType,
  });
  const { provider, channelType, capabilities } = descriptor;
  const initial = "name" in input;
  const recovery = "recover" in input;
  const version = initial ? 1 : input.expectedVersion;
  try {
    return await db.withTenant(tenantId, async (client) => {
      const membershipId = await authorize(client, actor, requestId);
      const catalog = await lockCatalog(
        client,
        tenantId,
        descriptor,
        initial && !recovery,
      );
      const attempt = recovery
        ? await lockAttempt(
            client,
            tenantId,
            catalog,
            input.operationId,
            input.name,
          )
        : undefined;
      const connectionId = attempt
        ? attempt.id
        : initial
          ? randomUUID()
          : input.connectionId;
      // A stage is bound to this membership incarnation and exact server policy.
      // The digest is not a credential. Advancing the version consumes it once.
      // PostgreSQL UUID equality ignores case. Only UUIDs are folded, never
      // OIDC subjects, channel keys or the capability snapshot.
      const digest = (tenant: string, user: string) =>
        createHash("sha256")
          .update(
            JSON.stringify([
              tenant,
              user,
              membershipId.toLowerCase(),
              actor.role,
              connectionId.toLowerCase(),
              version,
              provider,
              channelType,
              catalog.channel_id.toLowerCase(),
              catalog.channel_version,
              catalog.adapter_id.toLowerCase(),
              catalog.adapter_version,
              capabilities,
            ]),
          )
          .digest("hex");
      const binding = digest(tenantId.toLowerCase(), userId.toLowerCase());
      if (recovery) {
        if (attempt?.provisioning_binding_sha256 !== binding) throw conflict();
        await requirePrivilegedAuthentication(
          client,
          actor,
          "recovering a messaging setup",
        );
      }
      const args = [
        tenantId,
        connectionId,
        catalog.channel_id,
        catalog.adapter_id,
        binding,
      ];
      if (!initial) {
        // Wait for child FK locks before taking the READ COMMITTED snapshot
        // used by both NOT EXISTS checks. Hold the parent until commit.
        // Pre-recovery stages hashed the original tenant header verbatim.
        // Allow that exact legacy spelling only on rows without an operation.
        const legacy =
          tenantId !== tenantId.toLowerCase() || userId !== userId.toLowerCase()
            ? digest(tenantId, userId)
            : null;
        const locked = await client.query<{
          provisioning_binding_sha256: string;
        }>(
          `SELECT provisioning_binding_sha256 FROM messaging_connections
            WHERE tenant_id=$1 AND id=$2 AND channel_type_id=$3 AND provider_adapter_id=$4
              AND (provisioning_binding_sha256=$5 OR
                   (stage_operation_sha256 IS NULL AND provisioning_binding_sha256=$7))
              AND version=$6 AND ${unconsumed} FOR UPDATE`,
          [...args, reserved ? version + 1 : version, legacy],
        );
        if (locked.rowCount !== 1) throw conflict();
        if (legacy && locked.rows[0].provisioning_binding_sha256 === legacy)
          args[4] = legacy;
      }
      return work(client, args, { provider, channelType, version });
    });
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "55P03"
    )
      throw conflict();
    throw error;
  }
}

async function provision(
  db: Database,
  actor: Principal,
  requestId: string,
  input: Stage | Reservation,
) {
  return withProvisioningBinding(
    db,
    actor,
    requestId,
    input,
    false,
    async (client, args, { provider, channelType, version }) => {
      const [tenantId, connectionId] = args;
      const initial = "name" in input;
      // Check expiry and children in a fresh snapshot after waiting on FK locks.
      const row =
        "recover" in input
          ? await client.query<{ version: string }>(
              `SELECT version FROM messaging_connections
              WHERE tenant_id=$1 AND id=$2 AND stage_recover_until>clock_timestamp()
                AND ${noChildren}`,
              [tenantId, connectionId],
            )
          : initial
            ? await client.query<{ version: string }>(
                `INSERT INTO messaging_connections
             (tenant_id,id,channel_type_id,provider_adapter_id,provisioning_binding_sha256,name,version,
              stage_operation_sha256,stage_recover_until)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,
             CASE WHEN $8::text IS NOT NULL THEN now() + (
               SELECT make_interval(mins => privileged_reauth_minutes)
                 FROM tenant_settings WHERE tenant_id=$1) END)
           ON CONFLICT (tenant_id,stage_operation_sha256)
             WHERE stage_operation_sha256 IS NOT NULL DO NOTHING RETURNING version`,
                [
                  ...args,
                  input.name,
                  version,
                  input.operationId
                    ? operationDigest(tenantId, input.operationId)
                    : null,
                ],
              )
            : await client.query<{ version: string }>(
                `UPDATE messaging_connections c SET version=version+1,updated_at=now()
            WHERE tenant_id=$1 AND id=$2
              AND ${noChildren}
           RETURNING version`,
                [tenantId, connectionId],
              );
      if (!row.rows[0]) throw conflict();
      const receipt = {
        connectionId,
        provider,
        channelType,
        state: "PROVISIONING" as const,
        version: Number(row.rows[0].version),
      };
      await appendAudit(client, actor, {
        action:
          "recover" in input
            ? "messaging.connection.stage_recovered"
            : initial
              ? "messaging.connection.staged"
              : "messaging.connection.reserved",
        targetType: "messaging_connection",
        targetId: connectionId,
        requestId,
        newValue: receipt,
      });
      return receipt;
    },
  );
}

/** Allocate a real ID before the provider can issue a connection-scoped credential. */
export async function stageMessagingConnection(
  db: Database,
  actor: Principal,
  requestId: string,
  input: unknown,
) {
  const parsed = StageMessagingConnection.safeParse(input);
  if (!parsed.success) throw new BadRequestException("Invalid messaging setup");
  return provision(db, actor, requestId, parsed.data);
}

/** Explicit receipt lookup only. A miss must never allocate a replacement. */
export async function recoverMessagingConnectionStage(
  db: Database,
  actor: Principal,
  requestId: string,
  input: unknown,
) {
  const parsed = RecoverMessagingConnectionStage.safeParse(input);
  if (!parsed.success) throw new BadRequestException("Invalid messaging setup");
  const { connectionId, version } = await provision(db, actor, requestId, {
    ...parsed.data,
    recover: true,
  });
  return { connectionId, version };
}

/** Internal handoff only. No credential write, webhook or activation is authorized here. */
export async function reserveMessagingConnection(
  db: Database,
  actor: Principal,
  requestId: string,
  input: unknown,
) {
  const parsed = ReserveMessagingConnection.safeParse(input);
  if (!parsed.success)
    throw new BadRequestException("Invalid messaging reservation");
  const receipt = await provision(db, actor, requestId, parsed.data);
  return { ...receipt, tenantId: actor.tenantId, actorId: actor.userId };
}
