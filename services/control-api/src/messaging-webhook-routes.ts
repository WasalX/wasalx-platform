import { ConflictException } from "@nestjs/common";
import { isUUID } from "class-validator";
import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Pool, PoolClient } from "pg";
import type { DatabaseService } from "./database.service.js";
import { messagingAccountDigest } from "./messaging-provider-identity.js";
import { withProvisioningBinding } from "./messaging-provisioning.js";
import type { Principal } from "./types.js";
import { sha256Hex } from "./webhook-security.js";

import {
  ZammadHandoffDestinationSchema,
  type MessagingWebhookBinding,
  type MessagingWebhookContext,
} from "@wasalx/core/messaging-contract";
export type { MessagingWebhookBinding, MessagingWebhookContext };

type OwnedRoute = { context: MessagingWebhookContext; routeTokenHash: string };
const unavailable = () =>
  new ConflictException("Messaging webhook binding is not current");

function isDigest(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
}

export async function resolveActiveMessagingWebhookRoute(
  db: Pool | PoolClient,
  provider: string,
  routeTokenHash: string,
): Promise<MessagingWebhookContext | null> {
  if (
    typeof provider !== "string" ||
    !/^[a-z][a-z0-9_-]{0,63}$/u.test(provider) ||
    !isDigest(routeTokenHash)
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

function bindingValues(b: MessagingWebhookBinding) {
  return [
    b.tenantId,
    b.connectionId,
    b.revisionId,
    b.connectionVersion,
    b.provider,
    b.channelType,
  ];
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
    bindingValues(binding),
  );
  return result.rowCount === 1;
}

// A version change must revoke the prior binding before issuing a new one.
async function currentRoute(
  client: PoolClient,
  binding: MessagingWebhookBinding,
) {
  const { rows } = await client.query<{ id: string; route_token_hash: string }>(
    `SELECT id,route_token_hash FROM messaging_webhook_routes
      WHERE tenant_id=$1 AND connection_id=$2 AND state<>'REVOKED'
      LIMIT 2 FOR UPDATE`,
    [binding.tenantId, binding.connectionId],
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
    !isDeepStrictEqual(bindingValues(context), bindingValues(binding)) ||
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
function registration<T extends object>(result: T, routeToken: string) {
  return Object.defineProperty(result, "routeToken", {
    value: routeToken,
  }) as T & { readonly routeToken: string };
}

async function generateRegistration() {
  const routeToken = randomBytes(32).toString("base64url");
  const routeTokenHash = await sha256Hex(routeToken);
  return Object.freeze(
    Object.defineProperty(registration({}, routeToken), "routeTokenHash", {
      value: routeTokenHash,
    }),
  ) as Readonly<{ routeToken: string; routeTokenHash: string }>;
}

async function insertRoute(
  client: PoolClient,
  binding: MessagingWebhookBinding,
  digest: string,
) {
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO messaging_webhook_routes
       (tenant_id,connection_id,revision_id,connection_version,provider_key,channel_key,provider_path,route_token_hash)
     VALUES ($1,$2,$3,$4,$5,$6,$5,$7) RETURNING id`,
    [...bindingValues(binding), digest],
  );
  const routeId = rows[0]?.id;
  if (!isUUID(routeId, "4")) throw unavailable();
  const issued = await resolveOwned(client, binding, routeId, digest);
  if (issued?.context.routeVersion !== "1") throw unavailable();
  return issued.context;
}

type Reservation = {
  provider: "x" | "tiktok";
  connectionId: string;
  expectedVersion: number;
};
type Refs = Readonly<Record<string, string>>;
type Database = Pick<DatabaseService, "withTenant">;
type Adopt = (
  db: Database,
  actor: Principal,
  requestId: string,
  reservation: Reservation,
  stageId: string,
  activate: (client: PoolClient, refs: Refs) => Promise<void>,
) => Promise<void>;

async function transitionPreissue(
  client: PoolClient,
  tenantId: string,
  { connectionId, provider, expectedVersion }: Reservation,
  claimId: string,
  digest: string,
  consume: boolean,
) {
  const result = await client.query<{ matched: boolean }>(
    "SELECT app.transition_preissued_messaging_route($1,$2,$3,$4,$5,$6,$7) AS matched",
    [
      tenantId,
      connectionId,
      String(expectedVersion),
      provider,
      claimId,
      digest,
      consume,
    ],
  );
  return result.rows[0]?.matched === true;
}

/** Supply only to the trusted subscription provisioner after reserving the
 * installation. Return the one-time token only after the digest commits. */
export async function preissueMessagingWebhookRoute(
  db: Database,
  actor: Principal,
  requestId: string,
  reservation: Reservation,
  claimId: string,
) {
  const { connectionId, provider, expectedVersion } = reservation;
  if (
    (provider !== "x" && provider !== "tiktok") ||
    !isUUID(claimId, "4") ||
    !isUUID(connectionId, "4") ||
    !Number.isSafeInteger(expectedVersion) ||
    expectedVersion < 2
  )
    throw unavailable();
  const current = { provider, connectionId, expectedVersion };
  return withProvisioningBinding(
    db,
    actor,
    requestId,
    { ...current, expectedVersion: expectedVersion - 1 },
    true,
    async (client) => {
      if (client.getTransactionStatus() !== "T") throw unavailable();
      const receipt = await generateRegistration();
      if (
        !(await transitionPreissue(
          client,
          actor.tenantId,
          current,
          claimId,
          receipt.routeTokenHash,
          false,
        ))
      )
        throw unavailable();
      return receipt;
    },
  );
}

type Adoption = {
  reservation: Reservation;
  actorId: string;
  tenantId: string;
  requestId: string;
  transactionId: string;
  refs: Refs;
  bound: boolean;
};
const adoptions = new WeakMap<PoolClient, Adoption>();

/** Wrap the real credential adopter once at server composition. Only its
 * locked READY callback can authorize binding. Pool clients are reusable, so
 * compare the PostgreSQL transaction as well as the callback lifetime. */
export function withMessagingWebhookAdoption(adopt: Adopt): Adopt {
  return (db, actor, requestId, reservation, stageId, activate) => {
    const { userId: actorId, tenantId } = actor;
    const current = { ...reservation };
    return adopt(
      db,
      actor,
      requestId,
      reservation,
      stageId,
      async (client, refs) => {
        if (
          adoptions.has(client) ||
          client.getTransactionStatus() !== "T" ||
          !Object.isFrozen(refs) ||
          !refs.primary
        )
          throw unavailable();
        const { rows } = await client.query<{ id: string }>(
          `SELECT pg_current_xact_id()::text AS id FROM messaging_connections
          WHERE tenant_id=app.current_tenant_id() AND tenant_id=$1 AND id=$2
            AND version=$3 AND state='PROVISIONING' AND active_revision_id IS NULL
            AND current_setting('app.actor_id',true)=$4 AND current_setting('app.request_id',true)=$5
          FOR UPDATE`,
          [
            tenantId,
            current.connectionId,
            current.expectedVersion,
            actorId,
            requestId,
          ],
        );
        if (!rows[0]?.id) throw unavailable();
        const adoption = {
          bound: false,
          reservation: current,
          actorId,
          tenantId,
          requestId,
          transactionId: rows[0].id,
          refs,
        };
        adoptions.set(client, adoption);
        try {
          await activate(client, refs);
          if (!adoption.bound) throw unavailable();
        } finally {
          adoptions.delete(client);
        }
      },
    );
  };
}

/** The publisher verifies the protected subscription before and after this
 * SQL-only operation. A false result must abort the publisher's transaction. */
export async function bindRoute(
  client: PoolClient,
  binding: MessagingWebhookBinding,
  routeTokenHash: string,
): Promise<boolean> {
  const adoption = adoptions.get(client);
  if (!adoption || adoption.bound || !isDigest(routeTokenHash)) return false;
  binding = { ...binding };
  const { reservation, actorId, tenantId, requestId, transactionId, refs } =
    adoption;
  const { provider, connectionId, expectedVersion } = reservation;
  if (
    (provider !== "x" && provider !== "tiktok") ||
    !Number.isSafeInteger(expectedVersion + 1) ||
    expectedVersion < 2 ||
    binding.tenantId !== tenantId ||
    binding.connectionId !== connectionId ||
    binding.provider !== provider ||
    binding.channelType !== provider.toUpperCase() ||
    binding.connectionVersion !== String(expectedVersion + 1) ||
    !isUUID(binding.revisionId, "4") ||
    !(await lockBinding(client, binding)) ||
    (await currentRoute(client, binding))
  )
    return false;
  const { rows } = await client.query<{
    configuration: Record<string, unknown>;
    linkedId: string;
  }>(
    `SELECT r.configuration,c.provider_connection_id AS "linkedId"
       FROM messaging_connections c
       JOIN messaging_connection_revisions r ON r.tenant_id=c.tenant_id AND r.connection_id=c.id
        AND r.id=c.active_revision_id
      WHERE c.tenant_id=$1 AND c.id=$2 AND r.id=$3 AND c.version::text=$4
        AND c.secret_reference=$5 AND c.provisioning_binding_sha256 IS NULL AND c.legacy_connection_id IS NULL
        AND r.revision_no=1 AND r.published_at IS NOT NULL AND r.state='ACTIVE'
        AND r.created_by::text=$6 AND current_setting('app.actor_id',true)=$6
        AND current_setting('app.request_id',true)=$7 AND pg_current_xact_id_if_assigned()::text=$8
        AND r.configuration->>'routeTokenHash'=$9`,
    [
      tenantId,
      connectionId,
      binding.revisionId,
      binding.connectionVersion,
      refs.primary,
      actorId,
      requestId,
      transactionId,
      routeTokenHash,
    ],
  );
  const row = rows[0];
  if (!row) return false;
  // Handoff belongs only to the published revision, outside the OAuth grant
  // and subscription evidence. Preserve strict checks on all other fields.
  const { zammadHandoff, ...publication } = row.configuration;
  const { oauth, claimId, subscriptionDigest } = publication;
  if (
    (zammadHandoff !== undefined &&
      !ZammadHandoffDestinationSchema.safeParse(zammadHandoff).success) ||
    !oauth ||
    typeof oauth !== "object" ||
    Array.isArray(oauth) ||
    Object.hasOwn(oauth, "zammadHandoff") ||
    typeof claimId !== "string" ||
    !isUUID(claimId, "4") ||
    !isDigest(subscriptionDigest) ||
    !isDeepStrictEqual(publication, {
      oauth,
      claimId,
      subscriptionDigest,
      routeTokenHash,
    })
  )
    return false;
  const grant = oauth as Record<string, unknown>;
  const linkedId = provider === "x" ? grant.accountId : grant.businessId;
  const prefix = `secret://${tenantId}/connections/${connectionId}/${provider}/`;
  if (
    grant.provider !== provider ||
    grant.registrationVersion !== expectedVersion ||
    !isDigest(grant.registrationDigest) ||
    typeof grant.approvalId !== "string" ||
    !isUUID(grant.approvalId) ||
    typeof linkedId !== "string" ||
    !linkedId ||
    linkedId !== row.linkedId ||
    typeof grant.primaryId !== "string" ||
    !isUUID(grant.primaryId, "4") ||
    !isDeepStrictEqual(refs, {
      primary: prefix + grant.primaryId,
      ...(typeof grant.refreshId === "string" && {
        refresh: prefix + grant.refreshId,
      }),
    }) ||
    (grant.refreshId === undefined
      ? provider === "tiktok"
      : typeof grant.refreshId !== "string" ||
        !isUUID(grant.refreshId, "4") ||
        grant.refreshId === grant.primaryId) ||
    (provider === "tiktok" && (typeof grant.appId !== "string" || !grant.appId))
  )
    return false;
  const identityDigest = await messagingAccountDigest(
    provider,
    linkedId,
    grant.appId,
  );
  const confirmed = await client.query<{ owned: boolean }>(
    "SELECT app.lock_confirmed_messaging_identity($1,$2,$3,$4,$5,$6) AS owned",
    [
      tenantId,
      connectionId,
      String(expectedVersion),
      provider,
      identityDigest,
      claimId,
    ],
  );
  if (
    confirmed.rows[0]?.owned !== true ||
    !(await transitionPreissue(
      client,
      tenantId,
      reservation,
      claimId,
      routeTokenHash,
      true,
    ))
  )
    return false;
  await insertRoute(client, binding, routeTokenHash);
  adoption.bound = true;
  return true;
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
  const { routeToken, routeTokenHash } = await generateRegistration();
  const context = await insertRoute(client, binding, routeTokenHash);
  return registration({ context }, routeToken);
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
  const { routeToken, routeTokenHash: digest } = await generateRegistration();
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
  const { routeId, routeVersion, connectionVersion } = expected;
  if (
    typeof routeVersion !== "string" ||
    typeof connectionVersion !== "string" ||
    client.getTransactionStatus() !== "T"
  )
    throw unavailable();
  const { rows } = await client.query<
    MessagingWebhookContext & { routeTokenHash: string }
  >(
    `UPDATE messaging_webhook_routes SET state='REVOKED',version=version+1,updated_at=clock_timestamp()
      WHERE tenant_id=app.current_tenant_id() AND tenant_id=$1 AND connection_id=$2
        AND revision_id=$3 AND connection_version::text=$4 AND provider_key=$5 AND channel_key=$6
        AND id=$7 AND version::text=$8 AND state IN ('ACTIVE','PAUSED')
      RETURNING tenant_id AS "tenantId", connection_id AS "connectionId", revision_id AS "revisionId",
                connection_version::text AS "connectionVersion", id AS "routeId", version::text AS "routeVersion",
                channel_key AS "channelType", provider_key AS provider, route_token_hash AS "routeTokenHash"`,
    [...bindingValues(expected), routeId, routeVersion],
  );
  if (!rows[0]) throw unavailable();
  const { routeTokenHash, ...context } = rows[0];
  return { context, routeTokenHash };
}
