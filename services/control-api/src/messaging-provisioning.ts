import { BadRequestException } from "@nestjs/common";
import {
  messagingProviderDescriptor,
  ReserveMessagingConnection,
  StageMessagingConnection,
} from "@wasalx/core/messaging-providers";
import { randomUUID } from "node:crypto";
import { appendAudit } from "./audit.js";
import type { DatabaseService } from "./database.service.js";
import {
  authorize,
  conflict,
  lockCatalog,
  requireSetupPermission,
  setupBinding,
} from "./messaging-setup.js";
import type { Principal } from "./types.js";

type Database = Pick<DatabaseService, "withTenant">;

type Stage = ReturnType<typeof StageMessagingConnection.parse>;
type Reservation = ReturnType<typeof ReserveMessagingConnection.parse>;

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
  requireSetupPermission(actor);
  const { tenantId } = actor;
  const descriptor = messagingProviderDescriptor({
    provider: input.provider,
    channelType: input.channelType,
  });
  const { provider, channelType } = descriptor;
  const initial = "name" in input;
  const connectionId = initial ? randomUUID() : input.connectionId;
  const version = initial ? 1 : input.expectedVersion;
  try {
    return await db.withTenant(tenantId, async (client) => {
      const membershipId = await authorize(client, actor, requestId);
      const catalog = await lockCatalog(client, tenantId, descriptor, initial);
      // A stage is bound to this membership incarnation and exact server policy.
      // The digest is not a credential. Advancing the version consumes it once.
      const binding = setupBinding(
        actor,
        membershipId,
        descriptor,
        catalog,
        connectionId,
        version,
      );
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
        const locked = await client.query(
          `SELECT id FROM messaging_connections
            WHERE tenant_id=$1 AND id=$2 AND channel_type_id=$3 AND provider_adapter_id=$4
              AND provisioning_binding_sha256=$5 AND version=$6
              AND state='PROVISIONING' AND secret_reference IS NULL
              AND legacy_connection_id IS NULL AND provider_connection_id IS NULL
              AND active_revision_id IS NULL FOR UPDATE`,
          [...args, reserved ? version + 1 : version],
        );
        if (locked.rowCount !== 1) throw conflict();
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
      const row = initial
        ? await client.query<{ version: string }>(
            `INSERT INTO messaging_connections
             (tenant_id,id,channel_type_id,provider_adapter_id,provisioning_binding_sha256,name,version)
           VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING version`,
            [...args, input.name, version],
          )
        : await client.query<{ version: string }>(
            `UPDATE messaging_connections c SET version=version+1,updated_at=now()
            WHERE tenant_id=$1 AND id=$2
              AND NOT EXISTS (SELECT FROM messaging_connection_revisions
                              WHERE tenant_id=$1 AND connection_id=c.id)
              AND NOT EXISTS (SELECT FROM messaging_webhook_routes
                              WHERE tenant_id=$1 AND connection_id=c.id)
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
        action: initial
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
