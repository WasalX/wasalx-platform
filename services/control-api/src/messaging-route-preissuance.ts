import { ConflictException } from "@nestjs/common";
import {
  messagingProviderDescriptor,
  type ReserveMessagingConnection,
} from "@wasalx/core/messaging-providers";
import { SMS_PROVIDER_IDS } from "@wasalx/core/sms";
import { isUUID } from "class-validator";
import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { PoolClient } from "pg";
import {
  messagingCredentialReferences,
  type MessagingCredentialAddress,
} from "./connection-secret-reference.js";
import type { DatabaseService } from "./database.service.js";
import { reserveMessagingProviderIdentity } from "./messaging-provider-identity.js";
import { withReservedMessagingConnection } from "./messaging-provisioning.js";
import type { Principal } from "./types.js";
import { sha256Hex } from "./webhook-security.js";

type Scope<P extends string> = Readonly<{
  tenantId: string;
  actorId: string;
  provider: P;
  connectionId: string;
  version: number;
  channelType: "SMS";
  state: "PROVISIONING";
}>;
type Proof = Readonly<{ routeToken: string; routeTokenHash: string }>;
const unavailable = () => new ConflictException("Messaging route unavailable");

async function generateRouteProof() {
  const routeToken = randomBytes(32).toString("base64url");
  return { routeToken, routeTokenHash: await sha256Hex(routeToken) };
}

export function requiresRouteProof(provider: string) {
  return provider === SMS_PROVIDER_IDS.twilio;
}

/** Server-only callback for verified sender setup. Never expose as an endpoint. */
export async function preissueMessagingWebhookRoute<P extends string>(
  db: Pick<DatabaseService, "withTenant">,
  actor: Principal,
  requestId: string,
  scope: Scope<P>,
): Promise<Scope<P> & Proof> {
  const { connectionId, provider, version } = scope;
  const owner: Scope<P> = {
    tenantId: actor.tenantId,
    actorId: actor.userId,
    provider,
    connectionId,
    version,
    channelType: "SMS",
    state: "PROVISIONING",
  };
  if (
    !requiresRouteProof(provider) ||
    !isDeepStrictEqual(scope, owner) ||
    Reflect.ownKeys(scope).length !== Object.keys(owner).length
  )
    throw unavailable();
  let receipt: (Scope<P> & Proof) | undefined;
  await withReservedMessagingConnection(
    db,
    actor,
    requestId,
    { connectionId, provider, expectedVersion: version },
    async (client, binding, reservation) => {
      const descriptor = messagingProviderDescriptor({
        provider: reservation.provider,
      });
      if (
        descriptor.channelType !== owner.channelType ||
        descriptor.provider !== owner.provider ||
        reservation.connectionId !== connectionId ||
        reservation.expectedVersion !== version
      )
        throw unavailable();
      const { routeToken, routeTokenHash } = await generateRouteProof();
      const result = await client.query(
        `INSERT INTO messaging_credential_stages
           (tenant_id,connection_id,connection_version,provider,binding_sha256,fields,route_token_sha256)
         VALUES ($1,$2,$3,$4,$5,ARRAY['primary'],$6)
         ON CONFLICT DO NOTHING`,
        [...stageArgs(actor, reservation, binding), routeTokenHash],
      );
      if (result.rowCount !== 1) throw unavailable();
      // Neither secret nor digest travels in a spread, JSON or ordinary diagnostics.
      receipt = Object.freeze(
        Object.defineProperties(owner, {
          routeToken: { value: routeToken },
          routeTokenHash: { value: routeTokenHash },
        }),
      ) as Scope<P> & Proof;
    },
  );
  if (!receipt) throw unavailable();
  return receipt;
}

export function stageArgs(
  actor: Principal,
  {
    connectionId,
    expectedVersion,
    provider,
  }: ReturnType<typeof ReserveMessagingConnection.parse>,
  binding: string,
) {
  return [
    actor.tenantId,
    connectionId,
    expectedVersion,
    provider,
    binding,
  ] as const;
}

// The durable claim lives in PostgreSQL. Only this exact in-flight object
// may carry it through validation and one sidecar call, never a JSON copy.
const grants = new WeakMap<
  object,
  { token: string; reference: string; deadline: string; payload?: object }
>();
export function matchesRouteClaim(
  claim: object | undefined,
  input: object,
  value: Record<string, string>,
) {
  const proof = claim && grants.get(claim);
  if (!proof || proof.token !== value.routeToken) return false;
  if (proof.payload) return proof.payload === input;
  proof.payload = value;
  return true;
}
export function releaseRouteClaim(claim: object) {
  grants.delete(claim);
}
export function consumeRouteClaim(
  claim: object,
  payload: unknown,
  reference: string,
  deadline: string,
) {
  const proof = grants.get(claim);
  return (
    !!proof &&
    proof.payload === payload &&
    proof.reference === reference &&
    proof.deadline === deadline &&
    grants.delete(claim)
  );
}

/** A wrong token cannot claim the stage, even if a second writer is waiting. */
export async function claimRouteProof(
  client: PoolClient,
  args: ReturnType<typeof stageArgs>,
  token: unknown,
) {
  if (typeof token !== "string" || !/^[\w-]{43}$/u.test(token))
    throw unavailable();
  const { rows } = await client.query<
    MessagingCredentialAddress & { id: string; write_before: Date }
  >(
    `UPDATE messaging_credential_stages SET route_id=DEFAULT
      WHERE tenant_id=$1 AND owner_id=$2 AND connection_version=$3
        AND provider=$4 AND binding_sha256=$5 AND route_token_sha256=$6
        AND state='WRITING' AND route_id IS NULL
        AND expires_at>clock_timestamp()+interval '1 minute'
      RETURNING id,tenant_id,connection_id,provider,credential_ids,
                expires_at-interval '1 minute' AS write_before`,
    [...args, await sha256Hex(token)],
  );
  const row = rows[0];
  if (!row) return;
  const claim = Object.freeze({ id: row.id });
  grants.set(claim, {
    token,
    reference: messagingCredentialReferences(row)[0],
    deadline: row.write_before.toISOString(),
  });
  return claim;
}

type ActiveProof = Readonly<{
  tenantId: string;
  connectionId: string;
  connectionVersion: string;
  revisionId: string;
  provider: string;
  channelType: string;
  stageId: string;
  routeTokenHash: string;
}>;

/** Recheck at use time under the same transaction as the authorized operation.
 * Even a replacement with the same digest is not the originally bound route.
 * The global resolver also rejects ambiguous cross-tenant digests. */
export async function assertActiveMessagingRouteProof(
  client: PoolClient,
  proof: ActiveProof,
) {
  if (
    client.getTransactionStatus() !== "T" ||
    (!(requiresRouteProof(proof.provider) && proof.channelType === "SMS") &&
      !(proof.provider === "telegram" && proof.channelType === "TELEGRAM")) ||
    typeof proof.connectionVersion !== "string" ||
    !/^[1-9]\d{0,18}$/u.test(proof.connectionVersion) ||
    typeof proof.routeTokenHash !== "string" ||
    !/^[a-f0-9]{64}$/u.test(proof.routeTokenHash)
  )
    throw unavailable();
  const args = [
    proof.tenantId,
    proof.connectionId,
    proof.connectionVersion,
    proof.revisionId,
    proof.provider,
    proof.channelType,
    proof.stageId,
    proof.routeTokenHash,
  ];
  const tenant = await client.query(
    "SELECT 1 WHERE app.current_tenant_id()=$1 AND app.lock_current_active_tenant_for_event_admission()",
    [args[0]],
  );
  if (tenant.rowCount !== 1) throw unavailable();
  const locked = await client.query<
    MessagingCredentialAddress & { secret_reference: string; route_id: string }
  >(
    `SELECT s.tenant_id,s.connection_id,s.provider,s.credential_ids,c.secret_reference,s.route_id
       FROM messaging_credential_stages s
       JOIN messaging_connections c ON c.tenant_id=s.tenant_id AND c.id=s.owner_id
       JOIN messaging_provider_adapters a ON a.tenant_id=c.tenant_id AND a.id=c.provider_adapter_id
         AND a.channel_type_id=c.channel_type_id AND a.provider_key=s.provider AND a.state='ACTIVE'
       JOIN messaging_channel_types t ON t.tenant_id=c.tenant_id AND t.id=c.channel_type_id
         AND t.channel_key=$6 AND t.state='ACTIVE'
       JOIN messaging_connection_revisions r ON r.tenant_id=c.tenant_id AND r.connection_id=c.id
         AND r.id=c.active_revision_id AND r.state='ACTIVE'
       JOIN messaging_webhook_routes w ON w.tenant_id=c.tenant_id AND w.connection_id=c.id
         AND w.id=s.route_id AND w.state='ACTIVE' AND w.version=1
         AND w.revision_id=r.id AND w.connection_version=c.version
         AND w.provider_key=s.provider AND w.channel_key=$6 AND w.route_token_hash=s.route_token_sha256
      WHERE c.tenant_id=$1 AND c.id=$2 AND c.version::text=$3 AND r.id=$4
        AND c.state='WORKING' AND c.legacy_connection_id IS NULL AND s.connection_version=c.version-1
        AND s.provider=$5 AND s.id=$7 AND s.state='BOUND' AND s.route_token_sha256=$8
        AND r.configuration->>'stageId'=s.id::text
        AND (s.provider<>'telegram' OR
             c.provider_connection_id=r.configuration->'installation'->>'botId')
      FOR SHARE OF c,r,s,w,a,t`,
    args,
  );
  const row = locked.rows[0];
  if (
    locked.rowCount !== 1 ||
    !row ||
    row.secret_reference !== messagingCredentialReferences(row)[0]
  )
    throw unavailable();
  const current = await client.query(
    `SELECT 1 FROM app.resolve_active_messaging_webhook_route($5,$8)
      WHERE tenant_id=$1 AND connection_id=$2 AND connection_version::text=$3 AND revision_id=$4
        AND provider=$5 AND channel_type=$6 AND route_id=$7 AND route_version=1`,
    [...args.slice(0, 6), row.route_id, args[7]],
  );
  if (current.rowCount !== 1) throw unavailable();
}

// The retained server binding from verified bot staging. Never construct it
// from HTTP parameters or a client-supplied credential or reference.
export type TelegramRegistrationBinding = Readonly<{
  tenantId: string;
  actorId: string;
  connectionId: string;
  version: number;
  stageId: string;
  claimId: string;
  botId: string;
}>;
export type TelegramRegistration = Readonly<{
  operation: "register";
  tenantId: string;
  connectionId: string;
  botId: string;
  secretReference: string;
  routeToken: string;
}>;

export async function lockPendingTelegramClaim(
  client: PoolClient,
  scope: TelegramRegistrationBinding,
) {
  const { tenantId, connectionId, version, claimId, botId } = scope;
  const owner = {
    tenantId,
    connectionId,
    connectionVersion: String(version),
    revisionId: null,
  };
  const identity = { provider: "telegram", botId } as const;
  const intent = { action: "BIND" } as const;
  const pending = await reserveMessagingProviderIdentity(
    client,
    owner,
    identity,
    intent,
  );
  // STARTED would mean the verified staging claim was missing or replaced.
  // Roll back that transition too. CONFIRMED never permits another mutation.
  if (pending.status !== "PENDING" || pending.claimId !== claimId)
    throw unavailable();
  return { owner, identity, intent };
}

/** Commit the right to dispatch before exposing a token to the trusted
 * registration callback. A failed commit or a lost response is never retried. */
export async function dispatchTelegramRegistration(
  db: Pick<DatabaseService, "withTenant">,
  actor: Principal,
  requestId: string,
  input: TelegramRegistrationBinding,
  register: (claim: TelegramRegistration) => Promise<{ registered: true }>,
) {
  if (
    !input ||
    typeof input !== "object" ||
    Object.getPrototypeOf(input) !== Object.prototype
  )
    throw unavailable();
  const { tenantId, actorId, connectionId, version, botId, stageId, claimId } =
    input;
  const scope = Object.freeze({
    tenantId,
    actorId,
    connectionId,
    version,
    botId,
    stageId,
    claimId,
  });
  if (
    !isUUID(stageId, "4") ||
    !isUUID(claimId, "4") ||
    Reflect.ownKeys(input).length !== Object.keys(scope).length ||
    !Object.entries(scope).every(
      ([key, value]) =>
        Object.getOwnPropertyDescriptor(input, key)?.value === value,
    )
  )
    throw unavailable();
  if (
    tenantId !== actor.tenantId ||
    actorId !== actor.userId ||
    typeof register !== "function"
  )
    throw unavailable();
  const reservation = {
    connectionId,
    provider: "telegram",
    expectedVersion: version,
  } as const;
  let receipt:
    (Proof & { routeId: string; secretReference: string }) | undefined;
  await withReservedMessagingConnection(
    db,
    actor,
    requestId,
    reservation,
    async (client, binding) => {
      await lockPendingTelegramClaim(client, scope);
      const proof = await generateRouteProof();
      const result = await client.query<
        MessagingCredentialAddress & { route_id: string | null }
      >(
        `SELECT tenant_id,connection_id,provider,credential_ids,
                app.claim_telegram_registration($1,$2,$3,$4,$5,$6,$7) AS route_id
           FROM messaging_credential_stages
          WHERE tenant_id=$1 AND owner_id=$2 AND connection_version=$3 AND binding_sha256=$4
            AND id=$5 AND provider='telegram' AND state='READY'
            AND to_regprocedure('app.resolve_active_messaging_webhook_route(text,text)') IS NOT NULL`,
        [
          tenantId,
          connectionId,
          version,
          binding,
          stageId,
          claimId,
          proof.routeTokenHash,
        ],
      );
      const row = result.rows[0];
      if (
        result.rowCount !== 1 ||
        !row?.route_id ||
        row.credential_ids.length !== 1
      )
        throw unavailable();
      receipt = {
        ...proof,
        routeId: row.route_id,
        secretReference: messagingCredentialReferences(row)[0],
      };
    },
  );
  if (!receipt) throw unavailable();
  const { routeToken, routeId, routeTokenHash, secretReference } = receipt;
  const claim = Object.freeze(
    Object.defineProperty(
      { operation: "register", tenantId, connectionId, botId, secretReference },
      "routeToken",
      { value: routeToken },
    ),
  ) as TelegramRegistration;
  try {
    const result = await register(claim);
    if (
      !isDeepStrictEqual(result, { registered: true }) ||
      Reflect.ownKeys(result).length !== 1
    )
      throw unavailable();
  } catch {
    // Provider exceptions can contain the complete registration URL.
    throw unavailable();
  }
  return { scope, reservation, routeId, routeTokenHash, secretReference };
}
