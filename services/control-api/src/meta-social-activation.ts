import { isDeepStrictEqual } from "node:util";
import type { PoolClient } from "pg";
import { messagingProviderDescriptor } from "@wasalx/core/messaging-providers";
import { metaId } from "@wasalx/core/meta-signup";
import { appendAuditEvent } from "./audit.js";
import { isMetaCredentialSecretReference } from "./connection-secret-reference.js";
import type { reserveMessagingConnection } from "./messaging-provisioning.js";
import type { MetaSocialOAuthDependencies } from "./meta-social-oauth-callback.js";
import type { MetaSocialBinding } from "./meta-social-oauth.client.js";
import { protocol } from "./meta-social-oauth.config.js";

type Reservation = NonNullable<
  Awaited<ReturnType<MetaSocialOAuthDependencies["reserve"]>>
>;
type Receipt = Readonly<Awaited<ReturnType<typeof reserveMessagingConnection>>>;
type IssueRoute = (
  client: PoolClient,
  binding: Readonly<{
    tenantId: string;
    connectionId: string;
    revisionId: string;
    connectionVersion: string;
    provider: MetaSocialBinding["provider"];
    channelType: "INSTAGRAM" | "MESSENGER";
  }>,
) => Promise<boolean>;

function requireActivation(valid: unknown): asserts valid {
  if (!valid) throw new Error("META_SOCIAL_ACTIVATION");
}

function validId(value: unknown) {
  return metaId(value) && value[0] !== "0";
}

/**
 * SQL-only continuation of the locked, authorized setup claim. The caller
 * owns the transaction and must propagate failures through withTenant.
 * Issue the shared route on this same client and release its one-time
 * registration only once the setup (including adoption) has committed.
 */
export function createMetaSocialActivation(issueRoute: IssueRoute) {
  return async function activate(
    client: PoolClient,
    receipt: Receipt,
    binding: MetaSocialBinding,
    settings: Parameters<Reservation["activate"]>[1],
  ): Promise<boolean> {
    const { tenantId, connectionId, actorId, version, channelType } = receipt;
    const {
      provider,
      authMode,
      accountId,
      appId,
      pageId,
      secretReference,
      issuedAt,
      expiresAt,
    } = binding;
    const { graphVersion } = settings;
    const mode = protocol(binding);
    requireActivation(
      client.getTransactionStatus() === "T" &&
        receipt.state === "PROVISIONING" &&
        receipt.provider === provider &&
        Number.isSafeInteger(version) &&
        version > 1 &&
        Number.isSafeInteger(version + 1) &&
        (channelType === "INSTAGRAM" || channelType === "MESSENGER") &&
        mode &&
        isDeepStrictEqual(binding.scopes, mode.scopes.split(",")) &&
        validId(accountId) &&
        validId(appId) &&
        (authMode === "PAGE_OAUTH" ? validId(pageId) : pageId === undefined) &&
        (provider !== "messenger" || pageId === accountId) &&
        typeof graphVersion === "string" &&
        /^v[1-9]\d{0,2}\.\d{1,3}$/u.test(graphVersion) &&
        typeof secretReference === "string" &&
        secretReference.includes("/rotations/") &&
        isMetaCredentialSecretReference(
          secretReference,
          tenantId,
          connectionId,
        ) &&
        Number.isSafeInteger(issuedAt) &&
        issuedAt > 0 &&
        (expiresAt === null
          ? authMode === "PAGE_OAUTH"
          : Number.isSafeInteger(expiresAt) &&
            expiresAt > issuedAt &&
            expiresAt <= 253402300799),
    );
    const configuration = {
      tenantId,
      connectionId,
      graphVersion,
      authMode,
      accountId,
      ...(provider === "instagram" && pageId ? { pageId } : {}),
      secretRef: secretReference,
    };
    const descriptor = messagingProviderDescriptor({ provider });
    requireActivation(
      channelType === descriptor.channelType &&
        isDeepStrictEqual(settings, configuration),
    );

    // The original setup holds these locks. Fail closed even if the SQL
    // continuation was handed a stale receipt or a different tenant client.
    const {
      rows: [catalog],
    } = await client.query<{
      channel_version: string;
      adapter_version: string;
      request_id: string;
    }>(
      `SELECT t.version AS channel_version,a.version AS adapter_version,current_setting('app.request_id',true) AS request_id
         FROM messaging_connections c
         JOIN messaging_channel_types t ON t.tenant_id=c.tenant_id AND t.id=c.channel_type_id
         JOIN messaging_provider_adapters a ON a.tenant_id=c.tenant_id AND a.id=c.provider_adapter_id
          AND a.channel_type_id=t.id
        WHERE c.tenant_id=$1 AND c.id=$2 AND c.version=$3 AND c.state='PROVISIONING'
          AND c.provisioning_binding_sha256 IS NOT NULL AND c.legacy_connection_id IS NULL
          AND c.secret_reference IS NULL AND c.provider_connection_id IS NULL AND c.active_revision_id IS NULL
          AND t.state='ACTIVE' AND t.channel_key=$4 AND t.default_capabilities='{}'::jsonb
          AND a.state='ACTIVE' AND a.provider_key=$5 AND a.capability_snapshot=$6 AND a.configuration_schema='{}'::jsonb
          AND app.current_tenant_id()=$1 AND current_setting('app.actor_id',true)=$7
          AND length(btrim(current_setting('app.request_id',true))) BETWEEN 1 AND 255
          AND NOT EXISTS (SELECT FROM privacy_jobs j WHERE j.tenant_id=c.tenant_id
            AND j.job_type='DELETE' AND j.state IN ('QUEUED','RUNNING','FAILED_RETRYABLE'))
          AND app.lock_current_active_tenant_for_event_admission()
        FOR UPDATE OF c FOR SHARE OF t,a`,
      [
        tenantId,
        connectionId,
        version,
        channelType,
        provider,
        descriptor.capabilities,
        actorId,
      ],
    );
    requireActivation(catalog);

    // Select the published draft on the locked parent before activating it.
    const revision = await client.query<{ id: string }>(
      `INSERT INTO messaging_connection_revisions
         (tenant_id,connection_id,revision_no,configuration,capability_snapshot,created_by,published_at)
       VALUES ($1,$2,1,$3,$4,$5,now()) RETURNING id`,
      [tenantId, connectionId, configuration, descriptor.capabilities, actorId],
    );
    const revisionId = revision.rows[0].id;
    const published = await client.query<{ version: string }>(
      `UPDATE messaging_connections SET state='WORKING',active_revision_id=$4,provider_connection_id=$5,
              secret_reference=$6,provisioning_binding_sha256=NULL,version=version+1,updated_at=now()
        WHERE tenant_id=$1 AND id=$2 AND version=$3 AND state='PROVISIONING'
        RETURNING version::text`,
      [tenantId, connectionId, version, revisionId, accountId, secretReference],
    );
    const connectionVersion = published.rows[0]?.version;
    requireActivation(connectionVersion === String(version + 1));
    const active = await client.query(
      `UPDATE messaging_connection_revisions SET state='ACTIVE',activated_at=now()
        WHERE tenant_id=$1 AND connection_id=$2 AND id=$3 AND state='DRAFT' AND published_at IS NOT NULL`,
      [tenantId, connectionId, revisionId],
    );
    requireActivation(active.rowCount === 1);
    const grant = await client.query(
      `INSERT INTO meta_social_grants
         (tenant_id,id,connection_id,connection_version,channel_version,adapter_version,
          provider,auth_mode,app_id,account_id,page_id,graph_version,secret_reference,issued_at,expires_at)
       SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::bigint,$15::bigint
        WHERE $14::bigint <= extract(epoch FROM clock_timestamp())
          AND ($15::bigint IS NULL OR $15::bigint > extract(epoch FROM clock_timestamp()))`,
      [
        tenantId,
        revisionId,
        connectionId,
        connectionVersion,
        catalog.channel_version,
        catalog.adapter_version,
        provider,
        authMode,
        appId,
        accountId,
        pageId,
        graphVersion,
        secretReference,
        issuedAt,
        expiresAt,
      ],
    );
    requireActivation(grant.rowCount === 1);
    requireActivation(
      (await issueRoute(
        client,
        Object.freeze({
          tenantId,
          connectionId,
          revisionId,
          connectionVersion,
          channelType,
          provider,
        }),
      )) === true,
    );
    await appendAuditEvent(client, {
      tenantId,
      actorType: "USER",
      actorId,
      requestId: catalog.request_id,
      action: "messaging.connection.activated",
      targetType: "messaging_connection",
      targetId: connectionId,
      newValue: { provider, channelType, revisionId, connectionVersion },
    });
    return true;
  };
}
