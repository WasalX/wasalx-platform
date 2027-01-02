import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
} from "@nestjs/common";
import {
  MessagingConnectionActivationSchema,
  MessagingConnectionOnboardingSchema,
  messagingConnectionProvider,
} from "@wasalx/core/messaging-connection";
import { isOwnedSecretReference } from "@wasalx/core/secret-reference";
import { isDeepStrictEqual } from "node:util";
import type { PoolClient } from "pg";
import { appendAudit } from "./audit.js";
import { DatabaseService } from "./database.service.js";
import {
  listCursor,
  listLimit,
  takeListPage,
  type ListPageQuery,
} from "./list-pagination.js";
import { Requires } from "./permission.guard.js";
import { requirePrivilegedAuthentication } from "./privileged-auth.js";
import { can } from "./rbac.js";
import type { AuthenticatedRequest } from "./types.js";

type Descriptor = NonNullable<ReturnType<typeof messagingConnectionProvider>>;
type LegacyBinding = {
  id: string;
  name: string;
  session_id: string;
  secret_reference: string;
  hmac_secret_reference: string;
};
type Connection = {
  id: string;
  state: string;
  version: string;
};

function unavailable() {
  return new ConflictException(
    "Messaging connection changed or is unavailable",
  );
}

async function authorizeWrite(
  client: PoolClient,
  request: AuthenticatedRequest,
) {
  const actor = request.principal;
  const current = (
    await client
      .query<{ role: string | null }>(
        "SELECT app.lock_current_operator_principal($1,$2,$3,$4) AS role",
        [actor.userId, actor.subject, actor.email, actor.role],
      )
      .catch((error: unknown) => {
        if (
          error &&
          typeof error === "object" &&
          "code" in error &&
          error.code === "55P03"
        )
          throw unavailable();
        throw error;
      })
  ).rows[0];
  if (current?.role !== actor.role || !can(actor.role, "connection:write")) {
    throw new ForbiddenException("Messaging connection access denied");
  }
  await requirePrivilegedAuthentication(
    client,
    actor,
    "changing messaging connections",
  );
  // Attribute the row-level audit triggers as well as the user action.
  await client.query(
    "SELECT set_config('app.actor_id',$1,true),set_config('app.request_id',$2,true)",
    [actor.userId, String(request.id)],
  );
}

async function loadBinding(
  client: PoolClient,
  tenantId: string,
  legacyId: string,
  adapter: Descriptor,
  configuration: unknown,
) {
  const source = (
    await client.query<LegacyBinding>(
      `SELECT c.id,c.name,s.id AS session_id,c.secret_reference,r.hmac_secret_reference
       FROM connections c
       JOIN provider_sessions s ON s.tenant_id=c.tenant_id AND s.connection_id=c.id
         AND s.ownership_state='ACTIVE' AND s.state='WORKING'
       JOIN webhook_routes r ON r.tenant_id=c.tenant_id AND r.connection_id=c.id
         AND r.provider=c.provider AND r.reservation_release_id IS NULL AND r.state='ACTIVE'
         AND (r.provider<>'META' OR r.external_key=s.opaque_session_id)
      WHERE c.tenant_id=$1 AND c.id=$2 AND c.provider=$3 AND c.state='WORKING'
      FOR SHARE OF c,s,r`,
      [tenantId, legacyId, adapter.provider.toUpperCase()],
    )
  ).rows[0];
  if (!source) throw new NotFoundException("Working connection not found");

  // WAHA's admin reference is shared infrastructure and must never be copied.
  const waha = adapter.provider === "waha";
  const reference = waha
    ? source.hmac_secret_reference
    : source.secret_reference;
  if (
    !isOwnedSecretReference(reference, {
      kind: waha ? "waha-webhook" : "meta-connection",
      tenantId,
      connectionId: source.id,
    })
  )
    throw unavailable();
  return {
    name: source.name,
    reference,
    configuration: {
      legacyConnectionId: source.id,
      providerSessionId: source.session_id,
      configuration: adapter.parseConfiguration(configuration),
    },
  };
}

async function ensureAdapter(
  client: PoolClient,
  tenantId: string,
  adapter: Descriptor,
) {
  // Never overwrite a retired catalog row or silently expand existing permissions.
  await client.query(
    `INSERT INTO messaging_channel_types(tenant_id,channel_key,display_name)
     VALUES ($1,$2,$2) ON CONFLICT (tenant_id,channel_key) DO NOTHING`,
    [tenantId, adapter.channelType],
  );
  await client.query(
    `INSERT INTO messaging_provider_adapters
       (tenant_id,channel_type_id,provider_key,display_name,capability_snapshot)
     SELECT tenant_id,id,$3,$3,$4 FROM messaging_channel_types
      WHERE tenant_id=$1 AND channel_key=$2 AND state='ACTIVE'
     ON CONFLICT (tenant_id,channel_type_id,provider_key) DO NOTHING`,
    [tenantId, adapter.channelType, adapter.provider, adapter.capabilities],
  );
  const row = (
    await client.query<{ id: string; channel_type_id: string }>(
      `SELECT a.id,a.channel_type_id FROM messaging_provider_adapters a
       JOIN messaging_channel_types t ON t.tenant_id=a.tenant_id AND t.id=a.channel_type_id
      WHERE a.tenant_id=$1 AND t.channel_key=$2 AND a.provider_key=$3
        AND a.state='ACTIVE' AND t.state='ACTIVE'
        AND a.capability_snapshot=$4 AND a.configuration_schema='{}'::jsonb
      FOR SHARE OF a,t`,
      [tenantId, adapter.channelType, adapter.provider, adapter.capabilities],
    )
  ).rows[0];
  if (!row) throw unavailable();
  return row;
}

async function receipt(
  client: PoolClient,
  request: AuthenticatedRequest,
  connection: Connection,
  revisionId: string,
  action: "onboarded" | "activated",
) {
  const result = {
    id: connection.id,
    revisionId,
    state: connection.state,
    version: Number(connection.version),
  };
  await appendAudit(client, request.principal, {
    action: `messaging.connection.${action}`,
    targetType: "messaging_connection",
    targetId: result.id,
    newValue: result,
    requestId: String(request.id),
  });
  return result;
}

@Controller("v1/messaging/connections")
export class MessagingConnectionsController {
  constructor(private readonly database: DatabaseService) {}

  @Get()
  @Requires("connection:read")
  async list(
    @Req() request: AuthenticatedRequest,
    @Query() query: ListPageQuery,
  ) {
    const limit = listLimit(query.limit);
    const tenantId = request.principal.tenantId;
    const rows = await this.database.rows<
      Connection & { provider: string; revisionId: string | null }
    >(
      tenantId,
      `SELECT c.id,c.state,c.version,a.provider_key AS provider,c.legacy_connection_id AS "legacyConnectionId",
              r.id AS "revisionId",r.state AS "revisionState",t.channel_key AS "channelType"
         FROM messaging_connections c
         JOIN tenants tenant ON tenant.id=c.tenant_id AND tenant.state='ACTIVE'
         JOIN messaging_provider_adapters a ON a.id=c.provider_adapter_id AND a.tenant_id=c.tenant_id
         JOIN messaging_channel_types t ON t.id=c.channel_type_id AND t.tenant_id=c.tenant_id AND t.id=a.channel_type_id
         LEFT JOIN messaging_connection_revisions r ON r.tenant_id=c.tenant_id AND r.connection_id=c.id
           AND (r.id=c.active_revision_id OR (c.active_revision_id IS NULL AND r.revision_no=1))
        WHERE c.tenant_id=$1 AND c.legacy_connection_id IS NOT NULL
          AND c.provisioning_binding_sha256 IS NULL AND ($2::uuid IS NULL OR c.id>$2)
        ORDER BY c.id LIMIT $3`,
      [tenantId, listCursor(query.cursor), limit + 1],
    );
    return takeListPage(
      rows.map((row) => ({ ...row, version: Number(row.version) })),
      limit,
      (row) => row.id,
    );
  }

  @Post()
  @Requires("connection:write")
  async onboard(@Req() request: AuthenticatedRequest, @Body() body: unknown) {
    const parsed = MessagingConnectionOnboardingSchema.safeParse(body);
    if (!parsed.success)
      throw new BadRequestException("Invalid messaging connection");
    const { provider, legacyConnectionId } = parsed.data;
    const adapter = messagingConnectionProvider(provider);
    if (!adapter)
      throw new BadRequestException("Unsupported messaging provider");
    const { tenantId, userId } = request.principal;
    return this.database.withTenant(tenantId, async (client) => {
      await authorizeWrite(client, request);
      const source = await loadBinding(
        client,
        tenantId,
        legacyConnectionId,
        adapter,
        parsed.data.configuration,
      );
      const catalog = await ensureAdapter(client, tenantId, adapter);
      // The legacy UUID is the stable identity of this compatibility adapter.
      const connection = (
        await client.query<Connection>(
          `INSERT INTO messaging_connections
           (tenant_id,channel_type_id,provider_adapter_id,legacy_connection_id,provider_connection_id,name,secret_reference)
         VALUES ($1,$2,$3,$4::uuid,$4::uuid::text,$5,$6)
         ON CONFLICT (tenant_id,provider_adapter_id,provider_connection_id) DO NOTHING
         RETURNING id,state,version`,
          [
            tenantId,
            catalog.channel_type_id,
            catalog.id,
            legacyConnectionId,
            source.name,
            source.reference,
          ],
        )
      ).rows[0];
      if (!connection) throw unavailable();
      const revision = (
        await client.query<{ id: string }>(
          `INSERT INTO messaging_connection_revisions
           (tenant_id,connection_id,revision_no,configuration,capability_snapshot,created_by)
         VALUES ($1,$2,1,$3,$4,$5) RETURNING id`,
          [
            tenantId,
            connection.id,
            source.configuration,
            adapter.capabilities,
            userId,
          ],
        )
      ).rows[0]!;
      return receipt(client, request, connection, revision.id, "onboarded");
    });
  }

  @Post(":id/activate")
  @HttpCode(200)
  @Requires("connection:write")
  async activate(
    @Req() request: AuthenticatedRequest,
    @Param("id") id: string,
    @Body() body: unknown,
  ) {
    const parsed = MessagingConnectionActivationSchema.safeParse({
      connectionId: id,
      body,
    });
    if (!parsed.success)
      throw new BadRequestException("Invalid messaging activation");
    const {
      connectionId,
      body: { revisionId, expectedVersion },
    } = parsed.data;
    const { tenantId } = request.principal;
    return this.database.withTenant(tenantId, async (client) => {
      await authorizeWrite(client, request);
      // Child inserts hold a foreign-key lock on the connection. Wait for them
      // before taking the READ COMMITTED snapshot used for both absence checks.
      const locked = await client.query(
        `SELECT id FROM messaging_connections
          WHERE tenant_id=$1 AND id=$2 AND version=$3
            AND legacy_connection_id IS NOT NULL AND provisioning_binding_sha256 IS NULL
            AND state='PROVISIONING' AND active_revision_id IS NULL FOR UPDATE`,
        [tenantId, connectionId, expectedVersion],
      );
      if (locked.rowCount !== 1) throw unavailable();
      const draft = (
        await client.query<{
          legacy_connection_id: string;
          provider_key: string;
          channel_key: string;
          secret_reference: string;
          configuration: unknown;
          capability_snapshot: unknown;
        }>(
          `SELECT c.legacy_connection_id,c.secret_reference,a.provider_key,t.channel_key,
                r.configuration,r.capability_snapshot
           FROM messaging_connections c
           JOIN messaging_provider_adapters a ON a.tenant_id=c.tenant_id AND a.id=c.provider_adapter_id
             AND a.channel_type_id=c.channel_type_id AND a.state='ACTIVE' AND a.configuration_schema='{}'::jsonb
           JOIN messaging_channel_types t ON t.tenant_id=c.tenant_id AND t.id=c.channel_type_id AND t.state='ACTIVE'
           JOIN messaging_connection_revisions r ON r.tenant_id=c.tenant_id AND r.connection_id=c.id
             AND r.id=$3 AND r.state='DRAFT' AND r.revision_no=1 AND r.capability_snapshot=a.capability_snapshot
          WHERE c.tenant_id=$1 AND c.id=$2
            AND c.provider_connection_id=c.legacy_connection_id::text
            AND NOT EXISTS (SELECT FROM messaging_connection_revisions other
                 WHERE other.tenant_id=c.tenant_id AND other.connection_id=c.id AND other.id<>r.id)
            AND NOT EXISTS (SELECT FROM messaging_webhook_routes route
                 WHERE route.tenant_id=c.tenant_id AND route.connection_id=c.id)
          FOR UPDATE OF r FOR SHARE OF a,t`,
          [tenantId, connectionId, revisionId],
        )
      ).rows[0];
      if (!draft) throw unavailable();
      const adapter = messagingConnectionProvider(draft.provider_key);
      if (
        !adapter ||
        adapter.channelType !== draft.channel_key ||
        !isDeepStrictEqual(adapter.capabilities, draft.capability_snapshot)
      )
        throw unavailable();
      const source = await loadBinding(
        client,
        tenantId,
        draft.legacy_connection_id,
        adapter,
        {},
      );
      if (
        source.reference !== draft.secret_reference ||
        !isDeepStrictEqual(source.configuration, draft.configuration)
      )
        throw unavailable();

      // Migration 0289 forbids replacing or retiring an ACTIVE revision.
      const promoted = await client.query(
        `UPDATE messaging_connection_revisions SET state='ACTIVE',activated_at=now()
          WHERE tenant_id=$1 AND connection_id=$2 AND id=$3 AND state='DRAFT'`,
        [tenantId, connectionId, revisionId],
      );
      if (promoted.rowCount !== 1) throw unavailable();
      const connection = (
        await client.query<Connection>(
          `UPDATE messaging_connections SET active_revision_id=$3,state='WORKING',version=version+1,updated_at=now()
          WHERE tenant_id=$1 AND id=$2 AND version=$4 AND active_revision_id IS NULL
          RETURNING id,state,version`,
          [tenantId, connectionId, revisionId, expectedVersion],
        )
      ).rows[0];
      if (!connection) throw unavailable();
      return receipt(client, request, connection, revisionId, "activated");
    });
  }
}
