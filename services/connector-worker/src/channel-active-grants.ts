import { createHash } from "node:crypto";
import { isDeepStrictEqual as equal } from "node:util";
import type { PoolClient } from "pg";
import { z } from "zod";
import {
  accessTokenLifetimeSeconds,
  resolvedSecret,
} from "../../../packages/connectors/src/tiktok/authorization.js";
import { binding as tikTokBinding } from "../../../packages/connectors/src/tiktok/reply.js";
import type { TikTokRuntimeEvidence } from "../../../packages/connectors/src/tiktok/runtime.js";
import { messagingSecretOwner } from "../../../packages/core/src/secret-reference.js";
import type { XInboundOptions } from "../../../packages/connectors/src/x/runtime.js";
import type { SecretResolver } from "./secrets.js";
import { messagingProviderDescriptor } from "../../../packages/core/src/messaging-providers.js";
import type { loadChannelOAuthApps } from "./channel-oauth-apps.js";
import {
  activeSubscription,
  xSubscriptionBinding,
} from "./channel-subscriptions.js";

// Also accepts the canonical dispatch callback client. Only use it inside send.
type Client = Readonly<{
  getTransactionStatus: PoolClient["getTransactionStatus"];
  query(text: string, values: unknown[]): Promise<{ rows: unknown[] }>;
}>;
type Apps = ReturnType<typeof loadChannelOAuthApps>;
const context = activeSubscription.shape.context;
const binding = context.omit({ routeId: true, routeVersion: true });
const target = z.union([context, binding]);
const revision = activeSubscription.omit({ context: true });
const primary = z.strictObject({ accessToken: resolvedSecret });
const locked = z.strictObject({
  ...context.shape,
  linkedId: z.string(),
  primaryReference: z.string(),
  configuration: revision,
  capabilities: z.unknown(),
  routeTokenHash: revision.shape.routeTokenHash,
  channelId: z.uuid(),
  adapterId: z.uuid(),
});

function check(value: unknown): asserts value {
  if (!value) throw new Error("Channel grant unavailable");
}

function transaction(client: Client, signal: AbortSignal) {
  check(
    signal instanceof AbortSignal &&
      !signal.aborted &&
      client.getTransactionStatus() === "T",
  );
}

async function readGrant(
  client: Client,
  apps: Apps,
  input: z.input<typeof target>,
  signal: AbortSignal,
) {
  const requested = target.parse(input);
  const {
    tenantId,
    connectionId,
    revisionId,
    connectionVersion,
    provider,
    channelType,
  } = requested;
  check(provider === "x" || provider === "tiktok");
  const descriptor = messagingProviderDescriptor({ provider });
  check(channelType === descriptor.channelType);
  async function one(sql: string, values: unknown[]) {
    transaction(client, signal);
    const { rows } = await client.query(sql, values);
    transaction(client, signal);
    check(rows.length === 1);
    return rows[0];
  }

  // Take the privacy fence before reading a fresh READ COMMITTED snapshot.
  const admission = await one(
    `SELECT pg_try_advisory_xact_lock_shared(
        hashtextextended('privacy:'||app.current_tenant_id()::text,0)) AS acquired
      WHERE app.current_tenant_id()=$1 AND current_setting('transaction_isolation')='read committed'
        AND app.lock_current_active_tenant_for_event_admission()`,
    [tenantId],
  );
  check(equal(admission, { acquired: true }));

  const row = locked.parse(
    await one(
      `WITH pinned AS MATERIALIZED (
       SELECT c.tenant_id AS "tenantId",c.id AS "connectionId",c.version::text AS "connectionVersion",
              c.provider_connection_id AS "linkedId",c.secret_reference AS "primaryReference",
              c.channel_type_id AS "channelId",c.provider_adapter_id AS "adapterId",
              r.id AS "revisionId",r.configuration,r.capability_snapshot AS capabilities,
              w.id AS "routeId",w.version::text AS "routeVersion",w.route_token_hash AS "routeTokenHash"
         FROM messaging_connections c
         JOIN messaging_connection_revisions r ON r.tenant_id=c.tenant_id AND r.connection_id=c.id
           AND r.id=c.active_revision_id AND r.state='ACTIVE' AND r.published_at IS NOT NULL
         JOIN messaging_webhook_routes w ON w.tenant_id=c.tenant_id AND w.connection_id=c.id
           AND w.revision_id=r.id AND w.connection_version=c.version AND w.state='ACTIVE'
           AND w.provider_key=$5 AND w.provider_path=$5 AND w.channel_key=$6
        WHERE c.tenant_id=$1 AND c.tenant_id=app.current_tenant_id() AND c.id=$2 AND r.id=$3
          AND c.version::text=$4 AND c.state='WORKING' AND c.legacy_connection_id IS NULL
          AND NOT EXISTS (SELECT FROM privacy_jobs j WHERE j.tenant_id=c.tenant_id
            AND j.job_type='DELETE' AND j.state IN ('QUEUED','RUNNING','FAILED_RETRYABLE'))
          AND NOT EXISTS (SELECT FROM privacy_job_targets p
            JOIN privacy_jobs j ON j.tenant_id=p.tenant_id AND j.id=p.job_id
              AND j.job_type IN ('DELETE','RETENTION_SWEEP')
            WHERE p.tenant_id=c.tenant_id AND p.state IN ('PENDING','EXTERNAL_COMPLETE','COMPLETE')
              AND (p.target_type,p.target_id) IN (('MESSAGING_CHANNEL_TYPE',c.channel_type_id::text),
                ('MESSAGING_PROVIDER_ADAPTER',c.provider_adapter_id::text),('MESSAGING_CONNECTION',c.id::text),
                ('MESSAGING_CONNECTION_REVISION',r.id::text),('MESSAGING_WEBHOOK_ROUTE',w.id::text)))
        FOR SHARE OF c,r,w
     )
     SELECT pinned.*,catalog.channel_key AS "channelType",catalog.provider_key AS provider
       FROM pinned CROSS JOIN LATERAL app.lock_automation_channel("channelId","adapterId") catalog`,
      [
        tenantId,
        connectionId,
        revisionId,
        connectionVersion,
        provider,
        channelType,
      ],
    ),
  );
  const {
    configuration,
    linkedId,
    primaryReference,
    capabilities,
    routeTokenHash,
    channelId,
    adapterId,
    ...current
  } = row;
  const { oauth, claimId } = configuration;
  check(
    equal(
      requested,
      "routeId" in requested ? current : binding.strip().parse(current),
    ),
  );
  check(
    oauth.provider === provider &&
      routeTokenHash === configuration.routeTokenHash,
  );
  check(
    linkedId === (oauth.provider === "x" ? oauth.accountId : oauth.businessId),
  );
  check(
    primaryReference ===
      `secret://${tenantId}/connections/${connectionId}/${provider}/${oauth.primaryId}`,
  );

  // Match the Control identity namespace. X account IDs are global, TikTok
  // open IDs are scoped to the approved app. Never accept a supplied digest.
  const identity =
    oauth.provider === "x"
      ? [provider, linkedId]
      : [provider, oauth.appId, linkedId];
  const digest = createHash("sha256")
    .update(JSON.stringify(identity))
    .digest("hex");

  // The worker can read catalog columns but cannot lock them directly. Read
  // their values only after lock_automation_channel has fenced both rows.
  const ownership = await one(
    `SELECT app.lock_confirmed_messaging_identity($1,$2,$3,$4,$5,$6) AS owned
       FROM messaging_channel_types t
       JOIN messaging_provider_adapters a ON a.tenant_id=t.tenant_id AND a.channel_type_id=t.id
      WHERE t.tenant_id=app.current_tenant_id() AND t.tenant_id=$1 AND t.id=$7 AND a.id=$8
        AND t.state='ACTIVE' AND t.channel_key=$9 AND t.default_capabilities='{}'::jsonb
        AND a.state='ACTIVE' AND a.provider_key=$4 AND a.configuration_schema='{}'::jsonb
        AND a.capability_snapshot=$10`,
    [
      tenantId,
      connectionId,
      String(oauth.registrationVersion),
      provider,
      digest,
      claimId,
      channelId,
      adapterId,
      channelType,
      descriptor.capabilities,
    ],
  );
  check(equal(ownership, { owned: true }));
  const expected = { context: current, ...configuration };
  const proof = apps.subscriptionProof(expected);
  check(proof.provider === provider && equal(proof.capabilities, capabilities));
  return { expected, proof, primaryReference };
}

/** Trusted server only. Reauthorize on each operation, including after waits.
 * This reads no secrets and confers no permission to send a message. */
export async function authorizeChannelGrant(
  client: Client,
  apps: Apps,
  input: z.input<typeof target>,
  signal: AbortSignal,
) {
  try {
    return await readGrant(client, apps, input, signal);
  } catch {
    throw new Error("Channel grant unavailable");
  }
}

/** The inbound target must include the exact route resolved by the server.
 * Keep this object within the transaction and discard it after the operation. */
export async function resolveChannelInbound(
  client: Client,
  apps: Apps,
  input: z.input<typeof context>,
  secrets: SecretResolver,
  signal: AbortSignal,
) {
  try {
    const pinned = context.parse(input);
    const grant = await readGrant(client, apps, pinned, signal);
    const { expected, proof, primaryReference } = grant;
    const { oauth } = expected;
    const key = () =>
      apps.subscriptionKey({
        expected,
        authorize: async () =>
          (await readGrant(client, apps, pinned, signal)).expected,
        secrets,
        signal,
      });
    if (oauth.provider === "x" && proof.provider === "x") {
      const expectedBinding = xSubscriptionBinding(pinned, oauth, proof);
      const options: XInboundOptions = {
        binding: structuredClone(expectedBinding),
        signal,
        async resolveEvidence(request, operation) {
          try {
            if (operation !== signal || !equal(request, expectedBinding))
              return null;
            const result = await key();
            transaction(client, signal);
            return result.provider === "x" &&
              equal(expectedBinding, result.evidence.binding)
              ? result.evidence
              : null;
          } catch {
            return null;
          }
        },
      };
      return { provider: "x", options } as const;
    }
    check(oauth.provider === "tiktok" && proof.provider === "tiktok");
    const binding = {
      ...tikTokBinding.required().parse({
        ...pinned,
        version: Number(pinned.connectionVersion),
        appId: oauth.appId,
        businessId: oauth.businessId,
      }),
      provider: oauth.provider,
    };
    const signed = await key();
    transaction(client, signal);
    check(signed.provider === "tiktok" && equal(signed.route.binding, binding));
    // TikTok also requires the delegated grant. Only read its exact, existing
    // primary slot after the signing check. No refresh or OAuth client secret.
    const owner = messagingSecretOwner({
      ...pinned,
      secretReference: primaryReference,
    });
    const { accessToken } = primary.parse(
      await secrets.resolve(primaryReference, owner, {
        bypassCache: true,
        signal,
      }),
    );
    check(
      accessToken !== signed.appSecret &&
        equal(grant, await readGrant(client, apps, pinned, signal)),
    );
    const { approval, region, route, appSecret } = signed;
    const verifiedAtMs = Date.now();
    check(
      verifiedAtMs < proof.expiresAtMs &&
        oauth.expiresAtMs - verifiedAtMs <= accessTokenLifetimeSeconds * 1000,
    );
    const evidence: TikTokRuntimeEvidence = {
      approval,
      region,
      route,
      grant: {
        binding,
        verifiedAtMs,
        expiresAtMs: proof.expiresAtMs,
        tokenExpiresAtMs: oauth.expiresAtMs,
        kind: "DELEGATED",
        active: true,
        value: {
          appSecret,
          accessToken,
          scope: oauth.scope,
          hasAdvancedAccess: oauth.hasAdvancedAccess,
        },
      },
    };
    return { provider: "tiktok", binding, evidence } as const;
  } catch {
    throw new Error("Channel grant unavailable");
  }
}
