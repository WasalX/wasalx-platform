import { ConflictException } from "@nestjs/common";
import {
  ChannelRefresh,
  providerCapabilities,
  xApprovedCapabilities,
} from "@wasalx/core/messaging-providers";
import { isUUID } from "class-validator";
import { isDeepStrictEqual as equal } from "node:util";
import type { PoolClient } from "pg";
import { appendAudit } from "./audit.js";
import type { DatabaseService } from "./database.service.js";
import {
  confirmMessagingProviderIdentity,
  type VerifiedMessagingIdentity,
} from "./messaging-provider-identity.js";
import type { Principal } from "./types.js";

type Identity = Extract<
  VerifiedMessagingIdentity,
  { provider: "x" | "tiktok" }
>;
type Scope = Identity["registration"];
type OAuth = ReturnType<typeof ChannelRefresh.oauth.parse>;
type Refs = Readonly<Record<string, string>>;
type Publication = Readonly<{
  scope: Scope;
  refs: Refs;
  identity: Identity;
  // The callback shares optional slots. TikTok must have both at validation.
  oauth:
    | (Omit<Extract<OAuth, { provider: "tiktok" }>, "refreshId"> & {
        refreshId?: string;
      })
    | (Omit<Extract<OAuth, { provider: "x" }>, "scopes"> & {
        scopes: string[];
      });
}>;
type Reservation = Pick<Scope, "provider" | "connectionId"> & {
  expectedVersion: number;
};
type Database = Pick<DatabaseService, "withTenant">;
type Adopt = (
  db: Database,
  actor: Principal,
  requestId: string,
  reservation: Reservation,
  stageId: string,
  activate: (client: PoolClient, refs: Refs) => Promise<void>,
) => Promise<void>;
type Ownership = { claimId: string; routeTokenHash: string };
type Proof = {
  subscriptionDigest: string;
  appId: string;
  expiresAtMs: number;
  capabilities: unknown;
} & (
  | {
      provider: "x";
      signingKind: "oauth2";
      subscription: Parameters<typeof xApprovedCapabilities>[0]["subscription"];
    }
  | { provider: "tiktok"; level: "APP"; eventType: "DIRECT_MESSAGE" }
);
type Binding = Pick<
  Scope,
  "tenantId" | "connectionId" | "provider" | "channelType"
> & {
  revisionId: string;
  connectionVersion: string;
};
export type ChannelPublicationOptions = Ownership & {
  principal: Principal;
  requestId: string;
  adoptMessagingCredentials: Adopt;
  /** Fresh protected server projection. Requires independently verified installation. */
  subscriptionProof(input: Ownership & { scope: Scope; oauth: OAuth }): Proof;
  /** SQL only. Bind the already verified token digest, never issue a new token. */
  bindRoute(
    client: PoolClient,
    binding: Binding,
    routeTokenHash: string,
  ): Promise<boolean>;
  inspectMessagingWebhookRoute(
    client: PoolClient,
    binding: Binding,
  ): Promise<{
    routeTokenHash: string;
    context: Omit<Binding, "provider" | "channelType"> & {
      provider: string;
      channelType: string;
      routeId: string;
      routeVersion: string;
    };
  } | null>;
};

function check(value: unknown): asserts value {
  if (!value) throw new ConflictException("Channel publication unavailable");
}

function digest(value: unknown) {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
}

function verify(
  { scope, refs, identity, oauth: input }: Publication,
  { claimId, routeTokenHash, subscriptionProof }: ChannelPublicationOptions,
) {
  const parsed = ChannelRefresh.oauth.safeParse(input);
  check(parsed.success);
  const oauth = parsed.data;
  const { revisionId, ...stage } = scope;
  const { provider, version, tenantId, connectionId } = stage;
  const linkedId = oauth.provider === "x" ? oauth.accountId : oauth.businessId;
  const prefix = `secret://${tenantId}/connections/${connectionId}/${provider}/`;
  check(
    equal(input, oauth) &&
      stage.state === "PROVISIONING" &&
      stage.channelType === provider.toUpperCase() &&
      Number.isSafeInteger(version + 1) &&
      oauth.provider === provider &&
      oauth.registrationVersion === version &&
      oauth.registrationDigest === revisionId &&
      identity.provider === provider &&
      equal(identity.registration, scope) &&
      linkedId ===
        (identity.provider === "x"
          ? identity.accountId
          : identity.businessId) &&
      equal(refs, {
        primary: prefix + oauth.primaryId,
        ...(oauth.refreshId ? { refresh: prefix + oauth.refreshId } : {}),
      }) &&
      isUUID(claimId, "4") &&
      digest(routeTokenHash),
  );
  function current() {
    const app = identity.apps.attemptRegistration(stage);
    const consent = identity.apps.accountProof(scope, linkedId);
    check(
      app.provider === provider &&
        app.revisionId === revisionId &&
        consent.approvalId === oauth.approvalId &&
        consent.registrationVersion === version &&
        Number.isSafeInteger(consent.expiresAtMs) &&
        (oauth.provider === "x" ||
          (app.provider === "tiktok" && app.appId === oauth.appId)),
    );
    const proof = subscriptionProof({ scope, oauth, claimId, routeTokenHash });
    check(
      proof.provider === provider &&
        digest(proof.subscriptionDigest) &&
        Number.isSafeInteger(proof.expiresAtMs) &&
        proof.expiresAtMs <=
          Math.min(
            consent.expiresAtMs,
            oauth.expiresAtMs,
            oauth.provider === "tiktok"
              ? oauth.refreshTokenExpiresAtMs
              : Infinity,
          ) &&
        Date.now() < proof.expiresAtMs,
    );
    return { app, consent, proof };
  }
  const initial = structuredClone(current());
  const { proof } = initial;
  if (oauth.provider === "x") {
    check(
      proof.provider === "x" &&
        proof.signingKind === "oauth2" &&
        oauth.mode === "confidential" &&
        /^[1-9][0-9]{0,18}$/u.test(proof.appId) &&
        proof.subscription.model === "XAA" &&
        equal(
          proof.capabilities,
          xApprovedCapabilities({
            subscription: proof.subscription,
            scopes: oauth.scopes,
            meteredApproved: true,
            subscriptionVerified: true,
          }),
        ),
    );
  } else {
    check(
      proof.provider === "tiktok" &&
        proof.appId === oauth.appId &&
        proof.level === "APP" &&
        proof.eventType === "DIRECT_MESSAGE" &&
        equal(proof.capabilities, providerCapabilities.tiktok),
    );
  }
  return {
    linkedId,
    configuration: {
      oauth,
      claimId,
      routeTokenHash,
      subscriptionDigest: proof.subscriptionDigest,
    },
    capabilities: proof.capabilities,
    recheck: () => check(equal(initial, current())),
  };
}

async function publishInitial(
  client: PoolClient,
  publication: Publication,
  options: ChannelPublicationOptions,
) {
  const { scope, identity, refs } = publication;
  const { tenantId, connectionId, actorId, channelType, provider, version } =
    scope;
  const { principal, requestId, claimId, routeTokenHash } = options;
  const fence = await client.query(
    `SELECT 1 WHERE app.current_tenant_id()=$1
       AND current_setting('app.actor_id',true)=$2 AND current_setting('app.request_id',true)=$3
       AND app.lock_current_active_tenant_for_event_admission()
       AND pg_try_advisory_xact_lock_shared(hashtextextended($4,0))`,
    [tenantId, actorId, requestId, `privacy:${tenantId}`],
  );
  check(fence.rowCount === 1);
  // Adoption already holds the exact membership, catalog and parent locks.
  // Take a fresh snapshot after the privacy fence and before confirming ownership.
  const clean = await client.query(
    `SELECT 1 FROM messaging_connections c
      WHERE c.tenant_id=$1 AND c.id=$2 AND c.version=$3 AND c.state='PROVISIONING'
        AND c.provisioning_binding_sha256 IS NOT NULL AND c.legacy_connection_id IS NULL
        AND c.secret_reference IS NULL AND c.provider_connection_id IS NULL AND c.active_revision_id IS NULL
        AND NOT EXISTS (SELECT FROM privacy_jobs j WHERE j.tenant_id=c.tenant_id
          AND j.job_type='DELETE' AND j.state IN ('QUEUED','RUNNING','FAILED_RETRYABLE'))
        AND NOT EXISTS (SELECT FROM privacy_job_targets p WHERE p.tenant_id=c.tenant_id
          AND p.state IN ('PENDING','EXTERNAL_COMPLETE','COMPLETE') AND (p.target_type,p.target_id) IN (
            ('MESSAGING_CONNECTION',c.id::text),('MESSAGING_CHANNEL_TYPE',c.channel_type_id::text),
            ('MESSAGING_PROVIDER_ADAPTER',c.provider_adapter_id::text)))
      FOR UPDATE`,
    [tenantId, connectionId, version],
  );
  check(clean.rowCount === 1);
  const { configuration, capabilities, linkedId, recheck } = verify(
    publication,
    options,
  );
  // Confirmation refuses absent, stale or unrelated claims. Never reserve here.
  const receipt = await confirmMessagingProviderIdentity(
    client,
    {
      tenantId,
      connectionId,
      connectionVersion: String(version),
      revisionId: null,
    },
    identity,
    { action: "BIND" },
    claimId,
  );
  check(receipt.status === "CONFIRMED" && receipt.claimId === claimId);
  recheck();
  const draft = await client.query<{ id: string }>(
    `INSERT INTO messaging_connection_revisions
       (tenant_id,connection_id,revision_no,configuration,capability_snapshot,created_by,published_at)
     VALUES ($1,$2,1,$3,$4,$5,clock_timestamp()) RETURNING id`,
    [tenantId, connectionId, configuration, capabilities, actorId],
  );
  const revisionId = draft.rows[0]?.id;
  check(
    isUUID(revisionId, "4") &&
      revisionId !== configuration.oauth.primaryId &&
      revisionId !== configuration.oauth.refreshId,
  );
  const parent = await client.query<{ version: string }>(
    `UPDATE messaging_connections SET state='WORKING',active_revision_id=$4,provider_connection_id=$5,
            secret_reference=$6,provisioning_binding_sha256=NULL,version=version+1,updated_at=now()
      WHERE tenant_id=$1 AND id=$2 AND version=$3 AND state='PROVISIONING'
      RETURNING version::text`,
    [tenantId, connectionId, version, revisionId, linkedId, refs.primary],
  );
  const connectionVersion = String(version + 1);
  check(parent.rows[0]?.version === connectionVersion);
  const active = await client.query(
    `UPDATE messaging_connection_revisions SET state='ACTIVE',activated_at=clock_timestamp()
      WHERE tenant_id=$1 AND connection_id=$2 AND id=$3 AND state='DRAFT' AND published_at IS NOT NULL
        AND configuration=$4 AND capability_snapshot=$5`,
    [tenantId, connectionId, revisionId, configuration, capabilities],
  );
  check(active.rowCount === 1);
  const binding = Object.freeze({
    tenantId,
    connectionId,
    revisionId,
    connectionVersion,
    channelType,
    provider,
  });
  check((await options.bindRoute(client, binding, routeTokenHash)) === true);
  const route = await options.inspectMessagingWebhookRoute(client, binding);
  check(
    route &&
      route.routeTokenHash === routeTokenHash &&
      isUUID(route.context.routeId, "4") &&
      equal(route.context, {
        ...binding,
        routeId: route.context.routeId,
        routeVersion: "1",
      }),
  );
  await appendAudit(client, principal, {
    action: "messaging.connection.activated",
    targetType: "messaging_connection",
    targetId: connectionId,
    requestId,
    newValue: { provider, channelType, revisionId, connectionVersion },
  });
  recheck();
  return recheck;
}

/** Bind once per callback. Supply both returned functions together. Only the
 * shared credential adopter may open this continuation, on its own transaction. */
export function bindChannelOAuthPublication(input: ChannelPublicationOptions) {
  const principal = structuredClone(input.principal);
  const options = { ...input, principal };
  let used = false;
  let locked:
    { client: PoolClient; refs: Refs; reservation: Reservation } | undefined;
  let recheck: (() => void) | undefined;
  const adoptMessagingCredentials: Adopt = async (
    db,
    actor,
    request,
    reservation,
    stage,
    activate,
  ) => {
    check(
      !used &&
        equal(principal, actor) &&
        options.requestId === request &&
        request.trim().length > 0 &&
        request.length <= 255,
    );
    used = true;
    let transaction: PoolClient | undefined;
    const adoption: Database = {
      withTenant(tenant, work) {
        check(tenant === principal.tenantId);
        return db.withTenant(tenant, async (client) => {
          check(!transaction);
          transaction = client;
          const result = await work(client);
          // Include the adopter's active-row verification and READY -> BOUND wait.
          check(recheck && client.getTransactionStatus() === "T");
          recheck();
          return result;
        });
      },
    };
    await options.adoptMessagingCredentials(
      adoption,
      actor,
      request,
      reservation,
      stage,
      async (client, refs) => {
        check(
          transaction === client &&
            !locked &&
            !recheck &&
            Object.isFrozen(refs),
        );
        locked = { client, refs, reservation };
        try {
          await activate(client, refs);
          check(recheck);
        } finally {
          locked = undefined;
        }
      },
    );
    check(recheck);
  };
  async function publish(
    client: PoolClient,
    publication: Publication,
  ): Promise<void> {
    const current = locked;
    locked = undefined;
    const { scope, refs } = publication;
    check(
      current &&
        current.client === client &&
        client.getTransactionStatus() === "T" &&
        current.refs === refs &&
        scope.actorId === principal.userId &&
        scope.tenantId === principal.tenantId &&
        equal(current.reservation, {
          provider: scope.provider,
          connectionId: scope.connectionId,
          expectedVersion: scope.version,
        }),
    );
    recheck = await publishInitial(client, publication, options);
  }
  return { adoptMessagingCredentials, publish };
}
