import { isDeepStrictEqual } from "node:util";
import type { PoolClient } from "pg";
import { z } from "zod";
import { messagingProviderDescriptor } from "../../../packages/core/src/messaging-providers.js";
import { metaId } from "../../../packages/core/src/meta-signup.js";
import { isOwnedSecretReference } from "../../../packages/core/src/secret-reference.js";

const revision = z.strictObject({
  tenantId: z.uuid().lowercase(),
  connectionId: z.uuid().lowercase(),
  revisionId: z.uuid().lowercase(),
  connectionVersion: z.string().regex(/^[1-9]\d{0,18}$/u),
});
type Key = Readonly<z.infer<typeof revision>>;
const id = z.string().refine((value) => metaId(value) && value[0] !== "0");
const grantRow = z.strictObject({
  provider: z.enum(["instagram", "messenger"]),
  authMode: z.enum(["INSTAGRAM_LOGIN", "PAGE_OAUTH"]),
  accountId: id,
  appId: id,
  pageId: id.nullable(),
  graphVersion: z.string().regex(/^v[1-9]\d{0,2}\.\d{1,3}$/u),
  secretReference: z.string().includes("/rotations/"),
  expiresAt: z.int().positive().max(253402300799).nullable(),
  configuration: z.unknown(),
  capabilities: z.unknown(),
  channel: z.string(),
});

/** Bound to the existing worker transaction. Never change tenant from a route
 * key. Dispatch must still reauthorize under its own current ownership lock. */
export function createMetaSocialGrantLoader(
  client: Readonly<{
    getTransactionStatus: PoolClient["getTransactionStatus"];
    query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }>;
  }>,
) {
  return async function loadActive(input: Key, signal: AbortSignal) {
    const key = revision.safeParse(input).data;
    if (
      !key ||
      !(signal instanceof AbortSignal) ||
      signal.aborted ||
      client.getTransactionStatus() !== "T"
    )
      return null;
    const { tenantId, connectionId, revisionId, connectionVersion } = key;
    const { rows } = await client.query(
      `SELECT g.provider,g.auth_mode AS "authMode",g.app_id AS "appId",g.account_id AS "accountId",
              g.page_id AS "pageId",g.graph_version AS "graphVersion",g.secret_reference AS "secretReference",
              g.expires_at::double precision AS "expiresAt",
              r.configuration,r.capability_snapshot AS capabilities,t.channel_key AS channel
         FROM meta_social_grants g
         JOIN messaging_connections c ON c.tenant_id=g.tenant_id AND c.id=g.connection_id
          AND c.version=g.connection_version AND c.active_revision_id=g.id AND c.state='WORKING'
          AND c.legacy_connection_id IS NULL AND c.provider_connection_id=g.account_id
          AND c.secret_reference=g.secret_reference
         JOIN messaging_connection_revisions r ON r.tenant_id=g.tenant_id AND r.connection_id=c.id
          AND r.id=g.id AND r.state='ACTIVE' AND r.published_at IS NOT NULL
         JOIN messaging_channel_types t ON t.tenant_id=c.tenant_id AND t.id=c.channel_type_id
          AND t.state='ACTIVE' AND t.version=g.channel_version AND t.default_capabilities='{}'::jsonb
         JOIN messaging_provider_adapters a ON a.tenant_id=c.tenant_id AND a.id=c.provider_adapter_id
          AND a.channel_type_id=t.id AND a.provider_key=g.provider AND a.state='ACTIVE'
          AND a.version=g.adapter_version AND a.capability_snapshot=r.capability_snapshot
          AND a.configuration_schema='{}'::jsonb
        WHERE g.tenant_id=$1 AND g.connection_id=$2 AND g.id=$3 AND g.connection_version::text=$4
          AND g.tenant_id=app.current_tenant_id() AND app.lock_current_active_tenant_for_event_admission()
          AND current_setting('transaction_isolation')='read committed'
          AND g.issued_at<=extract(epoch FROM clock_timestamp())
          AND (g.expires_at>extract(epoch FROM clock_timestamp()) OR
               (g.expires_at IS NULL AND g.auth_mode='PAGE_OAUTH'))
          AND NOT EXISTS (SELECT FROM privacy_jobs j WHERE j.tenant_id=g.tenant_id
            AND j.job_type='DELETE' AND j.state IN ('QUEUED','RUNNING','FAILED_RETRYABLE'))
          AND NOT EXISTS (SELECT FROM privacy_job_targets p WHERE p.tenant_id=g.tenant_id
            AND (p.target_type,p.target_id) IN (('MESSAGING_CHANNEL_TYPE',t.id::text),
              ('MESSAGING_PROVIDER_ADAPTER',a.id::text),('MESSAGING_CONNECTION',c.id::text),
              ('MESSAGING_CONNECTION_REVISION',r.id::text))
            AND p.state IN ('PENDING','EXTERNAL_COMPLETE','COMPLETE'))
        FOR SHARE OF c,r`,
      [tenantId, connectionId, revisionId, connectionVersion],
    );
    if (signal.aborted || rows.length !== 1) return null;
    const row = grantRow.safeParse(rows[0]).data;
    if (!row) return null;
    const { configuration, capabilities, channel, pageId, ...proof } = row;
    const { provider, accountId, authMode, graphVersion, secretReference } =
      proof;
    const descriptor = messagingProviderDescriptor({ provider });
    const expected = {
      tenantId,
      connectionId,
      accountId,
      authMode,
      graphVersion,
      secretRef: secretReference,
      ...(provider === "instagram" && pageId ? { pageId } : {}),
    };
    if (
      descriptor.channelType !== channel ||
      !isDeepStrictEqual(descriptor.capabilities, capabilities) ||
      !isDeepStrictEqual(expected, configuration) ||
      (provider === "messenger" && pageId !== accountId) ||
      (authMode === "INSTAGRAM_LOGIN"
        ? provider !== "instagram" ||
          pageId !== null ||
          proof.expiresAt === null
        : pageId === null) ||
      !isOwnedSecretReference(secretReference, {
        kind: "meta-connection",
        tenantId,
        connectionId,
      })
    )
      return null;
    return Object.freeze({
      ...key,
      state: "ACTIVE" as const,
      ...proof,
      ...(pageId ? { pageId } : {}),
    });
  };
}
