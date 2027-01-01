import { ConflictException } from "@nestjs/common";
import {
  messagingProviderDescriptor,
  ReserveMessagingConnection,
} from "@wasalx/core/messaging-providers";
import { isUUID } from "class-validator";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { PoolClient } from "pg";
import { messagingCredentialReferences } from "./connection-secret-reference.js";
import type { DatabaseService } from "./database.service.js";
import {
  advance,
  credentials,
  lockStage,
  reserveCredentialStage,
  writeCredentialStage,
  type Writer,
} from "./messaging-credentials.js";
import { authorize, lockCatalog } from "./messaging-provisioning.js";
import { can, isTenantRole } from "./rbac.js";
import type { Principal } from "./types.js";

type Scope = Readonly<{
  tenantId: string;
  actorId: string;
  provider: string;
  connectionId: string;
  version: number;
  revisionId: string;
  registrationDigest: string;
}>;
type Grant = {
  provider: string;
  primaryId: string;
  refreshId?: string;
  registrationDigest: string;
};
type Pair = { accessToken: string; refreshToken: string };
type Options<OAuth extends Grant> = {
  db: Pick<DatabaseService, "withTenant">;
  writer: Writer;
  principal: Principal;
  requestId: string;
  /** SQL only. Publish the supplied grant and return the new revision ID. */
  publish(client: PoolClient, oauth: OAuth): Promise<string>;
};

const unavailable = () =>
  new ConflictException("Messaging credential replacement unavailable");
function check(ok: unknown): asserts ok {
  if (!ok) throw unavailable();
}

async function active(
  client: PoolClient,
  actor: Principal,
  requestId: string,
  scope: Scope,
  stageState: "BOUND" | "READY",
) {
  const {
    tenantId,
    connectionId,
    provider,
    version,
    revisionId,
    registrationDigest,
  } = scope;
  const membership = await authorize(client, actor, requestId);
  const privacy = await client.query(
    "SELECT 1 WHERE app.current_tenant_id()=$1 AND pg_try_advisory_xact_lock_shared(hashtextextended('privacy:'||$1::uuid::text,0))",
    [tenantId],
  );
  check(privacy.rowCount === 1);
  const descriptor = messagingProviderDescriptor({
    provider: ReserveMessagingConnection.shape.provider.parse(provider),
  });
  const catalog = await lockCatalog(client, tenantId, descriptor, false);
  const { rows } = await client.query<{
    id: string;
    oauth: Grant;
    secret_reference: string;
    provider_connection_id: string;
  }>(
    `SELECT s.id,r.configuration->'oauth' AS oauth,c.secret_reference,c.provider_connection_id
       FROM messaging_connections c
       JOIN messaging_connection_revisions r
         ON r.tenant_id=c.tenant_id AND r.connection_id=c.id AND r.id=c.active_revision_id
       JOIN messaging_credential_stages s
         ON s.tenant_id=c.tenant_id AND s.owner_id=c.id AND s.provider=$5
        AND s.state=$6 AND s.connection_version<c.version AND cardinality(s.fields)=2
        AND s.credential_ids[array_position(s.fields,'primary')]::text=r.configuration->'oauth'->>'primaryId'
        AND s.credential_ids[array_position(s.fields,'refresh')]::text=r.configuration->'oauth'->>'refreshId'
      WHERE c.tenant_id=$1 AND c.id=$2 AND c.version=$3 AND r.id=$4
        AND c.state='WORKING' AND c.legacy_connection_id IS NULL AND c.provider_connection_id IS NOT NULL
        AND c.channel_type_id=$7 AND c.provider_adapter_id=$8 AND r.capability_snapshot=$9
        AND r.state='ACTIVE' AND isfinite(r.published_at) AND r.published_at<=clock_timestamp()
        AND NOT EXISTS (SELECT FROM privacy_job_targets p WHERE p.tenant_id=c.tenant_id
          AND p.state IN ('PENDING','EXTERNAL_COMPLETE','COMPLETE') AND (p.target_type,p.target_id) IN (
            ('MESSAGING_CONNECTION',c.id::text),('MESSAGING_CONNECTION_REVISION',r.id::text),
            ('MESSAGING_CHANNEL_TYPE',c.channel_type_id::text),('MESSAGING_PROVIDER_ADAPTER',c.provider_adapter_id::text)))
      FOR UPDATE OF c,r,s`,
    [
      tenantId,
      connectionId,
      version,
      revisionId,
      provider,
      stageState,
      catalog.channel_id,
      catalog.adapter_id,
      descriptor.capabilities,
    ],
  );
  check(rows.length === 1);
  const { id, oauth, secret_reference, provider_connection_id } = rows[0];
  const { primaryId, refreshId } = oauth;
  check(
    oauth.provider === provider &&
      oauth.registrationDigest === registrationDigest &&
      refreshId &&
      new Set([revisionId, primaryId, refreshId]).size === 3 &&
      secret_reference ===
        messagingCredentialReferences({
          tenant_id: tenantId,
          connection_id: connectionId,
          provider,
          credential_ids: [primaryId],
        })[0],
  );
  const binding = createHash("sha256")
    .update(
      JSON.stringify([
        scope,
        membership,
        actor.role,
        catalog,
        id,
        primaryId,
        refreshId,
      ]),
    )
    .digest("hex");
  return {
    id,
    oauth,
    catalog,
    providerConnectionId: provider_connection_id,
    args: [tenantId, connectionId, version, provider, binding],
    excluded: [revisionId, primaryId, refreshId],
  };
}

/** Bind to a verified server principal. The provider owns claim, consent,
 * expiry and publication. No secret values enter the adoption receipt. */
export function bindMessagingCredentialSuccessor<OAuth extends Grant>({
  db,
  writer,
  principal,
  requestId,
  publish,
}: Options<OAuth>) {
  const actor = structuredClone(principal);
  return async function stage(input: Scope, pair: Pair) {
    const {
      tenantId,
      actorId,
      provider,
      connectionId,
      version,
      revisionId,
      registrationDigest,
    } = input;
    check(
      isUUID(tenantId) &&
        isUUID(actorId) &&
        tenantId === actor.tenantId &&
        actorId === actor.userId &&
        isTenantRole(actor.role) &&
        can(actor.role, "connection:write") &&
        isUUID(revisionId) &&
        revisionId === revisionId.toLowerCase() &&
        typeof registrationDigest === "string" &&
        /^[0-9a-f]{64}$/u.test(registrationDigest) &&
        version > 1 &&
        ReserveMessagingConnection.safeParse({
          provider,
          connectionId,
          expectedVersion: version,
        }).success,
    );
    const scope = {
      tenantId,
      actorId,
      provider,
      connectionId,
      version,
      revisionId,
      registrationDigest,
    };
    check(
      pair &&
        Object.getPrototypeOf(pair) === Object.prototype &&
        Reflect.ownKeys(pair).length === 2,
    );
    const accessToken: unknown = Object.getOwnPropertyDescriptor(
      pair,
      "accessToken",
    )?.value;
    const refreshToken: unknown = Object.getOwnPropertyDescriptor(
      pair,
      "refreshToken",
    )?.value;
    check(accessToken !== refreshToken);
    const values = credentials({
      primary: { accessToken },
      refresh: { value: refreshToken },
    });
    const current = (client: PoolClient) =>
      active(client, actor, requestId, scope, "BOUND");
    const stageId = await db.withTenant(tenantId, async (client) => {
      const { args } = await current(client);
      return reserveCredentialStage(client, args, values);
    });
    const { primary: primaryId, refresh: refreshId } = await db.withTenant(
      tenantId,
      async (client) => {
        const { args, excluded } = await current(client);
        return writeCredentialStage(
          client,
          args,
          stageId,
          values,
          writer,
          excluded,
        );
      },
    );

    return Object.freeze({
      primaryId,
      refreshId,
      async publish(client: PoolClient, oauth: OAuth) {
        check(
          client.getTransactionStatus() === "T" &&
            oauth.provider === provider &&
            oauth.registrationDigest === registrationDigest &&
            oauth.primaryId === primaryId &&
            oauth.refreshId === refreshId,
        );
        const context = await client.query(
          `SELECT 1 WHERE app.current_tenant_id()=$1
             AND current_setting('app.actor_id',true)=$2 AND current_setting('app.request_id',true)=$3`,
          [tenantId, actorId, requestId],
        );
        check(context.rowCount === 1);
        const previous = await current(client);
        const { ids } = await lockStage(
          client,
          [...previous.args, stageId],
          "READY",
        );
        check(ids.primary === primaryId && ids.refresh === refreshId);
        // A caller catching a rejected callback must not commit a partial
        // publication. The caller still owns the transaction and final checks.
        await client.query("SAVEPOINT messaging_credential_publish");
        try {
          const id = await publish(client, structuredClone(oauth));
          check(
            client.getTransactionStatus() === "T" &&
              isUUID(id) &&
              id === id.toLowerCase() &&
              !previous.excluded.includes(id),
          );
          const next = await active(
            client,
            actor,
            requestId,
            { ...scope, revisionId: id, version: version + 1 },
            "READY",
          );
          check(
            next.id === stageId &&
              isDeepStrictEqual(next.oauth, oauth) &&
              next.providerConnectionId === previous.providerConnectionId &&
              isDeepStrictEqual(next.catalog, previous.catalog),
          );
          await advance(client, stageId, "BOUND");
          const retired = await client.query(
            "SELECT 1 FROM messaging_credential_stages WHERE tenant_id=$1 AND id=$2 AND owner_id IS NULL",
            [tenantId, previous.id],
          );
          check(retired.rowCount === 1);
          await client.query("RELEASE SAVEPOINT messaging_credential_publish");
          return id;
        } catch {
          await client.query(
            "ROLLBACK TO SAVEPOINT messaging_credential_publish",
          );
          throw unavailable();
        }
      },
    });
  };
}
